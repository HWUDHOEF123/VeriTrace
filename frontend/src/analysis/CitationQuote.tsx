import { useEffect, useState } from 'react';
import { getAgentQuote } from '../api/agent';
import { analysis as copy } from '../i18n/zh-CN/analysis';

const quoteCache = new Map<string, string | null>();

export function CitationQuote({ caseId, snapshotVersion, stepId, tag, range }: {
  caseId: string; snapshotVersion?: number; stepId: string; tag: string; range?: [number, number];
}) {
  const fullRange = range !== undefined;
  const key = `${caseId}:${snapshotVersion}:${stepId}:${tag}:${fullRange}`;
  const [state, setState] = useState<{ key: string; text: string | null | undefined }>({ key, text: quoteCache.get(key) });
  const text = state.key === key ? state.text : quoteCache.get(key);
  useEffect(() => {
    if (snapshotVersion !== undefined && quoteCache.has(key)) { setState({ key, text: quoteCache.get(key) ?? null }); return; }
    const controller = new AbortController();
    void getAgentQuote(caseId, stepId, tag, controller.signal, fullRange).then(
      value => { if (!controller.signal.aborted) { const text = value.text || null; if (snapshotVersion !== undefined) quoteCache.set(key, text); setState({ key, text }); } },
      () => { if (!controller.signal.aborted) setState({ key, text: null }); },
    );
    return () => controller.abort();
  }, [caseId, stepId, tag, fullRange, snapshotVersion, key]);

  if (text === undefined) return <p role="status">{copy.loadingQuote}</p>;
  if (text === null) return <p role="status">{fullRange ? copy.rangeUnavailable : copy.quoteError}</p>;
  if (text === copy.redactedQuote) return <p role="status">{text}</p>;
  if (range && [...text].length !== range[1] - range[0]) return <p role="status">{copy.rangeUnavailable}</p>;
  return <blockquote className="vt-analysis-quote whitespace-pre-wrap break-words">{fullRange ? <mark>{text}</mark> : text}</blockquote>;
}
