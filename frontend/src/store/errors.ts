import { ApiError } from '../api/client';
import { objectDeletion as deletionCopy, zhCN } from '../i18n/zh-CN';
import { quotaExhaustion } from '../i18n/zh-CN/auth';
import { manualEntities as manualEntityCopy } from '../i18n/zh-CN/manual-entities';
import { objectBrowser } from '../i18n/zh-CN/object-browser';
import { intake } from '../i18n/zh-CN/source-import';
import { workspace } from '../i18n/zh-CN/workspace';
import type { ToastLevel } from './workbenchStore';

const localizedReasons: Partial<Record<string, Record<string, string>>> = {
  invalid_state: {
    ...quotaExhaustion,
    manual_entity_type_locked: manualEntityCopy.typeLocked,
    image_draft_changed: intake.draftChanged,
    source_busy: objectBrowser.deleteSource.busy,
    unsafe_source_deletion: objectBrowser.deleteSource.unsafe,
    unsafe_object_deletion: deletionCopy.unsafe,
  },
};

export function extractErrorCode(err: unknown): string | null {
  if (err instanceof ApiError) {
    return err.code;
  }
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && code) {
      return code;
    }
  }
  return null;
}

export function formatLocalizedError(err: unknown): { level: ToastLevel; text: string } {
  const code = extractErrorCode(err);
  if (code === 'snapshot_busy') return { level: 'warning', text: workspace.snapshotBusy };
  if (code === 'stale_version') return { level: 'info', text: zhCN.errors.stale_version };
  if (code && Object.hasOwn(zhCN.errors, code)) {
    const reason = err instanceof ApiError ? err.details?.reason : undefined;
    const reasons = localizedReasons[code];
    return {
      level: code === 'fixture_read_only' ? 'warning' : 'error',
      text: reasons && typeof reason === 'string' && Object.hasOwn(reasons, reason)
        ? reasons[reason]
        : zhCN.errors[code as keyof typeof zhCN.errors],
    };
  }
  return { level: 'error', text: zhCN.errors.unknown };
}

export function isStaleVersionError(err: unknown): boolean {
  if (err instanceof ApiError) {
    return err.status === 409 && err.code === 'stale_version';
  }
  if (err && typeof err === 'object' && 'status' in err) {
    const status = (err as { status?: unknown }).status;
    const code = extractErrorCode(err);
    return status === 409 && (code === 'stale_version' || code === null);
  }
  return false;
}
