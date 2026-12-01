import { expect, it } from 'vitest';
import type { AgentNodeSkeleton } from '../../api/agent-types';
import { sessionTree } from '../session';

function tree(...questions: [string, string | null][]) {
  const nodes = new Map<string, AgentNodeSkeleton>();
  for (const [id, parent] of questions) {
    nodes.set(id, { id, kind: 'user', parent_id: parent && `${parent}-answer`, status: 'done' });
    const answer = `${id}-answer`;
    const step = `${id}-step`;
    nodes.set(step, { id: step, kind: 'step', parent_id: id, status: 'done' });
    nodes.set(answer, { id: answer, kind: 'assistant', parent_id: step, status: 'done' });
  }
  return sessionTree(nodes);
}

it('[F6] surfaces only questions and completed answers and gives linear rows one indentation', () => {
  expect(tree(['Q1', null], ['Q2', 'Q1']).map(({ node, parent, level, guides }) => [node.id, parent, level, guides])).toEqual([
    ['Q1', null, 1, []], ['Q1-answer', 'Q1', 2, []], ['Q2', 'Q1-answer', 3, []], ['Q2-answer', 'Q2', 4, []],
  ]);
});

it('[F6] visits child branches before later siblings and carries outer guides past the inner elbows', () => {
  const rows = tree(['Q1', null], ['Q2', 'Q1'], ['Q3', 'Q1'], ['Q4', 'Q2'], ['Q5', 'Q2'], ['Q6', 'Q4']);
  expect(rows.map(({ node, guides }) => [node.id, guides])).toEqual([
    ['Q1', []], ['Q1-answer', []], ['Q2', ['tee']], ['Q2-answer', ['line']],
    ['Q4', ['line', 'tee']], ['Q4-answer', ['line', 'line']], ['Q6', ['line', 'line']], ['Q6-answer', ['line', 'line']],
    ['Q5', ['line', 'elbow']], ['Q5-answer', ['line', 'gap']], ['Q3', ['elbow']], ['Q3-answer', ['gap']],
  ]);
  expect(rows.find(({ node }) => node.id === 'Q5')).toMatchObject({ position: 2, size: 2, parent: 'Q2-answer' });
});

it('[F6] counts a rewritten root question as a fork', () => {
  expect(tree(['Q1', null], ["Q1'", null], ['Q2', 'Q1']).map(({ node, guides }) => [node.id, guides])).toEqual([
    ['Q1', ['tee']], ['Q1-answer', ['line']], ['Q2', ['line']], ['Q2-answer', ['line']],
    ["Q1'", ['elbow']], ["Q1'-answer", ['gap']],
  ]);
});

it('[F6] keeps terminal question statuses and omits unfinished assistants and write records', () => {
  const nodes: AgentNodeSkeleton[] = [
    { id: 'u1', kind: 'user', status: 'error', parent_id: null },
    { id: 'p1', kind: 'proposal', status: 'pending', parent_id: 'u1' },
    { id: 'u2', kind: 'user', status: 'canceled', parent_id: null },
    { id: 'w2', kind: 'action', status: 'applied', parent_id: 'u2' },
    { id: 'a2', kind: 'assistant', status: 'error', parent_id: 'w2' },
  ];
  expect(sessionTree(new Map(nodes.map(node => [node.id, node]))).map(row => row.node)).toEqual([nodes[0], nodes[2]]);
});
