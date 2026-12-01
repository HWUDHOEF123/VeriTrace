import { ApiError, MAX_IMAGE_BYTES, MAX_IMAGES_PER_DRAFT, MAX_SANITIZED_IMAGE_BYTES } from '../api/client';
import { zhCN } from '../i18n/zh-CN';
import { objectBrowser } from '../i18n/zh-CN/object-browser';
import { intake } from '../i18n/zh-CN/source-import';
import { formatLocalizedError } from '../store/errors';

const imageUpload = intake.imageUpload;
const imageLimitMiB = MAX_IMAGE_BYTES / (1024 * 1024);
const sanitizedLimitMiB = MAX_SANITIZED_IMAGE_BYTES / (1024 * 1024);
const uploadValidationMessages = new Set([
  objectBrowser.imports.documentType,
  objectBrowser.imports.documentSize,
  intake.errors.legacy_doc_unsupported,
  imageUpload.required,
  imageUpload.countLimit(MAX_IMAGES_PER_DRAFT),
  imageUpload.totalLimit(imageLimitMiB),
  imageUpload.sanitizedTotalLimit(imageLimitMiB),
  imageUpload.sanitizeFailed,
]);

export function localUploadError(error: unknown, files: readonly File[]): string | undefined {
  if (!(error instanceof Error) || error instanceof ApiError || error instanceof DOMException) return;
  const { message } = error;
  // Filename-bearing messages must match the files submitted by this operation.
  if (uploadValidationMessages.has(message) || files.some(({ name }) =>
    message === imageUpload.fileLimit(name, imageLimitMiB) ||
    message === imageUpload.sanitizedFileLimit(name, sanitizedLimitMiB))) return message;
}

export function isRetryableImportRequest(error: ApiError): boolean {
  const { status } = error;
  return status < 400 || status === 408 || status === 425 || status === 429 || status >= 500;
}

export function intakeReason(reason: string, pages?: unknown): string {
  if (reason === 'pdf_image_only_pages' && Array.isArray(pages)) {
    const numbers = pages.filter((page): page is number => Number.isInteger(page) && page > 0);
    if (numbers.length) return intake.pdfImageOnlyPages(numbers);
  }
  return Object.hasOwn(intake.errors, reason) ? intake.errors[reason] : intake.unknownReason;
}

export function importError(error: unknown): string {
  if (!(error instanceof ApiError)) return intake.unknownReason;
  const reason = error.details?.reason;
  if (reason === 'url_fetch_failed' && error.details?.upstream_status === 403) return intake.urlAccessDenied;
  if (typeof reason === 'string') return intakeReason(reason, error.details?.pages);
  if (Object.hasOwn(intake.errors, error.code)) return intakeReason(error.code);
  if (error.code !== 'unknown' && Object.hasOwn(zhCN.errors, error.code)) return formatLocalizedError(error).text;
  return intake.unknownReason;
}
