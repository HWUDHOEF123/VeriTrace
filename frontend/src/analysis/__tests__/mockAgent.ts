import { expect, type Page } from '@playwright/test';
import type { AgentSession, AgentTurnRequest, PatchAgentSessionRequest } from '../../api/agent-types';
import { encodeFrames, golden, type RecordedTurn } from './golden';

export function agentFixture(caseApi: string, recordings: RecordedTurn[], initial?: AgentSession, readOnly = false) {
  const requests: AgentTurnRequest[] = [];
  const patches: PatchAgentSessionRequest[] = [];
  const confirmations: unknown[] = [];
  const reads: (string | null)[] = [];
  const paths = new Map<string, AgentSession>();
  let session = initial && (readOnly ? { ...initial, mode: 'read_only' as const } : initial);
  if (initial?.last_leaf_id) paths.set(initial.last_leaf_id, initial);
  let confirmed = false;
  let admitted = 0;

  const attach = (page: Page) => page.route(`**${caseApi}/agent/**`, async route => {
    const request = route.request();
    const url = new URL(request.url());
    const endpoint = url.pathname.split('/agent/')[1];
    const method = request.method();
    const sessionRoute = 'sessions/' + golden.session.id;
    if (endpoint === 'sessions' && method === 'GET') {
      return route.fulfill({ json: session ? [session] : [] });
    }
    if (endpoint === 'sessions' && method === 'POST') {
      session = { ...golden.session, mode: 'read_only' };
      return route.fulfill({ json: session });
    }
    if (endpoint === sessionRoute && method === 'GET') {
      expect(session).toBeDefined();
      const requestedLeaf = url.searchParams.get('leaf');
      reads.push(requestedLeaf);
      const leaf = requestedLeaf || session?.last_leaf_id;
      const path = leaf ? paths.get(leaf)?.path : session?.path;
      return route.fulfill({ json: { ...session, path: path?.map(node =>
        confirmed && node.id === golden.confirmation.node_id ? golden.confirmation.reopened_node : node) ?? [] } });
    }
    if (endpoint === sessionRoute && method === 'PATCH') {
      const body = request.postDataJSON() as PatchAgentSessionRequest;
      patches.push(body);
      session = { ...session!, ...body };
      return route.fulfill({ status: 204 });
    }
    if (endpoint === sessionRoute + '/turns' && method === 'POST') {
      const body = request.postDataJSON() as AgentTurnRequest;
      requests.push(body);
      if (body.expected_mode !== undefined && body.expected_mode !== session?.mode) {
        return route.fulfill({ status: 409, json: {
          code: 'invalid_state', message: 'The session mode changed', details: { reason: 'session_mode_changed' },
        } });
      }
      const turn = recordings[admitted++];
      expect(turn).toBeDefined();
      const nodes = new Map(session?.nodes.map(node => [node.id, node]));
      for (const node of turn.reopened.nodes) nodes.set(node.id, node);
      session = { ...turn.reopened, mode: session?.mode ?? turn.reopened.mode, nodes: [...nodes.values()] };
      if (session.last_leaf_id) paths.set(session.last_leaf_id, session);
      return route.fulfill({ contentType: 'text/event-stream', body: encodeFrames(turn.frames) });
    }
    if (endpoint === `nodes/${golden.quote.node_id}/quote/${golden.quote.tag}` && method === 'GET') {
      return route.fulfill({ json: golden.quote.response });
    }
    if (endpoint === `proposals/${golden.confirmation.node_id}/confirm` && method === 'POST') {
      const receipt = confirmed ? golden.confirmation.retry_receipt : golden.confirmation.receipt;
      confirmed = true;
      confirmations.push(receipt);
      session = { ...session!, nodes: session!.nodes.map(node =>
        node.id === golden.confirmation.node_id ? golden.confirmation.reopened_skeleton : node) };
      return route.fulfill({ json: receipt });
    }
    throw new Error(`Unexpected agent request ${method} ${url.pathname}`);
  });
  return { attach, requests, patches, confirmations, reads };
}

export async function mockAgent(page: Page, caseApi: string, recordings: RecordedTurn[], initial?: AgentSession) {
  const fixture = agentFixture(caseApi, recordings, initial);
  await fixture.attach(page);
  return fixture;
}
