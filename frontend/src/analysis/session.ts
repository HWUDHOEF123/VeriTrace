import type {
  AgentNodeSkeleton, AgentPathNode, AgentSession, AgentSSEEvent, AgentTurnRequest, AgentCitationItem, IssuedTag,
} from '../api/agent-types';
import { ApiError } from '../api/client';
import type { Snapshot } from '../api/types';
import { formatTimestamp, stepCalendarBoundary } from '../engine/time/format';
import { analysis as copy } from '../i18n/zh-CN/analysis';

// SSE frames omit the creation time until the saved path is fetched.
export type SessionNode<K extends AgentPathNode['kind'] = AgentPathNode['kind']> = {
  [Kind in K]: Omit<Extract<AgentPathNode, { kind: Kind }>, 'created_at_ts'> & { created_at_ts?: number }
}[K];
export type SessionView = Omit<AgentSession, 'path'> & { path: SessionNode[] };

export function formatEventTime(ts: number, timezone: string) {
  const nextMinute = stepCalendarBoundary(ts, timezone, 'minute', 1);
  const seconds = Math.floor((ts - (nextMinute - 60_000)) / 1000);
  const time = formatTimestamp(ts, timezone);
  return seconds ? `${time}:${String(seconds).padStart(2, '0')}` : time;
}

export function errorText(error: unknown) {
  if (error instanceof ApiError && error.code === 'network_error' && error.message === copy.incomplete) return copy.incomplete;
  const codes = error instanceof ApiError ? [error.details?.reason, error.code] : [error];
  const code = codes.find(value => typeof value === 'string' && Object.hasOwn(copy.errors, value));
  return code ? copy.errors[code as keyof typeof copy.errors] : copy.errors.unknown;
}

export function writeUndoTarget(node: SessionNode<'action' | 'proposal'>) {
  if (node.kind === 'action') return node.payload.undo_available ? { kind: 'action', id: node.id } as const : null;
  const { decision_id, kind } = node.payload;
  if (decision_id) return { kind: 'decision', id: decision_id } as const;
  if (kind === 'create_hypothesis' || kind === 'set_visibility') return { kind: 'action', id: node.id } as const;
  return null;
}

export function answerBody(text: string, streaming = false) {
  const lines = text.split('\n');
  let fence: string | undefined;
  let lastHeading: { index: number; title: string } | undefined;
  for (let index = 0; index < lines.length; index++) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(lines[index]);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !lines[index].slice(marker[0].length).trim()) fence = undefined;
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    const heading = /^ {0,3}##[ \t]+(.*)$/.exec(lines[index]);
    if (heading) lastHeading = { index, title: heading[1].trim() };
  }
  if (lastHeading?.title === '下一步') return lines.slice(0, lastHeading.index).join('\n').trim();
  if (streaming && !fence) {
    const last = lines.at(-1)!.trim();
    if (last && /^#{1,2}(?:[ \t]+(?:下(?:一(?:步)?)?)?)?$/.test(last)) return lines.slice(0, -1).join('\n').trim();
  }
  return text.trim();
}

export function branchLeaf(nodes: AgentNodeSkeleton[], id: string, preferred: ReadonlyMap<string, string>) {
  const children = new Map<string, AgentNodeSkeleton[]>();
  for (const node of nodes) {
    if (node.parent_id === null) continue;
    const siblings = children.get(node.parent_id) ?? [];
    siblings.push(node);
    children.set(node.parent_id, siblings);
  }
  let leaf = id;
  while (children.has(leaf)) {
    const next: AgentNodeSkeleton[] = children.get(leaf)!;
    leaf = (next.find(node => node.id === preferred.get(leaf)) ?? next.at(-1)!).id;
  }
  return leaf;
}

type Guide = 'tee' | 'elbow' | 'line' | 'gap';
type TreeRow = {
  node: AgentNodeSkeleton;
  parent: string | null;
  level: number;
  position: number;
  size: number;
  guides: Guide[];
};

export function sessionTree(nodes: ReadonlyMap<string, AgentNodeSkeleton>) {
  const visible = new Set([...nodes.values()]
    .filter(node => node.kind === 'user' || (node.kind === 'assistant' && node.status === 'done'))
    .map(node => node.id));
  const children = new Map<string | null, AgentNodeSkeleton[]>();
  for (const node of nodes.values()) {
    if (!visible.has(node.id)) continue;
    let parent = node.parent_id;
    while (parent !== null && !visible.has(parent)) {
      parent = nodes.get(parent)?.parent_id ?? null;
    }
    const siblings = children.get(parent) ?? [];
    siblings.push(node);
    children.set(parent, siblings);
  }

  const rows: TreeRow[] = [];
  const pending: TreeRow[] = [];
  function pushChildren(parent: string | null, level: number, guides: Guide[]) {
    const siblings = children.get(parent) ?? [];
    for (let i = siblings.length - 1; i >= 0; i--) {
      pending.push({ node: siblings[i], parent, level, position: i + 1, size: siblings.length,
        guides: siblings.length > 1 ? [...guides, i === siblings.length - 1 ? 'elbow' : 'tee'] : guides });
    }
  }
  pushChildren(null, 1, []);
  while (pending.length) {
    const row = pending.pop()!;
    rows.push(row);
    pushChildren(row.node.id, row.level + 1, row.guides.map(guide =>
      guide === 'tee' ? 'line' : guide === 'elbow' ? 'gap' : guide));
  }
  return rows;
}

