import type {
  AgentSession, AgentSessionSummary, AgentSourceQuote, AgentSSEEvent, AgentTurnRequest,
  ConfirmProposalResponse, CreateAgentSessionRequest, PatchAgentSessionRequest,
} from './agent-types';
import { ApiError, currentAuthGeneration, notifyQuotaExhaustion, readSSEStream, request, requestJson } from './client';
import type { VersionResponse } from './types';
import { analysis as copy } from '../i18n/zh-CN/analysis';

const agentPath = (caseId: string) => `/cases/${encodeURIComponent(caseId)}/agent`;
const sessionPath = (caseId: string, id: string) => `${agentPath(caseId)}/sessions/${encodeURIComponent(id)}`;

function json(method: string, body: object, signal?: AbortSignal): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal };
}

export function listAgentSessions(caseId: string, signal?: AbortSignal) {
  return requestJson<AgentSessionSummary[]>(`${agentPath(caseId)}/sessions`, { signal });
}

export function createAgentSession(caseId: string, body: CreateAgentSessionRequest, signal?: AbortSignal) {
  return requestJson<AgentSession>(`${agentPath(caseId)}/sessions`, json('POST', body, signal));
}

export function getAgentSession(caseId: string, id: string, leaf?: string, signal?: AbortSignal) {
  const query = leaf ? `?leaf=${encodeURIComponent(leaf)}` : '';
  return requestJson<AgentSession>(sessionPath(caseId, id) + query, { signal });
}

export async function patchAgentSession(caseId: string, id: string, body: PatchAgentSessionRequest, signal?: AbortSignal) {
  await request(sessionPath(caseId, id), json('PATCH', body, signal));
}

export async function deleteAgentSession(caseId: string, id: string, signal?: AbortSignal) {
  await request(sessionPath(caseId, id), { method: 'DELETE', signal });
}

export function getAgentQuote(caseId: string, stepId: string, tag: string, signal?: AbortSignal, fullRange = false) {
  const query = fullRange ? '?full_range=true' : '';
  return requestJson<AgentSourceQuote>(
    `${agentPath(caseId)}/nodes/${encodeURIComponent(stepId)}/quote/${encodeURIComponent(tag)}${query}`, { signal, cache: 'no-store' },
  );
}

export function confirmAgentProposal(caseId: string, nodeId: string, signal?: AbortSignal) {
  return requestJson<ConfirmProposalResponse>(`${agentPath(caseId)}/proposals/${encodeURIComponent(nodeId)}/confirm`, { method: 'POST', signal });
}

export async function dismissAgentProposal(caseId: string, nodeId: string, signal?: AbortSignal) {
  await request(`${agentPath(caseId)}/proposals/${encodeURIComponent(nodeId)}/dismiss`, { method: 'POST', signal });
}

export function undoAgentAction(caseId: string, nodeId: string, signal?: AbortSignal) {
  return requestJson<VersionResponse>(`${agentPath(caseId)}/actions/${encodeURIComponent(nodeId)}/undo`, { method: 'POST', signal });
}

const turnEvents = new Set(['turn', 'reasoning', 'token', 'step', 'action', 'proposal', 'citations', 'done', 'error']);

export async function streamAgentTurn(
  caseId: string,
  id: string,
  body: AgentTurnRequest,
  receive: (frame: AgentSSEEvent) => void,
  signal: AbortSignal,
) {
  if (signal.aborted) return;
  const generation = currentAuthGeneration();
  const options = json('POST', body, signal);
  const response = await request(`${sessionPath(caseId, id)}/turns`, {
    ...options, headers: { ...options.headers, Accept: 'text/event-stream' },
  });
  if (!response.body) throw new ApiError(0, 'network_error', copy.incomplete);
  let terminal = false;
  try {
    await readSSEStream(response.body, ({ event, data }) => {
      if (terminal || signal.aborted || !event || !turnEvents.has(event) || !data) return;
      const frame = { event, data: JSON.parse(data) } as AgentSSEEvent;
      terminal = event === 'done' || event === 'error';
      if (frame.event === 'error') notifyQuotaExhaustion(frame.data.code, generation);
      receive(frame);
    });
  } catch (error) {
    if (signal.aborted) throw error;
    if (!terminal) throw new ApiError(0, 'network_error', copy.incomplete);
  }
  if (!terminal && !signal.aborted) throw new ApiError(0, 'network_error', copy.incomplete);
}
