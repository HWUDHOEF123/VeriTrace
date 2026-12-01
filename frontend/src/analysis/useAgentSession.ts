import { useEffect, useRef, useState } from 'react';
import {
  confirmAgentProposal, createAgentSession, deleteAgentSession, dismissAgentProposal, getAgentSession,
  listAgentSessions, patchAgentSession, streamAgentTurn, undoAgentAction,
} from '../api/agent';
import { ApiError, undoDecision } from '../api/client';
import type {
  AgentCitations, AgentMode, AgentSession, AgentSessionSummary, AgentTurnErrorCode, AgentTurnRequest,
} from '../api/agent-types';
import { useWorkbenchStore } from '../store/workbenchStore';
import { analysis as copy } from '../i18n/zh-CN/analysis';
import { addNode, answerBody, branchLeaf, errorText, recordTurnFrame, sessionAt, updateStatus, withoutAnswerContent, writeUndoTarget, type SessionNode, type SessionView } from './session';

const emptyCitations: AgentCitations = { items: [], judgments: [] };

function tabPosition(caseId: string, key: string, value?: string) {
  const storageKey = `vt-analysis:${caseId}:${key}`;
  try {
    if (value !== undefined) sessionStorage.setItem(storageKey, value);
    return sessionStorage.getItem(storageKey) ?? undefined;
  } catch {
    return undefined;
  }
}

