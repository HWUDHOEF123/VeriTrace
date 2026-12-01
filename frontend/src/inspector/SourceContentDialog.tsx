import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Loader2, X } from 'lucide-react';
import { getSourceContent } from '../api/client';
import type { SourceContentResponse } from '../api/types';
import { Badge, Button, Dialog, IconButton } from '../components/ui';
import { zhCN } from '../i18n/zh-CN';
import { inspector } from '../i18n/zh-CN/inspector';

const copy = inspector.sourceContent;

type CitationRange = { chunk_index: number; char_range: [number, number] };

function splitExcerpt(content: SourceContentResponse, highlightText?: string, citation?: CitationRange) {
  const text = content.text;
  if (citation && !highlightText) {
    const chunk = content.chunks.find(item => item.index === citation.chunk_index);
    const [start, end] = citation.char_range;
    if (chunk && start >= 0 && end > start && chunk.char_start + end <= chunk.char_end) {
      const characters = Array.from(text);
      const offset = chunk.char_start + start;
      const excerpt = Array.from(chunk.text).slice(start, end).join('');
      if (excerpt && characters.slice(offset, chunk.char_start + end).join('') === excerpt) {
        const before = characters.slice(0, offset).join('');
        return [before, excerpt, text.slice(before.length + excerpt.length)];
      }
    }
  }
  const index = highlightText ? text.indexOf(highlightText) : -1;
  return index >= 0 && highlightText
    ? [text.slice(0, index), highlightText, text.slice(index + highlightText.length)]
    : [text];
}

export function SourceContentDialog({ caseId, sourceId, title, highlightText, citation, onClose }: {
  caseId: string;
  sourceId: string;
  title: string;
  highlightText?: string;
  citation?: CitationRange;
  onClose: () => void;
}) {
  const [content, setContent] = useState<SourceContentResponse | null>();
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [copyState, setCopyState] = useState<'copied' | 'error'>();
  const activeMark = useRef<HTMLElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    void getSourceContent(caseId, sourceId, controller.signal).then(
      result => { if (!controller.signal.aborted) setContent(result); },
      () => { if (!controller.signal.aborted) setContent(null); },
    );
    return () => controller.abort();
  }, [caseId, sourceId, attempt]);

  const text = content?.source_id === sourceId ? content.text : '';
  const characterCount = useMemo(() => Array.from(text).length, [text]);
  const parts = useMemo(() => {
    if (!content || !text) return [];
    if (!query) return splitExcerpt(content, highlightText, citation);
    const literal = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return text.split(new RegExp('(' + literal + ')', 'giu'));
  }, [content, text, query, highlightText, citation]);
  const matches = Math.floor(parts.length / 2);

  useLayoutEffect(() => {
    activeMark.current?.scrollIntoView?.({ block: 'center', inline: 'nearest' });
  }, [active, parts]);

  function step(direction: number) {
    if (matches) setActive(index => (index + direction + matches) % matches);
  }

  async function copyText() {
    try {
      await navigator.clipboard.writeText(text);
      setCopyState('copied');
    } catch {
      setCopyState('error');
    }
  }

  return <Dialog title={content?.title ?? title} open onClose={onClose}
    className="!w-[min(92vw,52rem)] [&>h2]:pr-9 [&>h2]:wrap-anywhere"
    onKeyDown={event => {
      event.stopPropagation();
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    }}>
    <IconButton className="absolute top-3 right-3" label={zhCN.actions.close} variant="ghost" onClick={onClose}>
      <X size={16} aria-hidden="true" />
    </IconButton>
    {content === undefined && <p role="status" className="flex items-center gap-2 text-sm text-[var(--vt-fg-muted)]">
      <Loader2 size={16} aria-hidden="true" className="motion-safe:animate-spin" />{copy.loading}
    </p>}
    {content === null && <div className="flex flex-wrap items-center gap-2">
      <p role="alert">{copy.error}</p>
      <Button size="sm" onClick={() => { setContent(undefined); setAttempt(value => value + 1); }}>{copy.retry}</Button>
    </div>}
    {content && <>
      <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-[var(--vt-fg-muted)]">
        <Badge>{zhCN.sourceKinds[content.kind]}</Badge>
        <span>{copy.counts(characterCount, content.chunks.length)}</span>
      </div>
      {!text ? <p role="status">{copy.empty}</p> : <>
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <input type="search" aria-label={copy.search} placeholder={copy.search} value={query}
            className="vt-input vt-source-search flex-1"
            onChange={event => { setQuery(event.currentTarget.value); setActive(0); }}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                event.preventDefault();
                step(event.shiftKey ? -1 : 1);
              }
            }} />
          <div className="flex items-center gap-1">
            <IconButton size="sm" label={copy.previous} disabled={!query || !matches} onClick={() => step(-1)}>
              <ChevronUp size={16} aria-hidden="true" />
            </IconButton>
            <IconButton size="sm" label={copy.next} disabled={!query || !matches} onClick={() => step(1)}>
              <ChevronDown size={16} aria-hidden="true" />
            </IconButton>
          </div>
          <Button size="sm" onClick={() => void copyText()}>{copyState === 'copied' ? copy.copied : copy.copy}</Button>
        </div>
        <p role="status" className="mb-2 text-xs text-[var(--vt-fg-muted)]">
          {query && (matches ? copy.matches(active + 1, matches) : copy.noMatches)}
        </p>
        <p role="status" className={copyState === 'error' ? 'mb-2 text-sm' : 'sr-only'}>
          {copyState === 'copied' ? copy.copied : copyState === 'error' ? copy.copyError : null}
        </p>
        <div tabIndex={0} role="region" aria-label={copy.open}
          className="max-h-[58dvh] overflow-auto overscroll-contain rounded-md border border-[var(--vt-border)] bg-[var(--vt-bg-sunken)] px-4 py-3">
          <p className="mx-auto max-w-[66ch] whitespace-pre-wrap wrap-anywhere text-sm leading-relaxed sm:text-base sm:leading-loose">
            {parts.map((part, index) => {
              if (index % 2 === 0) return <Fragment key={index}>{part}</Fragment>;
              const selected = index === active * 2 + 1;
              return <mark key={index} ref={selected ? activeMark : undefined}
                className="vt-source-match" data-active={selected || undefined}>{part}</mark>;
            })}
          </p>
        </div>
      </>}
    </>}
  </Dialog>;
}
