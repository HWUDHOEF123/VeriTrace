import type { DraftStatus, Source, SourceStage, Tier, TierOrigin } from '../../api/types';
import { zhCN } from './index';
import { intake } from './source-import';

export const objectBrowser = {
  title: '对象浏览器',
  collapsed: '已收起的对象浏览器',
  expand: '展开对象浏览器',
  collapse: '收起对象浏览器',
  resize: '调整对象浏览器宽度',
  widthInPixels: (width: number) => `${width} 像素`,
  sources: '信源',
  entities: '实体',
  relations: '关系',
  search: '搜索信源、实体或关系',
  searchResults: '搜索结果',
  matchCount: (count: number) => `匹配 ${count} 项`,
  matchesInAllScope: (count: number) => `${count} 个匹配在全部范围 · 切换`,
  sourceCategories: '信源类别',
  entityCategories: '实体类别',
  entityScope: '实体范围',
  relationCategories: '关系分类',
  relationScope: '关系范围',
  relationGrouping: '关系分组方式',
  relationGroupModes: {
    type: '类型',
    modality: '口径',
    verification: '核实',
    review: '冲突复核',
  },
  allScope: '全部范围',
  visible: '当前可见',
  relationTypes: {
    AFFILIATED_WITH: '归属与任职',
    SOCIAL_TIE: '人际关系',
    LOCATED_AT: '位于',
    PARTICIPATED_IN: '参与',
    OCCURRED_AT: '发生地点',
    OWNS: '持有',
    TRANSFERRED: '转移',
    COMMUNICATED_WITH: '沟通',
    CAUSED: '因果',
    INVESTIGATES: '调查',
    RELATED_TO: '一般关联',
  },
  otherRelationTypes: '其他类型',
  otherRelationPredicate: (predicate: string) => `其他类型（${predicate}）`,
  hidden: '画布隐藏',
  mergeInternal: '组内',
  relationTriplet: (from: string, relation: string, to: string) => `${from} ${relation} ${to}`,
  relationStart: (start: string) => `生效起点 ${start}`,
  noResults: '没有匹配的结果',
  noSources: '暂无信源',
  noEntities: '暂无实体',
  noRelations: '暂无关系',
  noVisibleRelations: '当前时间和筛选条件下没有可见关系',
  imports: {
    documentType: '请选择一份 TXT、Markdown、PDF 或 Word（.docx）文档',
    documentSize: '文档超过 20 MB 上限',
    batch: '导入批次',
    paths: '相对路径',
    open: '查看导入',
    openBatch: (name: string) => `查看导入 · ${name}`,
    original: '查看已有信源',
    statuses: {
      awaiting_upload: '待上传', transcribing: '识别中', awaiting_review: '待复核',
      queued: '排队中', processing: '摄入中', committed: '已完成', duplicate: '内容重复',
      failed: '失败', partial: '部分完成',
    },
  },
  drafts: '图片草稿',
  draftStatus: {
    transcribing: '识别中',
    awaiting_review: '待复核',
    failed: '失败',
    expired: '已过期',
  } satisfies Record<DraftStatus, string>,
  sourceStages: {
    queued: '排队等待中',
    assessing_metadata: '评估信源与参考时间',
    extracting_graph: 'LLM 抽取中',
    embedding: '向量化与定位中',
    matching_conflicts: '比对关系与冲突中',
    publishing: '写入图谱中',
  } satisfies Record<SourceStage, string>,
  ingestionStatus: {
    source: (title: string, stage: string) => `导入「${title}」· ${stage}`,
    multiple: (count: number, stage: string) => `正在处理 ${count} 项 · ${stage}`,
    drafts: '正在识别图片草稿…',
  },
  draftTitle: (id: string) => `图片草稿 #${id}`,
  chunkProgress: (current: number, total: number) => `${current}/${total} 块`,
  sourceTier: {
    label: '信源等级',
    optional: '手动设置信源等级（可选）',
    origin: '判定方式',
    reason: '判定依据',
    origins: {
      pending: '待判定',
      manual: '人工设定',
      automatic: '自动判定',
      fallback: '默认保守分级',
    } satisfies Record<TierOrigin, string>,
    options: { 1: 'T1 权威', 2: 'T2 具名', 3: 'T3 待考' } satisfies Record<Tier, string>,
  },
  deleteSource: {
    title: (name: string) => `删除信源「${name}」？`,
    explanation: '将永久删除该信源及其证据。只由该信源支撑的关系和失去关联的实体可能一并删除。此操作无法撤销。',
    confirm: '确认永久删除',
    success: '信源已永久删除',
    checking: '正在核对删除影响…',
    previewFailed: '无法核对删除影响。',
    previewVersionMismatch: '删除预演未能核对当前案件版本，请重新核对。',
    staleConfirmation: '案件版本已更新，请核对最新影响后再次确认。',
    previewRetry: '重新核对',
    effects: '预计影响',
    deletedRelations: (n: number) => `删除关系 ${n} 条`,
    retainedRelations: (n: number) => `保留关系 ${n} 条`,
    deletedEntities: (n: number) => `删除实体 ${n} 个`,
    retainAsUnsourced: '保留为无来源人工记录',
    affectedMerges: (n: number) => `影响合并记录 ${n} 项`,
    affectedReviews: (n: number) => `影响复核事项 ${n} 项`,
    busy: '案件中有任务正在处理，请等待任务结束后重试。',
    unsafe: '当前无法安全删除此信源，已保留信源和关联数据。',
  },
  resumeSource: '继续摄入',
  sourceAttention: {
    failed: '处理失败，可续跑',
    partial: '部分完成，可续跑',
  },
  inspector: {
    panel: '检查器面板',
    resize: '调整检查器宽度',
    tabs: '检查器标签页',
    analysis: '分析',
    analysisViews: '分析工具',
    review: '复核',
    paths: '路径',
    noPath: '选择两个实体后即可查找路径。',
    previewQA: '只读模式下不可发起在线问答。',
    noSnapshot: '暂无已加载的案件快照',
    emptyDetail: '从对象浏览器或画布选择信源、实体或关系。',
    emptyEntityEvidence: '该实体暂无可展示的证据摘录',
  },
  relationDetail: {
    effectiveInterval: '有效时间区间',
    ongoing: '持续中',
    inferred: '推算',
    jumpToStart: '跳到开始时间',
  },
  sourceDetail: {
    notes: '说明',
    kind: '种类',
    type: '来源类型',
    materialNature: '材料性质',
    syntheticMaterial: '为示例情节制作的模拟材料',
    referenceTime: '参考时间',
    speaker: '发言人',
    status: '摄入状态',
    link: '原始链接',
    evidence: '查看信源证据',
    relatedRelations: '支撑的关系',
    emptyEvidence: '该信源暂无可展示的证据摘录',
    incompleteEvidence: '部分关系的证据尚未加载。',
    relatedEntities: '涉及实体',
    entityCount: (count: number) => `${count} 个`,
    intakeWarnings: '摄入警告',
    intakeError: '摄入错误',
    canceled: '已取消信源排队',
  },
  sourceEdit: {
    action: '编辑信源',
    title: '显示标题',
    hint: '灰色字段为信源的导入属性和摄入状态。',
    titleLimit: '请输入 1–255 个字符的显示标题。',
    stale: '案件已有新版本。请核对当前标题后再保存，草稿已保留。',
    currentTitle: (title: string) => `当前显示标题「${title}」`,
    acceptVersion: '按当前版本继续编辑',
    refresh: '刷新最新版本',
    missing: '此信源已不可编辑，草稿已保留。',
    failed: '显示标题未能保存，草稿已保留。',
    saved: '已修改信源标题',
    synthetic: { yes: '是', no: '否' },
    error: '摄入错误',
    empty: '—',
  },
} as const;

