import type { DecisionRecord } from '../../api/types';
import { isSuccessionDecision } from '../../inspector/reviewSuccession';
import { zhCN } from './index';
import { inspector } from './inspector';

export const reviewCopy = {
  ...zhCN.review,
  stanceLabel: (relation: string) => `对「${relation}」的表态`,
  accept: '采纳',
  refute: '证伪',
  stanceHint: '请在上方卡片为每条关系选择「采纳」或「证伪」',
  coexistOutcome: '将设为：全部核实（共存）',
  refuteAllOutcome: '将设为：全部证伪',
  mixedOutcome: (verified: number, refuted: number) => `将设为：${verified} 条核实 · ${refuted} 条证伪`,
  confirmAdjudication: '确认裁决',
  dismissConflict: '仅关闭，不裁决',
  viewEvidence: (count: number) => `查看证据 (${count})`,
  jumpToStart: '跳至起始时间',
  more: '更多',
  reject: '驳回提议',
  reason: '复核原因',
  suggestedWinner: '建议保留',
  suggestionBasis: '系统比较证据强度，强度相同时比较最高信源等级。建议不等于裁决。',
  suggestedEvidence: (confidence: string, tier: string) => [confidence, tier].filter(Boolean).join(' · '),
  target: '目标关系',
  triggerRelation: '触发关系',
  triggerEvidence: '触发证据',
  overrideEnd: '指定结束时间',
  approveOutcome: '仅更新该关系的结束时间，保留核实状态和核实来源。可单步撤销。',
  counterpart: '选择冲突关系',
  undo: '撤销',
  undoReview: '撤销本次裁决',
  undoEligible: '可撤销',
  undoIneligible: '不可撤销',
  undoReasons: {
    already_undone: '已撤销',
    irreversible: '此操作不可逆',
    target_changed: '相关对象后来有修改',
    target_missing: '相关对象已不存在',
    legacy_incompatible: '旧记录与当前规则不兼容',
  },
  missingRelation: '关系已不可用',
  relationTimeChanged: '关联关系的有效时间已修改',
  drift: '复核项或参与关系已更新。请核对当前内容后再提交，已填写的说明会保留。',
  refresh: '确认最新复核版本',
  succession: {
    acceptAndEnd: '采纳并截止',
    scopeNote: '结束时间作用于整条主张',
    prefillHint: (stmt: string) => `默认取「${stmt}」的开始时间`,
    confirm: '确认并截止旧关系',
    outcome: (count: number, summary: string) =>
      `将设为：${count} 条均已证实（人工）；${summary}。可撤销。`,
    outcomeItem: (stmt: string, date: string) => `「${stmt}」结束于 ${date}`,
    endBeforeStart: (start: string) => `结束时间须晚于该关系的开始时间（${start}）`,
    endInvalid: '请填写有效的结束时间',
    stillOverlaps: (stmt: string) => `结束时间晚于「${stmt}」的开始时间，两者仍会重叠`,
    replacesEnd: (oldEnd: string, newEnd: string) => `该关系已有结束时间 ${oldEnd}，将改为 ${newEnd}`,
    historyLabel: '按时间接替裁决',
  },
  sameFields: '其余字段一致',
  noValue: '—',
  source: '信源等级与时间',
  interval: '有效区间',
  start: '目标起点',
  currentEnd: '当前结束',
  triggerStart: '触发关系起点',
  triggerTime: '触发证据时间',
  proposedEndAt: (date: string) => `提议结束时间 · ${date}`,
  evidenceAdded: (count: number) => `新增 ${count} 条证据，已保留当前选择。`,
  manualVerified: '已证实（人工）',
  manualRefuted: '已证伪（人工）',
  consequences: (statement: string, outcome: string) => `${statement} → ${outcome}`,
  manualAndUndo: '自动规则不再覆盖这些核实状态。相关对象未变更时，可从复核历史撤销。',
  successionSeparator: '；',
  queue: {
    pendingCount: (n: number) => `待复核 ${n} 条`,
    noPending: '无待复核',
    label: '待复核队列',
    section: '复核',
    expand: '展开队列',
    open: '队列',
    collapse: '收起',
    openConflicts: (n: number) => `冲突 ${n}`,
    history: '复核历史',
    previous: '上一条',
    next: '下一条',
    position: (i: number, n: number) => `第 ${i} / ${n} 条`,
    processed: (count: number) => `本次已处理 ${count} 条`,
    filter: '筛选待复核',
    filters: { all: '全部', conflict: '冲突', timeline_proposal: '结束时间', stale: '过期' },
    noMatches: '没有符合筛选条件的复核',
    suggested: '建议',
    versus: ' vs ',
    tier: (tier: number) => `T${tier}`,
  },
};

export function decisionActionLabel(record: DecisionRecord): string {
  const inverse = record.action.startsWith('undo:');
  const action = inverse ? record.action.slice('undo:'.length) : record.action;
  if (inverse && action === 'dismiss') return '撤销关闭复核';
  if (inverse && action === 'patch_relation') return '撤销修改关系';
  const actionLabel = Object.hasOwn(inspector.actionLabels, action) ? inspector.actionLabels[action] : undefined;
  const label = isSuccessionDecision({ action, after: inverse ? record.before : record.after })
    ? reviewCopy.succession.historyLabel : actionLabel;
  if (inverse) return label ? `${reviewCopy.undo}${label}` : inspector.actionLabels.undo;
  return label ?? inspector.otherDecision;
}