export function useAgentSession(caseId: string, readOnly: boolean) {
  const [session, setSession] = useState<SessionView>();
  const [sessions, setSessions] = useState<AgentSessionSummary[]>([]);
  const [busyKind, setBusyKind] = useState<'history' | 'other'>();
  const [error, setError] = useState('');
  const [retryableError, setRetryableError] = useState(true);
  const [turnErrors, setTurnErrors] = useState<Record<string, string>>({});
  const [stream, setStream] = useState<{ text: string }>();
  const operation = useRef<AbortController>(null);
  const pathRead = useRef<AbortController>(null);
  const running = useRef<AbortController>(null);
  const preferred = useRef(new Map<string, string>());
  const syncedVersion = useRef(0);

  function show(value: SessionView) {
    setSession(value);
    const { id, title, updated_at_ts, turn_count, mode } = value;
    setSessions(items => [{ id, title, updated_at_ts, turn_count, mode }, ...items.filter(item => item.id !== id)]
      .sort((a, b) => b.updated_at_ts - a.updated_at_ts));
  }

  function remember(value: SessionView) {
    tabPosition(caseId, 'session', value.id);
    const leaf = value.path.at(-1)?.id;
    tabPosition(caseId, value.id, leaf ?? '');
    const parents = new Map(value.nodes.map(node => [node.id, node.parent_id]));
    for (const node of value.path) {
      const parent = parents.get(node.id);
      if (parent) preferred.current.set(parent, node.id);
    }
  }

  function cancelPathRead() {
    pathRead.current?.abort();
    pathRead.current = null;
  }

  async function run(work: (signal: AbortSignal) => Promise<void>, kind: 'history' | 'other' = 'other', retryable = true) {
    if (operation.current) return false;
    cancelPathRead();
    const controller = new AbortController();
    operation.current = controller;
    setBusyKind(kind);
    setError('');
    setRetryableError(retryable);
    try {
      await work(controller.signal);
      return !controller.signal.aborted;
    } catch (cause) {
      if (!controller.signal.aborted) setError(errorText(cause));
      return false;
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        setBusyKind(undefined);
      }
    }
  }

  async function load(id: string, signal: AbortSignal) {
    const position = tabPosition(caseId, id);
    const leaf = position || undefined;
    let value: AgentSession;
    try {
      value = await getAgentSession(caseId, id, leaf, signal);
    } catch (cause) {
      if (!leaf || !(cause instanceof ApiError) || cause.status !== 404) throw cause;
      value = await getAgentSession(caseId, id, undefined, signal);
    }
    const last = position === '' ? undefined : value.path.at(-1);
    if (last?.kind === 'user') value = await readInterruptedTurn(value, last.id, signal);
    signal.throwIfAborted();
    const active = position === '' ? sessionAt(value, null) : value;
    show(active);
    remember(active);
    if (last?.kind === 'user' && value.nodes.find(node => node.id === last.id)?.status === 'running') {
      tabPosition(caseId, id, last.id);
      setError(copy.incomplete);
    }
  }

  async function readInterruptedTurn(value: AgentSession, userId: string, signal: AbortSignal) {
    // A transport abort can arrive before the server has closed the turn and saved its receipts.
    for (const delay of [150, 350, 750, 1500, 2500]) {
      if (value.nodes.find(node => node.id === userId)?.status !== 'running') break;
      signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, delay);
        const abort = () => { clearTimeout(timer); reject(signal.reason); };
        signal.addEventListener('abort', abort, { once: true });
      });
      signal.throwIfAborted();
      value = await getAgentSession(caseId, value.id, userId, signal);
    }
    const leaf = branchLeaf(value.nodes.filter(node => node.kind !== 'user'), userId, preferred.current);
    if (leaf !== value.path.at(-1)?.id) value = await getAgentSession(caseId, value.id, leaf, signal);
    if (value.nodes.find(node => node.id === userId)?.status === 'running') {
      value = updateStatus(value, userId, 'error') as AgentSession;
      setTurnErrors(items => ({ ...items, [userId]: copy.incomplete }));
    }
    return value;
  }

  function reload() {
    void run(async signal => {
      const items = await listAgentSessions(caseId, signal);
      setSessions(items);
      const last = tabPosition(caseId, 'session');
      const id = (items.find(item => item.id === last) ?? items[0])?.id;
      if (id) await load(id, signal);
      else setSession(undefined);
    });
  }

  useEffect(() => {
    reload();
    return () => {
      cancelPathRead();
      operation.current?.abort();
      running.current?.abort();
      operation.current = null;
    };
  }, [caseId]);

  function selectSession(id: string, selected: () => void) {
    return run(async signal => {
      await load(id, signal);
      selected();
    }, 'history');
  }

  async function create(signal: AbortSignal) {
    const value = await createAgentSession(caseId, {}, signal);
    signal.throwIfAborted();
    show(value);
    remember(value);
    return value;
  }

  function newSession(created: () => void) {
    return run(async signal => {
      await create(signal);
      created();
    });
  }

  function rename(id: string, title: string) {
    return run(async signal => {
      await patchAgentSession(caseId, id, { title }, signal);
      signal.throwIfAborted();
      setSessions(items => items.map(item => item.id === id ? { ...item, title } : item));
      setSession(active => active?.id === id ? { ...active, title } : active);
    }, 'history');
  }

  function remove(id: string, removed: () => void) {
    return run(async signal => {
      await deleteAgentSession(caseId, id, signal);
      signal.throwIfAborted();
      const others = sessions.filter(item => item.id !== id);
      removed();
      setSessions(others);
      if (session?.id !== id) return;
      setSession(undefined);
      if (others[0]) await load(others[0].id, signal);
    }, 'history');
  }

  function changeMode(mode: AgentMode) {
    if (readOnly) return;
    return run(async signal => {
      const value = session ?? await create(signal);
      await patchAgentSession(caseId, value.id, { mode }, signal);
      signal.throwIfAborted();
      show({ ...value, mode });
    });
  }

  function selectPath(leaf: string | null, selected: () => void) {
    if (!session || operation.current) return;
    cancelPathRead();
    const controller = new AbortController();
    const { signal } = controller;
    pathRead.current = controller;
    setError('');
    void (async () => {
      try {
        const value = leaf === null || session.path.some(node => node.id === leaf) ? session
          : await getAgentSession(caseId, session.id, leaf, signal);
        signal.throwIfAborted();
        const active = sessionAt(value, leaf);
        show(active);
        remember(active);
        selected();
      } catch (cause) {
        if (!signal.aborted) setError(errorText(cause));
      } finally {
        if (pathRead.current === controller) pathRead.current = null;
      }
    })();
    return () => controller.abort();
  }

  function selectBranch(userId: string, located: () => void) {
    if (session) selectPath(branchLeaf(session.nodes, userId, preferred.current), located);
  }

  function send(request: AgentTurnRequest, clearDraft?: () => void) {
    return run(async signal => {
      let original = session ?? await create(signal);
      if (request.parent_id && !original.path.some(node => node.id === request.parent_id)) {
        original = await getAgentSession(caseId, original.id, request.parent_id, signal);
        signal.throwIfAborted();
      }
      let current = sessionAt(original, request.parent_id);
      if (readOnly) current = { ...current, mode: 'read_only' };
      const controller = new AbortController();
      running.current = controller;
      let text = '';
      let userId: string | undefined;
      let assistantId: string | undefined;
      let failure: AgentTurnErrorCode | undefined;
      let message: string | undefined;
      let citations = emptyCitations;
      setStream({ text });
      try {
        await streamAgentTurn(caseId, original.id, request, frame => {
          if (frame.event === 'turn') {
            userId = frame.data.user_node_id;
            tabPosition(caseId, original.id, userId);
            clearDraft?.();
          }
          if (frame.event === 'token') text += frame.data.text;
          if (frame.event === 'step' || frame.event === 'action' || frame.event === 'proposal') text = '';
          if (frame.event === 'reasoning') return;
          if (frame.event === 'citations') citations = frame.data;
          if (frame.event === 'error') {
            failure = frame.data.code;
            setStream(undefined);
            if (failure === 'source_deleted') setSession(withoutAnswerContent(current));
            return;
          }
          if (frame.event === 'done' && userId) {
            assistantId = frame.data.assistant_node_id;
            tabPosition(caseId, `${original.id}:elapsed:${assistantId}`, String(frame.data.elapsed_ms));
            current = addNode(updateStatus(current, userId, 'done'), {
              id: assistantId, kind: 'assistant',
              payload: { text: answerBody(text), citations, next_steps: frame.data.next_steps, model: '', thinking: request.thinking ?? 'off' },
            }, 'done');
            current = { ...current, last_leaf_id: assistantId, turn_count: current.turn_count + 1,
              title: current.title || [...request.text].slice(0, 24).join('') };
            show(current);
            setStream(undefined);
            return;
          }
          current = recordTurnFrame(current, frame, request);
          if (current.path.length > 0 && userId) setSession(current);
          setStream({ text: answerBody(text, true) });
        }, controller.signal);
      } catch (cause) {
        if (!controller.signal.aborted && !signal.aborted) {
          message = errorText(cause);
          if (cause instanceof ApiError && cause.status === 409 && cause.details?.reason === 'session_mode_changed') {
            setStream(undefined);
            const id = original.id;
            const saved = await getAgentSession(caseId, id, undefined, signal).catch(() => undefined);
            signal.throwIfAborted();
            if (saved?.id === id) {
              // The server's default leaf can belong to a different tab's branch.
              setSession(active => active?.id === id ? { ...active, mode: saved.mode } : active);
              setSessions(items => items.map(item => item.id === id ? { ...item, mode: saved.mode } : item));
            } else {
              message = copy.modeRefreshFailed;
            }
          }
        }
      } finally {
        if (running.current === controller) running.current = null;
      }
      if (signal.aborted) return;
      setStream(undefined);
      if (!userId) {
        if (controller.signal.aborted) {
          useWorkbenchStore.getState().pushToast({ level: 'info', text: copy.errors.canceled });
          if (original.id) await load(original.id, signal);
          return;
        }
        setError(message ?? errorText(failure));
        return;
      }
      if (!assistantId && (message || failure)) {
        const id = userId;
        setTurnErrors(items => ({ ...items, [id]: message ?? errorText(failure) }));
      }
      if (assistantId) remember(current);

      // Reconcile the full skeleton and saved action receipts when the stream closes.
      let saved: AgentSession;
      try {
        saved = await getAgentSession(caseId, original.id, assistantId ?? userId, signal);
        if (!assistantId) saved = await readInterruptedTurn(saved, userId, signal);
      } catch (cause) {
        signal.throwIfAborted();
        if (failure !== 'source_deleted') {
          setSession(updateStatus(current, userId, failure === 'canceled' ? 'canceled' : 'error'));
          const id = userId;
          setTurnErrors(items => ({ ...items, [id]: message ?? errorText(failure ?? 'network_error') }));
        }
        throw cause;
      }
      signal.throwIfAborted();
      show(saved);
      remember(saved);
      if (saved.nodes.find(node => node.id === userId)?.status === 'running') {
        tabPosition(caseId, original.id, userId);
        setError(copy.incomplete);
      }
    });
  }

  function refreshAfterSourceRemoval() {
    if (!session) return;
    const leaf = session.path.at(-1)?.id;
    setSession(withoutAnswerContent(session));
    return run(async signal => {
      const value = await getAgentSession(caseId, session.id, leaf, signal);
      signal.throwIfAborted();
      const active = sessionAt(value, leaf ?? null);
      show(active);
      remember(active);
    });
  }

  function refreshActive() {
    if (!session || pathRead.current || operation.current) return;
    const controller = new AbortController();
    const leaf = session.path.at(-1)?.id;
    pathRead.current = controller;
    void getAgentSession(caseId, session.id, leaf, controller.signal).then(saved => {
      if (controller.signal.aborted) return;
      setSession(active => active?.id === session.id && active.path.at(-1)?.id === leaf
        ? sessionAt(saved, leaf ?? null) : active);
    }).catch(() => undefined).finally(() => {
      if (pathRead.current === controller) pathRead.current = null;
    });
  }

  function updateWrite(node: SessionNode<'action' | 'proposal'>, action: 'confirm' | 'dismiss' | 'undo') {
    if (!session) return;
    return run(async signal => {
      const leaf = session.path.at(-1)?.id;
      const sync = async () => {
        const saved = await getAgentSession(caseId, session.id, leaf, signal);
        signal.throwIfAborted();
        show(saved);
        return saved.nodes.find(item => item.id === node.id)?.status;
      };
      try {
        let version: number | undefined;
        if (action === 'confirm') {
          ({ version } = await confirmAgentProposal(caseId, node.id, signal));
        } else if (action === 'dismiss') {
          await dismissAgentProposal(caseId, node.id, signal);
        } else {
          const target = writeUndoTarget(node);
          if (!target) return;
          if (target.kind === 'decision') ({ version } = await undoDecision(caseId, target.id, undefined, signal));
          else ({ version } = await undoAgentAction(caseId, target.id, signal));
        }
        if (version !== undefined) {
          syncedVersion.current = Math.max(syncedVersion.current, version);
          await useWorkbenchStore.getState().refreshSnapshot(true, { targetVersion: version });
        }
      } catch (cause) {
        signal.throwIfAborted();
        if (action === 'confirm' && cause instanceof ApiError && cause.code === 'stale_version') {
          setSession(updateStatus(session, node.id, 'stale'));
        }
        // A lost response or a change in another tab can leave this card behind the stored state.
        const status = await sync().catch(() => undefined);
        const completed = action === 'confirm' ? status === 'applied' || status === 'undone'
          : status === (action === 'undo' ? 'undone' : 'dismissed');
        if (!completed) throw cause;
        return;
      }
      await sync();
    }, 'other', false);
  }

  return {
    session, sessions, busy: busyKind !== undefined, historyBusy: busyKind === 'history', error, retryableError, turnErrors, stream,
    reload, selectSession, selectBranch, selectPath, cancelPathRead, changeMode, newSession, rename, remove, send,
    elapsed: (id: string) => tabPosition(caseId, `${session?.id}:elapsed:${id}`),
    stop: () => running.current?.abort(), refreshAfterSourceRemoval, refreshActive, syncedVersion, updateWrite,
    dismissError: () => setError(''),
  };
}
