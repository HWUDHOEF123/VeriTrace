"""Path-traversal-safe local storage and hashing [F1]."""

from __future__ import annotations

import base64
import hashlib
import os
import re
import shutil
from errno import ENOENT, ENOTEMPTY
from pathlib import Path

from app.errors import AppError, not_found
from app.intake.validation import (
    _DOC_EXTENSIONS,
    _IMAGE_MIME_TO_EXT,
    MAX_DOCUMENT_BYTES,
    MAX_IMAGE_BYTES,
    MAX_IMAGES_PER_DRAFT,
    decode_document_text,
    detect_image_mime,
    validate_document_bytes,
    validate_image_bytes,
)

__all__ = [
    "ATOMIC_IMAGE_SOURCE_PREFIX",
    "MAX_DOCUMENT_BYTES",
    "MAX_IMAGES_PER_DRAFT",
    "MAX_IMAGE_BYTES",
    "LocalFileStore",
    "compute_sha256_bytes",
    "compute_sha256_text",
    "decode_document_text",
    "detect_image_mime",
    "to_data_uri",
    "validate_document_bytes",
    "validate_image_bytes",
]

ATOMIC_IMAGE_SOURCE_PREFIX = "src-img-"
_SAFE_SEGMENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")


def compute_sha256_bytes(data: bytes) -> str:
    """Return hex SHA-256 digest for raw bytes."""
    return hashlib.sha256(data).hexdigest()


def compute_sha256_text(text: str) -> str:
    """Return hex SHA-256 digest for UTF-8 encoded text."""
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def to_data_uri(data: bytes, mime_type: str) -> str:
    """Encode raw image bytes as an RFC 2397 base64 data URI."""
    encoded = base64.b64encode(data).decode("ascii")
    return f"data:{mime_type};base64,{encoded}"


