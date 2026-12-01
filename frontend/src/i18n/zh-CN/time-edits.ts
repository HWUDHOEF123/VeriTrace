export const timeEdits = {
  editRelation: '编辑有效时间区间', editEntity: '编辑首次出现时间', start: '开始时间', end: '结束时间',
  firstSeen: '首次出现时间', ongoing: '持续中', auto: '恢复自动计算', explicit: '确认为明确时间',
  override: '已设置的首次出现时间', confirm: '确认修改', confirmPlan: '确认整组修改', cancel: '取消',
  plan: '一并调整的关系', before: '修改前', after: '修改后', selectEnd: '请指定新的结束时间，或选择持续中。',
  blocked: '当前修改与已有复核或裁决记录有关。请先查看相关记录。', inspect: '查看相关关系', review: '查看复核记录',
  conflict: '主张冲突', timeline_proposal: '结束时间提议',
  busy: '信源正在摄入。请等处理结束后再确认，已填写的时间会保留。',
  stale: '案件已有新版本。请对照当前时间重新确认，已填写的修改会保留。',
  interval: '结束时间必须晚于开始时间，也可以选择持续中。', invalid: '请填写有效的日期和时刻。',
  unavailable: '暂时无法保存，请稍后重试。', gone: '此对象已不可编辑，请刷新案件。',
  saved: '已更新时间', unchanged: '时间没有变化', undo: '撤销本次时间修改', current: '当前时间', refresh: '刷新最新时间',
  dateLabel: (field: string, timezone: string) => field + '（' + timezone + '）',
};
