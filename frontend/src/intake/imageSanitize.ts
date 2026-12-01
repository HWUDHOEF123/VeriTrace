import { intake } from '../i18n/zh-CN/source-import';

// ---------------------------------------------------------------------------
// Image Sanitization & Browser EXIF Extraction Utilities [P0-1]
// ---------------------------------------------------------------------------

function readAsciiString(
  view: DataView,
  start: number,
  byteCount: number,
  maxEnd: number,
): string | null {
  const end = Math.min(start + byteCount, maxEnd);
  if (start < 0 || start >= end) {
    return null;
  }
  let out = '';
  for (let i = start; i < end; i += 1) {
    const code = view.getUint8(i);
    if (code === 0) {
      break;
    }
    out += String.fromCharCode(code);
  }
  return out.trim() || null;
}

function readTiffAsciiTagValue(
  view: DataView,
  entryOffset: number,
  count: number,
  tiffStart: number,
  tiffEnd: number,
  littleEndian: boolean,
): string | null {
  if (count <= 0) {
    return null;
  }
  if (count <= 4) {
    return readAsciiString(view, entryOffset + 8, count, entryOffset + 12);
  }
  const relOffset = view.getUint32(entryOffset + 8, littleEndian);
  const absOffset = tiffStart + relOffset;
  if (absOffset < tiffStart || absOffset >= tiffEnd) {
    return null;
  }
  return readAsciiString(view, absOffset, count, tiffEnd);
}

function parseExifDateString(raw: string | null): string | null {
  if (!raw) {
    return null;
  }
  const match =
    /^(\d{4})[:\-](\d{2})[:\-](\d{2})[T\s](\d{2}):(\d{2})(?::(\d{2}))?/.exec(
      raw.trim(),
    );
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;

  if (
    year < 1900 ||
    year > 2100 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }

  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }

  return `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}`;
}

export async function readBlobHeadBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') {
    return blob.arrayBuffer();
  }
  if (typeof FileReader !== 'undefined') {
    return new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (reader.result instanceof ArrayBuffer) {
          resolve(reader.result);
        } else {
          reject(new Error('Invalid buffer'));
        }
      };
      reader.onerror = () => reject(reader.error ?? new Error('Read failed'));
      reader.readAsArrayBuffer(blob);
    });
  }
  return new Response(blob).arrayBuffer();
}

/**
 * Pure-JS lightweight JPEG APP1/EXIF parser reading DateTimeOriginal (0x9003)
 * or DateTime (0x0132), returning 'YYYY-MM-DDTHH:mm' or null. Never throws.
 */
