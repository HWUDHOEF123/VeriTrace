import { intake } from '../i18n/zh-CN/source-import';
import { intakeReason } from './errors';

export function ErrorNote({ reason, pages }: { reason: string; pages?: number[] }) {
  return <div className="rounded-vt-sm border border-danger-border bg-danger-bg px-3 py-2 text-vt-sm text-danger-fg" role="alert">
    <h2 className="font-medium">{intakeReason(reason, pages)}</h2>
    {Object.hasOwn(intake.errors, reason) && <details>
      <summary>{intake.errorDetails}</summary>
      <code className="text-vt-xs">{reason}</code>
    </details>}
  </div>;
}