export function formatActiveSourceStage(source: Source, withChunkUnit = false): string | null {
  const { status, stage, current_chunk, chunk_count } = source;
  if (status === 'committed' || status === 'failed' || status === 'partial') return null;

  const label = stage ? objectBrowser.sourceStages[stage] ?? zhCN.sourceStatuses[status] : zhCN.sourceStatuses[status];
  if (!stage || stage === 'queued' || stage === 'assessing_metadata' || chunk_count <= 0) return label;

  const chunk = Math.min(current_chunk + 1, chunk_count);
  return withChunkUnit ? `${label} (${objectBrowser.chunkProgress(chunk, chunk_count)})` : `${label} ${chunk}/${chunk_count}`;
}

export function formatActiveDraftStage(status?: DraftStatus): string | null {
  return status === 'transcribing' ? objectBrowser.draftStatus[status] : null;
}

export function formatSourceAttention({ status, stage, error }: Pick<Source, 'status' | 'stage' | 'error'>) {
  if (status !== 'failed' && status !== 'partial') return null;
  const reason = error && Object.hasOwn(intake.errors, error) ? intake.errors[error] : null;
  const description = [objectBrowser.sourceAttention[status], stage && objectBrowser.sourceStages[stage], reason]
    .filter(Boolean).join(' · ');
  return { status, description };
}