export async function extractExifCaptureTime(file: File): Promise<string | null> {
  try {
    const slice = typeof file.slice === 'function' ? file.slice(0, 262_144) : file;
    const buffer = await readBlobHeadBuffer(slice);
    const view = new DataView(buffer);
    if (view.byteLength < 4 || view.getUint16(0, false) !== 0xffd8) {
      return null;
    }

    let offset = 2;
    while (offset + 2 <= view.byteLength) {
      if (view.getUint8(offset) !== 0xff) {
        break;
      }
      while (offset < view.byteLength && view.getUint8(offset) === 0xff) {
        offset += 1;
      }
      if (offset >= view.byteLength) {
        break;
      }
      const marker = view.getUint8(offset);
      offset += 1;

      if (marker === 0xd9 || marker === 0xda) {
        break;
      }
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        continue;
      }
      if (offset + 2 > view.byteLength) {
        break;
      }
      const segLen = view.getUint16(offset, false);
      if (segLen < 2 || offset + segLen > view.byteLength) {
        break;
      }

      if (
        marker === 0xe1 &&
        segLen >= 16 &&
        view.getUint32(offset + 2, false) === 0x45786966 &&
        view.getUint16(offset + 6, false) === 0x0000
      ) {
        const tiffStart = offset + 8;
        const tiffEnd = offset + segLen;
        const byteOrder = view.getUint16(tiffStart, false);
        const littleEndian =
          byteOrder === 0x4949 ? true : byteOrder === 0x4d4d ? false : null;

        if (
          littleEndian !== null &&
          view.getUint16(tiffStart + 2, littleEndian) === 0x002a
        ) {
          const ifd0Rel = view.getUint32(tiffStart + 4, littleEndian);
          const ifd0Offset = tiffStart + ifd0Rel;
          let dateTimeFallback: string | null = null;
          let exifIfdOffset: number | null = null;

          if (ifd0Offset >= tiffStart && ifd0Offset + 2 <= tiffEnd) {
            const count0 = view.getUint16(ifd0Offset, littleEndian);
            for (let i = 0; i < count0; i += 1) {
              const entryOffset = ifd0Offset + 2 + i * 12;
              if (entryOffset + 12 > tiffEnd) {
                break;
              }
              const tag = view.getUint16(entryOffset, littleEndian);
              const type = view.getUint16(entryOffset + 2, littleEndian);
              const valCount = view.getUint32(entryOffset + 4, littleEndian);
              if (tag === 0x8769 && (type === 4 || type === 3) && valCount >= 1) {
                const ptr =
                  type === 3
                    ? view.getUint16(entryOffset + 8, littleEndian)
                    : view.getUint32(entryOffset + 8, littleEndian);
                exifIfdOffset = tiffStart + ptr;
              } else if (tag === 0x0132 && type === 2) {
                dateTimeFallback = parseExifDateString(
                  readTiffAsciiTagValue(
                    view,
                    entryOffset,
                    valCount,
                    tiffStart,
                    tiffEnd,
                    littleEndian,
                  ),
                );
              }
            }
          }

          if (
            exifIfdOffset !== null &&
            exifIfdOffset >= tiffStart &&
            exifIfdOffset + 2 <= tiffEnd
          ) {
            const countExif = view.getUint16(exifIfdOffset, littleEndian);
            for (let i = 0; i < countExif; i += 1) {
              const entryOffset = exifIfdOffset + 2 + i * 12;
              if (entryOffset + 12 > tiffEnd) {
                break;
              }
              const tag = view.getUint16(entryOffset, littleEndian);
              const type = view.getUint16(entryOffset + 2, littleEndian);
              const valCount = view.getUint32(entryOffset + 4, littleEndian);
              if (tag === 0x9003 && type === 2) {
                const original = parseExifDateString(
                  readTiffAsciiTagValue(
                    view,
                    entryOffset,
                    valCount,
                    tiffStart,
                    tiffEnd,
                    littleEndian,
                  ),
                );
                if (original) {
                  return original;
                }
              }
            }
          }

          if (dateTimeFallback) {
            return dateTimeFallback;
          }
        }
      }

      offset += segLen;
    }

    return null;
  } catch {
    return null;
  }
}

export interface SanitizedImageResult {
  file: File;
}

export async function sanitizeImageFile(
  file: File,
  maxDimension = 2048,
): Promise<SanitizedImageResult> {
  if (
    typeof document === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    throw new Error(intake.imageUpload.sanitizeFailed);
  }

  let objectUrl: string | null = null;
  try {
    objectUrl = URL.createObjectURL(file);
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(intake.imageUpload.sanitizeFailed));
      el.src = objectUrl!;
    });

    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (!width || !height) {
      throw new Error(intake.imageUpload.sanitizeFailed);
    }

    const scale = Math.min(1, maxDimension / Math.max(width, height));
    const targetWidth = Math.max(1, Math.round(width * scale));
    const targetHeight = Math.max(1, Math.round(height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error(intake.imageUpload.sanitizeFailed);
    }

    const jpeg = 'image/jpeg';
    const attempts = [
      ...(file.type === 'image/png' ? [{ type: 'image/png', quality: 0.92, scale }] : []),
      { type: jpeg, quality: 0.92, scale },
      { type: jpeg, quality: 0.85, scale },
      { type: jpeg, quality: 0.85, scale: Math.min(scale, 1600 / Math.max(width, height)) },
    ];
    let sanitized: File | undefined;
    for (const attempt of attempts) {
      canvas.width = Math.max(1, Math.round(width * attempt.scale));
      canvas.height = Math.max(1, Math.round(height * attempt.scale));
      if (attempt.type === jpeg) {
        ctx.fillStyle = '#fff';
        ctx.fillRect?.(0, 0, canvas.width, canvas.height);
      }
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, attempt.type, attempt.quality));
      if (!blob || blob.type !== attempt.type) throw new Error(intake.imageUpload.sanitizeFailed);
      sanitized = new File([blob], file.name, { type: attempt.type, lastModified: Date.now() });
      if (blob.size <= 1.5 * 1024 * 1024) return { file: sanitized };
    }
    // The upload boundary reports the size error with the original filename.
    return { file: sanitized! };
  } catch (err) {
    if (err instanceof Error && err.message === intake.imageUpload.sanitizeFailed) {
      throw err;
    }
    throw new Error(intake.imageUpload.sanitizeFailed);
  } finally {
    if (objectUrl && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(objectUrl);
    }
  }
}