export function relationIds(snapshot: Snapshot, objects: readonly (AgentCitationItem | IssuedTag)[]) {
  const relations = new Set<string>();
  const sources = new Set<string>();
  for (const item of objects) {
    if ('flags' in item && item.flags.some(flag => flag === 'invalid' || flag === 'deleted')) continue;
    if ('relation_id' in item && item.relation_id) relations.add(item.relation_id);
    if ('source_id' in item && item.source_id) sources.add(item.source_id);
  }
  if (sources.size) {
    for (const relation of snapshot.relations) {
      if (relation.evidences.some(item => sources.has(item.source_id))) relations.add(relation.id);
    }
  }
  return [...relations];
}

export function sessionAt(session: SessionView, parent: string | null): SessionView {
  const end = parent === null ? -1 : session.path.findIndex(node => node.id === parent);
  if (parent !== null && end < 0) throw new ApiError(404, 'not_found', copy.errors.not_found);
  return { ...session, path: session.path.slice(0, end + 1) };
}

export function withoutAnswerContent(session: SessionView): SessionView {
  return { ...session, path: [], nodes: session.nodes.map(node =>
    node.answer_preview === undefined ? node : { ...node, answer_preview: undefined }) };
}

export function addNode(session: SessionView, node: SessionNode, status: AgentNodeSkeleton['status']) {
  const parent_id = session.path.at(-1)?.id ?? null;
  const skeleton: AgentNodeSkeleton = { id: node.id, parent_id, kind: node.kind, status };
  if (node.kind === 'user') skeleton.question_text = node.payload.text;
  return { ...session, path: [...session.path, node], nodes: [...session.nodes, skeleton] };
}

export function updateStatus(session: SessionView, id: string, status: AgentNodeSkeleton['status']): SessionView {
  return { ...session, nodes: session.nodes.map(node => node.id === id ? { ...node, status } : node) };
}

export function recordTurnFrame(session: SessionView, frame: AgentSSEEvent, request: AgentTurnRequest) {
  switch (frame.event) {
    case 'turn': {
      const { text, view, origin, time_scope } = request;
      return addNode(session, { id: frame.data.user_node_id, kind: 'user',
        payload: { text, view, origin, mode: request.expected_mode ?? session.mode, time_scope } }, 'running');
    }
    case 'step': {
      const { node_id, name, summary_zh, issued_tags, status, batch, intent } = frame.data;
      return addNode(session, { id: node_id, kind: 'step', payload: { name, args: {}, summary_zh, issued_tags, batch, intent } }, status);
    }
    case 'action': {
      const { node_id, kind, undo_available, summary_zh } = frame.data;
      return addNode(session, { id: node_id, kind: 'action', payload: { kind, args: {}, reason: '', result: { summary_zh }, undo_available } }, 'applied');
    }
    case 'proposal': {
      const { node_id, kind, preview } = frame.data;
      return addNode(session, { id: node_id, kind: 'proposal', payload: { kind, preview, args: {}, reason: '' } }, 'pending');
    }
    default:
      return session;
  }
}

export function groupTurns(session: SessionView) {
  const turns: {
    user: SessionNode<'user'>;
    steps: SessionNode<'step'>[];
    writes: SessionNode<'action' | 'proposal'>[];
    activities: SessionNode<'step' | 'action' | 'proposal'>[];
    answerId?: string;
    answerTime?: number;
    answer?: Extract<AgentPathNode, { kind: 'assistant' }>['payload'];
  }[] = [];
  for (const node of session.path) {
    if (node.kind === 'user') {
      turns.push({ user: node, steps: [], writes: [], activities: [] });
      continue;
    }
    const turn = turns.at(-1);
    if (!turn) continue;
    if (node.kind !== 'assistant') turn.activities.push(node);
    if (node.kind === 'step') turn.steps.push(node);
    else if (node.kind === 'assistant') {
      turn.answer = node.payload;
      turn.answerId = node.id;
      turn.answerTime = node.created_at_ts;
    } else turn.writes.push(node);
  }
  return turns;
}
