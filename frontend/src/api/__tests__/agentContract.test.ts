import { describe, expect, expectTypeOf, it } from 'vitest';
import golden from '../../../../fixtures/contracts/agent-turn-golden.json';
import type {
  AgentCitations,
  AgentMode,
  AgentStepEvent,
  AgentNodeKind,
  AgentPathNode,
  AgentSession,
  AgentSourceQuote,
  AgentSSEEvent,
  AgentTurnRequest,
  ConfirmProposalResponse,
  CreateAgentSessionRequest,
  PatchAgentSessionRequest,
} from '../agent-types';

// JSON imports widen string literals and infer tuples as arrays. Keep the DTO
// shapes checked by tsc. Missing keys in inferred JSON unions appear as undefined.
type JsonImport<T> =
  T extends string ? string :
  T extends readonly (infer Item)[] ? JsonImport<Item>[] :
  T extends object ? {
    [K in keyof T]: JsonImport<T[K]> | (string extends keyof T ? undefined : never)
  } : T;

const turns = [golden.turn_1, golden.turn_2];
const frames = [
  ...golden.turn_1.frames, ...golden.turn_2.frames, golden.error_frame,
] satisfies JsonImport<AgentSSEEvent>[];
const sessions = [
  golden.session, golden.turn_1.reopened, golden.turn_2.reopened,
] satisfies JsonImport<AgentSession>[];
const confirmedNode = golden.confirmation.reopened_node satisfies JsonImport<AgentPathNode>;

type EventName = AgentSSEEvent['event'];

const eventFields = {
  turn: { user_node_id: true },
  reasoning: { text: true },
  token: { text: true },
  step: { node_id: true, name: true, summary_zh: true, status: true, issued_tags: true, batch: true, intent: true },
  action: { node_id: true, kind: true, summary_zh: true, undo_available: true },
  proposal: { node_id: true, kind: true, preview: true },
  citations: { items: true, judgments: true },
  done: { assistant_node_id: true, next_steps: true, steps: true, elapsed_ms: true },
  error: { code: true, message: true },
} satisfies {
  [K in EventName]: Record<keyof Extract<AgentSSEEvent, { event: K }>['data'], true>
};

function isEventName(event: string): event is EventName {
  return Object.hasOwn(eventFields, event);
}

const nodeKinds = {
  user: true,
  assistant: true,
  step: true,
  action: true,
  proposal: true,
} satisfies Record<AgentNodeKind, true>;

describe('F6 shared agent contract', () => {
  it('uses the declared SSE events and one terminal frame per turn', () => {
    expect(new Set(frames.map(frame => frame.event))).toEqual(new Set(Object.keys(eventFields)));
    for (const frame of frames) {
      if (isEventName(frame.event)) {
        const keys = Object.keys(eventFields[frame.event]).filter(key =>
          frame.event !== 'step' || !['batch', 'intent'].includes(key) || Object.hasOwn(frame.data, key));
        expect(Object.keys(frame.data).sort()).toEqual(keys.sort());
      }
    }
    for (const turn of turns) {
      const terminal = turn.frames.filter(frame => frame.event === 'done' || frame.event === 'error');
      expect(terminal).toEqual([turn.frames.at(-1)]);
    }
  });

  it('groups step events by batch and carries public intent on the first step only', () => {
    expectTypeOf<AgentStepEvent['data']['batch']>().toEqualTypeOf<number | undefined>();
    expectTypeOf<AgentStepEvent['data']['intent']>().toEqualTypeOf<string | undefined>();
    const steps = golden.turn_1.frames.filter(frame => frame.event === 'step');
    expect(steps.map(({ data }) => [data.batch, data.intent])).toEqual([
      [1, golden.turn_1.model_rounds[0].text], [1, undefined], [2, undefined], [2, undefined],
    ]);
  });

  it('reopens a completed path with the declared node kinds', () => {
    expect(new Set(sessions.flatMap(session => session.path.map(node => node.kind))))
      .toEqual(new Set(Object.keys(nodeKinds)));
    for (const session of sessions) {
      const skeleton = new Map(session.nodes.map(node => [node.id, node.kind]));
      for (const node of session.path) {
        expect(skeleton.get(node.id)).toBe(node.kind);
        for (const internal of ['result_json', 'quotes', 'inverse', 'expected_versions']) {
          expect(node.payload).not.toHaveProperty(internal);
        }
      }
    }
    expect(confirmedNode.kind).toBe('proposal');
    expect(golden.confirmation.reopened_skeleton.status).toBe('applied');
  });

  it('covers HTTP requests, confirmed receipt, original quote, and citation validation', () => {
    expect(golden.create_session_request satisfies CreateAgentSessionRequest).toEqual({ title: '' });
    expect(golden.patch_session_request satisfies PatchAgentSessionRequest).toEqual({ last_leaf_id: 'a2' });
    const requests = turns.map(turn => turn.request) satisfies JsonImport<AgentTurnRequest>[];
    expectTypeOf<AgentTurnRequest['expected_mode']>().toEqualTypeOf<AgentMode | undefined>();
    expect(requests.every(request => !Object.hasOwn(request, 'expected_mode'))).toBe(true);
    expect(requests.map(request => request.origin)).toEqual(['typed', 'typed']);
    expect(requests.map(request => request.parent_id)).toEqual([null, 'a1']);
    expect(golden.confirmation.receipt satisfies ConfirmProposalResponse).toEqual(golden.confirmation.retry_receipt);
    expectTypeOf<ConfirmProposalResponse['decision_id']>().toEqualTypeOf<string | null>();
    expect((golden.quote.response satisfies AgentSourceQuote).text).not.toBe('');
    expect((golden.citation_validation.citations satisfies JsonImport<AgentCitations>)
      .items.flatMap(item => item.flags)).toEqual(['changed', 'invalid']);
  });
});
