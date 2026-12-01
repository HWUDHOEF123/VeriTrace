"""Vision request and response formatting for image drafts [F1]."""

import asyncio
import inspect
import logging
from typing import Any

from app.errors import AppError
from app.intake.failures import classify
from app.intake.files import LocalFileStore
from app.intake.job import RESTART_REASON
from app.providers import (
    map_content_index_to_image_index,
    parse_invalid_vision_content_index,
)
from app.v2_schemas import DraftStatus

logger = logging.getLogger(__name__)


def format_vision_prompt(image_ids: list[str]) -> str:
    ids_csv = ", ".join(image_ids)
    return (
        "请对以下图片逐张进行高精度图文转写与信息提取，并严格返回 JSON 对象。\n"
        f"图片 ID 列表（按顺序）：{ids_csv}\n"
        "JSON 格式要求：\n"
        "{\n"
        '  "images": [\n'
        "    {\n"
        '      "image_id": "对应图片ID",\n'
        '      "original_text": "图片中出现的原始文字的逐字转录（保留原语言，无文字则为空字符串）",\n'
        '      "extracted_text": "同 original_text",\n'
        '      "description_zh": "使用简体中文（zh-CN）描述图片中的关键场景、人物、物体、关系与视觉线索",\n'
        '      "detected_dates": ["图中出现的日期或时间表达式"],\n'
        '      "suggested_title": "简短中文建议标题",\n'
        '      "observed_reference_time": "观察到的文档主日期时间（如有，否则 null）",\n'
        '      "confidence_notes": "模糊或不确定处的简要说明（无则为空字符串）"\n'
        "    }\n"
        "  ]\n"
        "}"
    )


def _detected_dates(value: object) -> list[str]:
    if isinstance(value, str):
        value = [value]
    if not isinstance(value, list):
        return []
    return [text for date in value if (text := str(date).strip())]


def format_draft_text(images: list[dict[str, Any]]) -> str:
    """Format transcribed image entries into a clean document for ingestion."""
    sections: list[str] = []
    for idx, img in enumerate(images, start=1):
        parts: list[str] = []
        if len(images) > 1:
            parts.append(f"[图片 {idx} ({img['image_id']})]")
        desc = str(img.get("description_zh") or "").strip()
        orig = str(img.get("original_text") or img.get("extracted_text") or "").strip()
        dates = _detected_dates(img.get("detected_dates"))
        if desc:
            parts.append(f"画面描述：{desc}")
        if orig:
            parts.append(f"原文转录：\n{orig}")
        if dates:
            parts.append(f"识别日期：{', '.join(dates)}")
        if parts:
            sections.append("\n".join(parts))
    return "\n\n".join(sections)


def normalize_vision_response(
    raw_result: dict[str, Any], image_ids: list[str]
) -> dict[str, dict[str, Any]]:
    if not isinstance(raw_result, dict):
        raise TypeError("Vision response must be a JSON object")
    raw_list = raw_result.get("images")
    if isinstance(raw_list, list):
        mapped: dict[str, dict[str, Any]] = {}
        for idx, entry in enumerate(raw_list):
            if not isinstance(entry, dict):
                continue
            entry_id = str(entry.get("image_id") or "")
            if entry_id in image_ids:
                mapped[entry_id] = entry
            elif idx < len(image_ids) and image_ids[idx] not in mapped:
                mapped[image_ids[idx]] = entry
        return mapped
    if len(image_ids) == 1:
        return {image_ids[0]: raw_result}
    return {}