class LocalFileStore:
    """Path-traversal-safe local persistence under ``<root_dir>/<case_id>/...``."""

    def __init__(self, root_dir: Path) -> None:
        self._root_dir = Path(root_dir).resolve()
        self._root_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        self._root_dir.chmod(0o700)

    @property
    def root_dir(self) -> Path:
        return self._root_dir

    @staticmethod
    def _validate_segment(value: str, label: str) -> str:
        if (
            not isinstance(value, str)
            or not _SAFE_SEGMENT_RE.fullmatch(value)
            or ".." in value
        ):
            raise AppError(
                422,
                "invalid_state",
                f"Invalid path identifier for {label} / 非法的路径标识：{label}",
                details={"field": label},
            )
        return value

    def _safe_case_dir(self, case_id: str) -> Path:
        safe_case = self._validate_segment(case_id, "case_id")
        if safe_case.casefold() == "auth":
            raise AppError(422, "invalid_state", "Reserved case directory")
        case_dir = (self._root_dir / safe_case).resolve()
        if not case_dir.is_relative_to(self._root_dir) or case_dir == self._root_dir:
            raise AppError(
                422,
                "invalid_state",
                "Invalid case directory path / 非法的案件目录路径",
            )
        if case_dir.relative_to(self._root_dir).parts[0].casefold() == "auth":
            raise AppError(422, "invalid_state", "Reserved case directory")
        return case_dir

    def _safe_path(self, case_id: str, *parts: str) -> Path:
        case_dir = self._safe_case_dir(case_id)
        safe_parts = [self._validate_segment(part, "path_segment") for part in parts]
        target = case_dir.joinpath(*safe_parts).resolve()
        if not target.is_relative_to(case_dir):
            raise AppError(
                422,
                "invalid_state",
                "Path traversal detected / 检测到非法路径访问",
            )
        return target

    def _write_file(
        self, target: Path, data: bytes, created_paths: list[Path] | None
    ) -> None:
        directory = self._root_dir
        for part in target.parent.relative_to(directory).parts:
            directory = directory / part
            directory.mkdir(mode=0o700, exist_ok=True)
            directory.chmod(0o700)
        flags = os.O_TRUNC if created_paths is None else os.O_EXCL
        fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | flags, 0o600)
        with os.fdopen(fd, "wb") as stream:
            if created_paths is not None:
                created_paths.append(target)
            os.fchmod(fd, 0o600)
            stream.write(data)

    def save_image(
        self,
        case_id: str,
        image_id: str,
        data: bytes,
        *,
        declared_mime: str | None = None,
        filename: str | None = None,
        created_paths: list[Path] | None = None,
    ) -> tuple[Path, str, str]:
        """Validate and persist a sanitized image under ``<root>/<case_id>/images/<image_id>.<ext>``."""
        mime_type, ext = validate_image_bytes(
            data, declared_mime=declared_mime, filename=filename
        )
        target = self._safe_path(case_id, "images", f"{image_id}{ext}")
        if created_paths is not None:
            if target != self._root_dir / case_id / "images" / (image_id + ext):
                raise AppError(
                    422, "invalid_state", "Image path contains a symbolic link"
                )
            if any(
                candidate.exists() or candidate.is_symlink()
                for suffix in _IMAGE_MIME_TO_EXT.values()
                if (candidate := target.with_suffix(suffix)) != target
            ):
                raise FileExistsError(image_id)
        self._write_file(target, data, created_paths)
        return target, mime_type, compute_sha256_bytes(data)

    def read_image(self, case_id: str, image_id: str) -> tuple[bytes, str]:
        """Load image bytes and verified MIME type by ``case_id`` and ``image_id``."""
        safe_image = self._validate_segment(image_id, "image_id")
        images_dir = self._safe_path(case_id, "images")
        for ext, mime_type in (
            (".png", "image/png"),
            (".jpg", "image/jpeg"),
            (".webp", "image/webp"),
            (".gif", "image/gif"),
        ):
            candidate = (images_dir / f"{safe_image}{ext}").resolve()
            if not candidate.is_relative_to(images_dir):
                raise AppError(422, "invalid_state", "Path traversal detected")
            if candidate.is_file():
                data = candidate.read_bytes()
                detected = detect_image_mime(data) or mime_type
                return data, detected
        raise not_found(f"Image '{image_id}' not found in case '{case_id}'")

    def remove_source_files(self, case_id: str, source_id: str) -> None:
        directory = self._safe_path(case_id, "sources", source_id)
        if directory != self._root_dir / case_id / "sources" / source_id:
            raise ValueError("Source directory contains a symbolic link")
        if directory.exists():
            shutil.rmtree(directory)

    def prepared_image_source_ids(self, case_id: str) -> set[str]:
        directory = self._safe_path(case_id, "sources")
        return {
            path.name
            for path in directory.glob(f"{ATOMIC_IMAGE_SOURCE_PREFIX}*")
            if re.fullmatch(
                "[0-9a-f]{12}", path.name.removeprefix(ATOMIC_IMAGE_SOURCE_PREFIX)
            )
        }

    def remove_prepared_image_source(self, case_id: str, source_id: str) -> None:
        target = self._safe_path(case_id, "sources", source_id, "normalized.txt")
        expected = self._root_dir / case_id / "sources" / source_id / "normalized.txt"
        if target != expected:
            raise ValueError("Prepared image source contains a symbolic link")
        self.discard_prepared_image_text(target)

    @staticmethod
    def discard_prepared_image_text(path: Path) -> None:
        path.unlink(missing_ok=True)
        try:
            path.parent.rmdir()
        except OSError as exc:
            if exc.errno not in (ENOENT, ENOTEMPTY):
                raise

    def remove_case_files(self, case_id: str) -> None:
        segment = self._validate_segment(case_id, "case_id")
        # The store root also contains the namespace's identity database.
        if segment.casefold() == "auth":
            raise ValueError("Reserved case directory")
        case_dir = self._root_dir / segment
        if case_dir.is_symlink():
            raise ValueError("Case directory is a symbolic link")
        if case_dir.exists() and not any(
            entry.name == segment for entry in self._root_dir.iterdir()
        ):
            raise ValueError("Case directory name does not match exactly")
        try:
            shutil.rmtree(case_dir)
        except FileNotFoundError:
            if case_dir.exists() or case_dir.is_symlink():
                raise

    def remove_image_files(self, case_id: str, image_id: str) -> None:
        for ext in _IMAGE_MIME_TO_EXT.values():
            path = self._safe_path(case_id, "images", image_id + ext)
            if path != self._root_dir / case_id / "images" / (image_id + ext):
                raise ValueError("Image path contains a symbolic link")
            path.unlink(missing_ok=True)

    def save_normalized_text(
        self,
        case_id: str,
        source_id: str,
        text: str,
        *,
        created_paths: list[Path] | None = None,
    ) -> Path:
        """Persist normalized UTF-8 text under ``<root>/<case_id>/sources/<source_id>/normalized.txt``."""
        target = self._safe_path(case_id, "sources", source_id, "normalized.txt")
        self._write_file(target, text.encode("utf-8"), created_paths)
        return target

    def read_normalized_text(self, case_id: str, source_id: str) -> str:
        """Read normalized text for a source, or raise ``not_found``."""
        target = self._safe_path(case_id, "sources", source_id, "normalized.txt")
        if not target.is_file():
            raise not_found(f"Normalized text for source '{source_id}' not found")
        return target.read_text(encoding="utf-8")

    def save_raw_document(
        self,
        case_id: str,
        source_id: str,
        data: bytes,
        extension: str,
        *,
        created_paths: list[Path] | None = None,
    ) -> Path:
        """Persist raw uploaded document bytes under ``<root>/<case_id>/sources/<source_id>/``."""
        clean_ext = extension if extension.startswith(".") else f".{extension}"
        if clean_ext not in _DOC_EXTENSIONS:
            raise AppError(
                422,
                "invalid_state",
                f"Unsupported raw document extension '{clean_ext}'",
            )
        target = self._safe_path(case_id, "sources", source_id, f"raw{clean_ext}")
        self._write_file(target, data, created_paths)
        return target

    def read_raw_document(self, case_id: str, source_id: str) -> tuple[bytes, str]:
        for extension in sorted(_DOC_EXTENSIONS):
            target = self._safe_path(case_id, "sources", source_id, f"raw{extension}")
            if target.is_file():
                return target.read_bytes(), extension
        raise not_found(f"Raw document for source '{source_id}' not found")
