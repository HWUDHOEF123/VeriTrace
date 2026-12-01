import fixture from '../../../../fixtures/contracts/agent-turn-golden.json' with { type: 'json' };
import type {
  AgentCitations, AgentSession, AgentSSEEvent, AgentTurnRequest, AgentNodeSkeleton, AgentPathNode,
} from '../../api/agent-types';

export const golden = fixture as unknown as {
  session: AgentSession;
  turn_1: { frames: AgentSSEEvent[]; reopened: AgentSession; request: AgentTurnRequest };
  turn_2: { frames: AgentSSEEvent[]; reopened: AgentSession; request: AgentTurnRequest };
  quote: { node_id: string; tag: string; response: { text: string } };
  confirmation: {
    node_id: string;
    receipt: { decision_id: string; version: number };
    retry_receipt: { decision_id: string; version: number };
    reopened_skeleton: AgentNodeSkeleton;
    reopened_node: AgentPathNode;
  };
  error_frame: AgentSSEEvent;
  citation_validation: { text: string; citations: AgentCitations };
};

export function encodeFrames(frames: AgentSSEEvent[]) {
  return frames.map(({ event, data }) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');
}

export function streamResponse(frames: AgentSSEEvent[]) {
  return new Response(encodeFrames(frames), { headers: { 'Content-Type': 'text/event-stream' } });
}

export type RecordedTurn = Pick<typeof golden.turn_1, 'frames' | 'reopened'>;

// Some pre-existing workbench checks need their own relation IDs and warnings.
export function recordedAnswer(text: string, citations: AgentCitations, question = golden.turn_1.request.text): RecordedTurn {
  const user: AgentPathNode = { id: 'u1', kind: 'user', created_at_ts: golden.turn_1.reopened.updated_at_ts, payload: { ...golden.turn_1.request, text: question } };
  const step: AgentPathNode = { id: 'step1', kind: 'step', created_at_ts: golden.turn_1.reopened.updated_at_ts, payload: {
    name: 'get', args: {}, summary_zh: '已核对引用关系。', issued_tags: citations.items.flatMap(item =>
      item.relation_id ? [{ tag: item.tag, relation_id: item.relation_id, relation_version: 1 }] : []),
  } };
  const assistant: AgentPathNode = { id: 'a1', kind: 'assistant', created_at_ts: golden.turn_1.reopened.updated_at_ts, payload: {
    text, citations, next_steps: [], model: 'scripted', thinking: 'off',
  } };
  return {
    frames: [
      { event: 'turn', data: { user_node_id: user.id } },
      { event: 'step', data: { node_id: step.id, status: 'done', ...step.payload } },
      { event: 'token', data: { text } },
      { event: 'citations', data: citations },
      { event: 'done', data: { assistant_node_id: assistant.id, next_steps: [], steps: 1, elapsed_ms: 20 } },
    ],
    reopened: {
      ...golden.session, title: question, last_leaf_id: assistant.id, turn_count: 1,
      nodes: [
        { id: user.id, kind: 'user', parent_id: null, question_text: question, status: 'done' },
        { id: step.id, kind: 'step', parent_id: user.id, status: 'done' },
        { id: assistant.id, kind: 'assistant', parent_id: step.id, status: 'done' },
      ],
      path: [user, step, assistant],
    },
  };
}
