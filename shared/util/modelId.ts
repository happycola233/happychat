/** 仅用于匹配本地预设。供应商路径和大小写不参与匹配，保存和请求时仍使用原始 ID。 */
export function modelIdLeaf(modelId: string): string {
  return modelId
    .slice(modelId.lastIndexOf('/') + 1)
    .trim()
    .toLowerCase()
}

export function matchesModel(modelId: string, baseId: string): boolean {
  return modelId === baseId || modelId.startsWith(`${baseId}-`)
}
