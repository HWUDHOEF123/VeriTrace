import { Fragment, type ReactNode } from 'react';
import type { AgentJudgment } from '../api/agent-types';
import { Badge } from '../components/ui';
import { analysis as copy } from '../i18n/zh-CN/analysis';

const citationPattern = /\[([RS]\d+)\]/g;
const confidencePattern = /\s*[（(]置信度[:：]\s*([高中低])[）)]\s*$/;
const listItem = /^\s*(?:([-*+•·])\s+|(\d+)[.．、)]\s*)(.+)$/;

type RenderCitation = (tag: string) => ReactNode;

function inline(text: string, citation: RenderCitation, allowEmphasis = true): ReactNode[] {
  const token = allowEmphasis
    ? /`([^`\n]+)`|\*\*\*([^*\n]+)\*\*\*|\*\*(?!\*)([^\n]+?)\*\*|(?<!\*)\*(?!\*)([^*\n]+)\*(?!\*)|(?<![\p{L}\p{N}_])_([^_\n]+)_(?![\p{L}\p{N}_])/gu
    : /`([^`\n]+)`/g;
  const nodes: ReactNode[] = [];
  const emitText = (plain: string) => {
    let start = 0;
    for (const match of plain.matchAll(citationPattern)) {
      nodes.push(plain.slice(start, match.index), <Fragment key={nodes.length}>{citation(match[1])}</Fragment>);
      start = match.index + match[0].length;
    }
    nodes.push(plain.slice(start));
  };
  let start = 0;
  for (const match of text.matchAll(token)) {
    emitText(text.slice(start, match.index));
    const [, code, both, strong, star, underscore] = match;
    const key = nodes.length;
    nodes.push(code ? <code key={key}>{code}</code> : both ? <strong key={key}><em>{inline(both, citation, false)}</em></strong> : strong
      ? <strong key={key}>{inline(strong, citation, false)}</strong>
      : <em key={key}>{inline(star ?? underscore, citation, false)}</em>);
    start = match.index + match[0].length;
  }
  emitText(text.slice(start));
  return nodes;
}

export function AnswerMarkdown({ text, citation, judgments }: {
  text: string;
  citation: RenderCitation;
  judgments: AgentJudgment[];
}) {
  let judgmentIndex = 0;
  function renderItem(entry: string) {
    const index = confidencePattern.test(entry) ? judgmentIndex++ : -1;
    const judgment = judgments.find(item => item.index === index);
    return <>
      {inline(entry, citation)}
      {judgment?.missing_citations && <Badge variant="warning">{copy.unsupported}</Badge>}
      {!!judgment?.invalid_tags.length && <Badge variant="danger">{copy.invalidTags(judgment.invalid_tags)}</Badge>}
    </>;
  }
  const blocks: ReactNode[] = [];
  const lines = text.split(/\r?\n/);
  const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());
  const tableSeparator = (line: string) => /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
  for (let index = 0; index < lines.length;) {
    const line = lines[index];
    const item = listItem.exec(line);
    const key = index++;
    if (!line.trim()) continue;
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      const body: string[] = [];
      while (index < lines.length) {
        const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(lines[index]);
        if (close && close[1][0] === fence[1][0] && close[1].length >= fence[1].length) { index++; break; }
        body.push(lines[index++]);
      }
      blocks.push(<pre key={key}><code>{body.join('\n')}</code></pre>);
    } else if (index < lines.length && line.includes('|') && tableSeparator(lines[index])) {
      const header = cells(line); index++;
      const rows: string[][] = [];
      while (index < lines.length && lines[index].trim() && lines[index].includes('|')) rows.push(cells(lines[index++]));
      blocks.push(<div className="vt-analysis-table-wrap" key={key}><table><thead><tr>{header.map((cell, i) => <th key={i}>{inline(cell, citation)}</th>)}</tr></thead>
        <tbody>{rows.map((row, i) => <tr key={i}>{header.map((_, j) => <td key={j}>{inline(row[j] ?? '', citation)}</td>)}</tr>)}</tbody></table></div>);
    } else if (/^ {0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,})$/.test(line)) {
      blocks.push(<hr key={key} />);
    } else if (/^ {0,3}>/.test(line)) {
      const quote = [line.replace(/^ {0,3}> ?/, '')];
      while (index < lines.length && /^ {0,3}>/.test(lines[index])) quote.push(lines[index++].replace(/^ {0,3}> ?/, ''));
      blocks.push(<blockquote key={key}>{quote.map((part, i) => <p key={i}>{inline(part, citation)}</p>)}</blockquote>);
    } else if (item) {
      const ordered = Boolean(item[2]);
      const indent = line.match(/^\s*/)?.[0].length ?? 0;
      const items: { text: string; children: string[] }[] = [{ text: item[3], children: [] }];
      while (index < lines.length) {
        if (!lines[index].trim() && index + 1 < lines.length && listItem.test(lines[index + 1])) { index++; continue; }
        const next = listItem.exec(lines[index]);
        if (!next) break;
        const depth = lines[index].match(/^\s*/)?.[0].length ?? 0;
        if (depth > indent) items[items.length - 1].children.push(lines[index++].slice(indent + 2));
        else if (depth === indent && Boolean(next[2]) === ordered) { items.push({ text: next[3], children: [] }); index++; }
        else break;
      }
      const List = ordered ? 'ol' : 'ul';
      blocks.push(<List key={key} start={ordered ? Number(item[2]) : undefined}>{items.map((entry, i) => <li key={i}>{renderItem(entry.text)}
        {!!entry.children.length && <AnswerMarkdown text={entry.children.join('\n')} citation={citation} judgments={[]} />}</li>)}</List>);
    } else {
      const heading = /^#{1,6}\s+(.+)$/.exec(line);
      blocks.push(heading ? <h3 key={key}>{inline(heading[1], citation)}</h3>
        : <p key={key} className="whitespace-pre-wrap">{inline(line, citation)}</p>);
    }
  }
  return <div className="vt-analysis-markdown">{blocks}</div>;
}
