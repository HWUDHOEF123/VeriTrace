"""Validate and normalize the model-facing F6 write arguments."""

from dataclasses import dataclass
from typing import get_args

from app.agent.calls import _matches
from app.agent.schemas import (
    AgentActionKind,
    AgentPreview,
    AgentPreviewChange,
    AgentProposalKind,
)
from app.agent.tools._common import error, format_case_time
from app.agent.tools.specs import ACT, ACT_ARGUMENT_SCHEMAS, VISIBILITY_TARGET_LIMIT
from app.errors import AppError
from app.v2_schemas import normalize_relation_tags

ACTION_KINDS = frozenset(get_args(AgentActionKind))
VERIFICATION_LABELS = {
    "unverified": "待核实",
    "verified": "已核实",
    "refuted": "已证伪",
}
_REVIEW_STATUS = {"open": "开放", "dismissed": "已忽略", "resolved": "已处理"}


class NoChange(Exception):
    pass


def _invalid(message):
    return AppError(422, "invalid_state", message)


def _unique_values(rows, key, value):
    result = {row[key]: row[value] for row in rows}
    if len(result) != len(rows):
        raise _invalid("Target IDs must be unique")
    return result


@dataclass(frozen=True)
class ActCommand:
    kind: AgentProposalKind
    args: dict
    reason: str


class ActTool:
    spec = ACT

    async def run(self, ctx, args):
        return error("unavailable_tool", "写操作需要案件事务。")

    @staticmethod
    def command(value: dict) -> ActCommand:
        if not _matches(value, ACT.parameters):
            raise _invalid("Invalid act parameters")
        kind, reason = value["kind"], value["reason"].strip()
        args = value["args"].copy()
        if not _matches(args, ACT_ARGUMENT_SCHEMAS[kind]) or not reason:
            raise _invalid("Invalid operation parameters or missing reason")
        match kind:
            case "create_hypothesis":
                try:
                    args["tags"] = normalize_relation_tags(args["tags"])
                except ValueError as exc:
                    raise _invalid(str(exc)) from exc
                if args["invalid_at_ts"] == "open":
                    args["invalid_at_ts"] = None
                args["note"] = f"AI 分析提出：{reason}"
            case "set_visibility":
                for targets in (args["entities"], args["relations"]):
                    _unique_values(targets, "id", "hidden")
                if (
                    not 1
                    <= len(args["entities"]) + len(args["relations"])
                    <= VISIBILITY_TARGET_LIMIT
                ):
                    raise _invalid("Visibility requires one to twenty targets")
            case "merge_entities":
                if any(
                    not identity.strip()
                    for identity in [args["canonical_id"], *args["alias_ids"]]
                ):
                    raise _invalid("Merge target IDs cannot be blank")
            case "resolve_review":
                for key, sentinel in (
                    ("approved_invalid_at_ts", "suggested"),
                    ("counterpart_relation_id", ""),
                ):
                    if args.get(key) == sentinel:
                        args.pop(key)
                for key, field in (
                    ("verification_states", "verification_state"),
                    ("invalid_at_ts_by_relation", "invalid_at_ts"),
                ):
                    if key in args:
                        args[key] = _unique_values(args[key], "relation_id", field)
            case "edit_relation_times":
                args = {
                    key: None if item == "clear" else item
                    for key, item in args.items()
                    if key == "relation_id" or item != "unchanged"
                }
            case "set_verification":
                if args["verification_state"] == "auto":
                    args["verification_state"] = None
        timestamps = [
            args.get(name)
            for name in ("valid_at_ts", "invalid_at_ts", "approved_invalid_at_ts")
        ] + list(args.get("invalid_at_ts_by_relation", {}).values())
        if any(ts is not None and not -(2**63) <= ts < 2**63 for ts in timestamps):
            raise _invalid("Timestamp is outside the supported range")
        return ActCommand(kind, args, reason)


def write_preview(title, summary, changes, warnings=()):
    return AgentPreview(
        title=title,
        summary_zh=summary,
        changes=[
            AgentPreviewChange(label=label, before=before, after=after)
            for label, before, after in changes
        ],
        warnings=list(warnings),
    )


