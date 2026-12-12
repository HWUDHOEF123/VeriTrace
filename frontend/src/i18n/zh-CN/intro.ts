import { workspaceBrand } from './workspace';

const watch = '观看产品演示';
const duration = '02:11';
const caseTitle = 'LK-99 室温超导复现风波';

export const introText = {
  positioning: '时序知识图谱调查工作台',
  headline: '理清事件脉络，追溯每条证据',
  description: '将新闻、文档和截图整理成知识图谱，回放事件演变，核对原文，发现不同来源之间的矛盾。',
  watch,
  duration,
  caseTitle,
  directoryAction: `${watch} · ${duration}`,
  playerTitle: `${workspaceBrand} 产品演示`,
  playerDetail: `${caseTitle} · ${duration}`,
  close: '关闭',
  failed: '视频暂时无法播放，请稍后重试。',
  retry: '重试',
} as const;
