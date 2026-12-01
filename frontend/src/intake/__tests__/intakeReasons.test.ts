import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api/client';
import { intake } from '../../i18n/zh-CN/source-import';
import { formatLocalizedError } from '../../store/errors';
import { importError, intakeReason } from '../errors';

// [08] Intake reason codes, including the legacy text encoding reason.
const reasons = [
  'empty_image', 'image_too_large', 'invalid_image_magic', 'image_not_sanitized',
  'empty_document', 'document_too_large', 'unsupported_document_type', 'document_mime_mismatch',
  'binary_text_rejected', 'unsupported_encoding', 'invalid_utf8', 'empty_text', 'exceeds_max_chars',
  'source_too_long', 'missing_reference_time',
  'invalid_pdf_magic', 'empty_pdf', 'invalid_pdf', 'encrypted_pdf', 'pdf_too_many_pages',
  'pdf_no_text_layer', 'pdf_garbled_text', 'pdf_image_only_pages',
  'docx_invalid', 'docx_no_text', 'legacy_doc_unsupported',
  'invalid_url', 'blocked_url', 'url_fetch_failed', 'unsupported_url_content', 'url_extract_empty',
  'missing_idempotency_key', 'manifest_changed', 'payload_changed', 'item_too_large', 'import_too_large',
  'upload_failed', 'request_too_large', 'source_canceled',
  'image_draft_changed', 'draft_expired', 'transcription_failed', 'vision_not_configured',
  'vision_image_rejected', 'vision_image_omitted', 'vision_empty_result',
  'interrupted_by_restart', 'assessment_unavailable', 'provider_rate_limited', 'provider_timeout',
  'provider_unavailable', 'ingestion_failed', 'source_busy', 'case_busy', 'unsafe_source_deletion',
  'source_started', 'source_content_unavailable',
] as const;

describe('[F1] intake reasons', () => {
  it.each(reasons)('uses Chinese copy for %s', reason => {
    expect(Object.hasOwn(intake.errors, reason)).toBe(true);
    expect(intakeReason(reason)).toMatch(/[\u3400-\u9fff]/u);
  });

  it('includes valid PDF page numbers and uses the generic text for unknown reasons', () => {
    const warning = new ApiError(422, 'invalid_state', 'server diagnostic', { reason: 'pdf_image_only_pages', pages: [2, 4, 'bad'] });
    expect(importError(warning)).toBe('PDF 第 2、4 页只有图像，未提取文字。');
    expect(importError(new ApiError(422, 'invalid_state', 'server diagnostic', { reason: 'new_reason' })))
      .toBe('处理失败，可重试');
    expect(intakeReason('TypeError: server diagnostic')).toBe('处理失败，可重试');
    expect(intakeReason('pdf_no_text_layer')).toContain('改用图片导入');
  });

  it.each([
    ['docx_invalid', '有效的 .docx'],
    ['docx_no_text', '图片或纯文本'],
    ['legacy_doc_unsupported', '另存为 .docx 或 .pdf'],
  ])('gives actionable Word upload guidance for %s', (reason, guidance) => {
    const rejection = new ApiError(422, 'invalid_state', 'server diagnostic', { reason });
    const message = intakeReason(reason);
    expect(message).toContain(guidance);
    expect(importError(rejection)).toBe(message);
  });

  it.each([
    ['deepseek_quota_exhausted', 'DeepSeek'],
    ['embedding_quota_exhausted', 'Qwen'],
  ])('identifies the exhausted model for HTTP admission and durable intake errors (%s)', (reason, model) => {
    const rejection = new ApiError(429, 'invalid_state', 'server diagnostic', { reason });
    const message = intakeReason(reason);
    expect(message).toContain(`${model} `);
    expect(importError(rejection)).toBe(message);
    expect(formatLocalizedError(rejection).text).toBe(message);
  });
});
