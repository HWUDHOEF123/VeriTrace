import { useId, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CaseInfo } from '../api/types';
import { dateInput, readDate } from '../components/CaseDate';
import { Button } from '../components/ui';
import { formatCaseTime } from '../engine/time/format';
import { zhCN } from '../i18n/zh-CN';
import { SourceCalendar } from '../panels/SourceCalendar';

const t = zhCN.timeline;

export function AsOfField({ info, effectiveTs, inferred, short, jumpTo }: {
  info: CaseInfo;
  effectiveTs: number;
  inferred: boolean;
  short: boolean;
  jumpTo: (ts: number) => void;
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const popupId = useId();
  const labelId = useId();
  const value = short || anchor ? dateInput(effectiveTs, info) : '';
  const label = formatCaseTime(effectiveTs, info.timezone, { inferred });
  const close = (restoreFocus = true) => {
    setAnchor(null);
    if (restoreFocus) anchor?.focus({ preventScroll: true });
  };

  return (
    <div className="vt-as-of-row" data-testid="timeline-as-of">
      <span id={labelId} hidden>{t.asOfLabel}</span>
      <Button className="vt-timeline-date-bubble" data-testid="timeline-date-bubble" size="sm"
        aria-labelledby={labelId} aria-description={label} title={label} aria-haspopup="dialog"
        aria-expanded={Boolean(anchor)} aria-controls={anchor ? popupId : undefined}
        onClick={event => { if (anchor) close(); else setAnchor(event.currentTarget); }}>
        {short ? `${inferred ? zhCN.relationFlags.inferredDatePrefix : ''}${value.slice(5, 10)}` : label}
      </Button>
      {anchor && createPortal(
        <div data-timeline-calendar>
          <SourceCalendar id={popupId} labelId={labelId} anchor={anchor} value={value}
            isValid={draft => readDate(draft, info) !== null} onClose={close}
            onConfirm={(draft, restoreFocus) => {
              const ts = readDate(draft, info);
              if (draft !== value && ts !== null) jumpTo(ts);
              close(restoreFocus);
            }} />
        </div>, document.body)}
    </div>
  );
}
