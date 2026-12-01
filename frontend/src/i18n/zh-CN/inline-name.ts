export const inlineName = {
  editEntity: '重命名显示',
  entityName: '显示名称',
  originalName: (name: string) => `原名：${name}`,
  restore: '恢复',
  required: '名称不能为空。',
  maxLength: (limit: number) => `名称最多 ${limit} 个字符。`,
  saveError: '保存失败，请重试。',
  restoreError: '恢复失败，请重试。',
  entityRenamed: '已更新显示名称',
} as const;