class VisionTranscriber:
    def __init__(self, vision_client: Any, file_store: LocalFileStore) -> None:
        self._vision_client = vision_client
        self._file_store = file_store

    async def transcribe(
        self,
        case_id: str,
        draft_id: str,
        existing_images: list[dict[str, Any]],
        target_images: list[dict[str, Any]],
        *,
        restarted: bool,
    ) -> DraftStatus:
        """Update the draft's image entries with the provider's per-image results."""
        if self._vision_client is None:
            for img in target_images:
                img["error"] = "vision_not_configured"
            return (
                "failed"
                if all(img.get("error") is not None for img in existing_images)
                else "awaiting_review"
            )

        final_status: DraftStatus = "awaiting_review"
        vision_inputs: list[tuple[str, bytes, str]] = []
        try:
            for img in target_images:
                img_id = str(img["image_id"])
                try:
                    raw_bytes, mime_type = await asyncio.to_thread(
                        self._file_store.read_image, case_id, img_id
                    )
                except AppError as exc:
                    if exc.code != "not_found":
                        raise
                    img["error"] = "source_content_unavailable"
                    continue
                vision_inputs.append((img_id, raw_bytes, mime_type))

            transcribe_fn = self._vision_client.transcribe_images
            sig = inspect.signature(transcribe_fn)
            pass_thinking = "thinking_level" in sig.parameters

            raw_result: dict[str, Any] | None = None
            while vision_inputs:
                prompt = format_vision_prompt(
                    [img_id for img_id, _, _ in vision_inputs]
                )
                try:
                    if pass_thinking:
                        raw_result = await transcribe_fn(
                            vision_inputs, prompt, thinking_level="off"
                        )
                    else:
                        raw_result = await transcribe_fn(vision_inputs, prompt)
                    break
                except Exception as exc:
                    content_idx = (
                        parse_invalid_vision_content_index(exc)
                        if getattr(exc, "status_code", 400) == 400
                        else None
                    )
                    img_pos = (
                        map_content_index_to_image_index(
                            content_idx, len(vision_inputs)
                        )
                        if content_idx is not None
                        else None
                    )
                    if img_pos is None:
                        raise
                    bad_img_id, _, _ = vision_inputs.pop(img_pos)
                    logger.warning(
                        "Vision rejected image %s", bad_img_id, exc_info=True
                    )
                    for img in existing_images:
                        if str(img["image_id"]) == bad_img_id:
                            img["error"] = "vision_image_rejected"
                            break

            active_ids = [img_id for img_id, _, _ in vision_inputs]
            active_id_set = set(active_ids)
            parsed_items = (
                normalize_vision_response(raw_result, active_ids)
                if raw_result is not None and active_ids
                else {}
            )
            for img in existing_images:
                img_id = str(img["image_id"])
                if img_id not in active_id_set:
                    continue
                item = parsed_items.get(img_id)
                if item is None:
                    img["error"] = "vision_image_omitted"
                    continue
                if item.get("error"):
                    logger.warning(
                        "Vision reported an error for image %s: %s",
                        img_id,
                        item["error"],
                    )
                    img["error"] = "transcription_failed"
                    continue
                original_text = str(
                    item.get("original_text") or item.get("extracted_text") or ""
                ).strip()
                description_zh = str(item.get("description_zh") or "").strip()
                if not original_text and not description_zh:
                    img["error"] = "vision_empty_result"
                    continue
                dates = _detected_dates(item.get("detected_dates"))
                observed_ref = item.get("observed_reference_time")
                if (
                    isinstance(observed_ref, str)
                    and observed_ref.strip()
                    and observed_ref.strip() not in dates
                ):
                    dates.append(observed_ref.strip())
                img["original_text"] = original_text
                img["description_zh"] = description_zh
                img["detected_dates"] = dates
                img["error"] = None
                if item.get("suggested_title"):
                    img["suggested_title"] = str(item["suggested_title"]).strip()
                if observed_ref:
                    img["observed_reference_time"] = str(observed_ref).strip()
                if item.get("confidence_notes"):
                    img["confidence_notes"] = str(item["confidence_notes"]).strip()

            if all(img.get("error") is not None for img in existing_images):
                final_status = "failed"
        except Exception as exc:
            logger.warning(
                "Vision transcription failed for draft %s: %s",
                draft_id,
                exc,
                exc_info=True,
            )
            reason = classify(exc).reason
            if reason == "ingestion_failed":
                reason = RESTART_REASON if restarted else "transcription_failed"
            failed_ids = (
                {img_id for img_id, _, _ in vision_inputs}
                if vision_inputs
                else {str(img["image_id"]) for img in target_images}
            )
            for img in existing_images:
                if str(img["image_id"]) in failed_ids:
                    img["error"] = reason
            if all(img.get("error") is not None for img in existing_images):
                final_status = "failed"

        return final_status