def preview_time(ts, zone):
    try:
        return format_case_time(ts, zone) or "无终点"
    except OverflowError:
        return f"{ts} 毫秒（UTC 时间戳）"


def hypothesis_preview(body, names, zone):
    start = preview_time(body.valid_at_ts, zone)
    end = preview_time(body.invalid_at_ts, zone)
    return write_preview(
        "创建待核实假设",
        "新增一条待核实的人工猜想。",
        [
            ("关系陈述", "无", body.statement),
            ("关系端点", "无", f"{names[body.from_entity]} → {names[body.to_entity]}"),
            ("关系谓词", "无", body.predicate),
            ("关系时间", "无", f"{start} 至 {end}"),
        ],
    )


def relation_times_preview(data, zone):
    before, patch = data["before"], data["changes"]
    after = before | patch
    changes = []
    for label, key in (("起点", "display_valid_at_ts"), ("终点", "invalid_at_ts")):
        old_ts, new_ts = before.get(key), after.get(key)
        old, new = preview_time(old_ts, zone), preview_time(new_ts, zone)
        if old == new and old_ts != new_ts:
            old, new = f"{old}（{old_ts} 毫秒）", f"{new}（{new_ts} 毫秒）"
        changes.append((label, old, new))
    if "valid_at_ts_override" in patch:
        changes.append(
            (
                "起点依据",
                "手动指定"
                if before.get("valid_at_ts_override") is not None
                else "自动",
                "手动指定" if after.get("valid_at_ts_override") is not None else "自动",
            )
        )
    warnings = ["相关时间复核将标记为过期。"] if data["reviews"] else []
    return write_preview("编辑关系时间", "调整所选关系的时间区间。", changes, warnings)


def verification_preview_value(row):
    origin = "手动" if row.get("verification_origin") == "manual" else "自动"
    state = row.get("verification_state") or "unverified"
    return f"{VERIFICATION_LABELS[state]}（{origin}）"


def review_preview(action, data, zone):
    review = data["review"]
    note = data["note"] or "无"
    previous_note = review.get("resolution_note") or "无"
    if action == "hold" and data["note"] == review.get("resolution_note"):
        raise NoChange
    action_titles = {
        "hold": "保留为待定",
        "dismiss": "设为已忽略",
        "approve": "按建议结束关系",
        "convert_to_conflict": "转换为冲突复核",
        "adjudicate": "裁决关系冲突",
    }
    label = review.get("reason") or (
        "冲突复核" if review["kind"] == "conflict" else "时间复核"
    )
    title = (
        f"将{label}{action_titles[action]}"
        if action in {"hold", "dismiss", "convert_to_conflict"}
        else action_titles[action]
    )
    summary = f"按所列变更处理{label}。"
    if action == "hold":
        summary = (
            "保留开放复核并添加补证说明。"
            if data["note"]
            else "保留开放复核并清除说明。"
        )
    changes = [
        (
            "复核状态",
            _REVIEW_STATUS[review["status"]],
            _REVIEW_STATUS[data["status"]],
        ),
        ("复核说明", previous_note, note),
    ]
    for identity, patch in data["patches"].items():
        relation = data["relations"][identity]
        statement = (
            relation.get("statement_override") or relation.get("statement") or identity
        )
        if "verification_state" in patch:
            changes.append(
                (
                    f"{statement} · 核实状态",
                    verification_preview_value(relation),
                    verification_preview_value(relation | patch),
                )
            )
        if "invalid_at_ts" in patch:
            changes.append(
                (
                    f"{statement} · 终点",
                    preview_time(relation.get("invalid_at_ts"), zone),
                    preview_time(patch["invalid_at_ts"], zone),
                )
            )
    if data["conflict"]:
        members = [data["relations"][i].get("statement") or i for i in data["conflict"]]
        changes.append(("新增冲突复核", "无", "、".join(members)))
    return write_preview(title, summary, changes)
