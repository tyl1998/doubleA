/**
 * 列表「操作」列动态宽度度量工具
 *
 * 背景：AntD `Table` 开启 `scroll.x` / `fixed: 'right'` 后采用 `table-layout: fixed`，
 * 若操作列写死最坏情况宽度（如 280~350px），在行内实际只有 1~2 个按钮时会留下大片空白、
 * 视觉松散失衡。本函数按当前渲染行的**实际可见按钮文案**动态计算紧凑列宽，配合列内居中对齐，
 * 让操作列随实际按钮多少自动伸缩且不折行。
 */

export interface ActionWidthOptions {
  /**
   * 按钮形态：
   * - `'capsule'`（默认）：行内文字链胶囊（`type="link"` / `<a>`，水平内边距 7px*2 + 1px 描边）
   * - `'button'`：常规小号描边按钮（`Button size="small"`，带更宽内边距或图标）
   */
  kind?: 'capsule' | 'button'
  /** 额外像素补偿（例如按钮内含 loading / 图标时） */
  extraPx?: number
}

/** 估算 12.5px~13px 字号下的单段文案像素宽度（区分中日韩全角与半角字符） */
function visualTextWidth(text: string): number {
  let width = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    width += cp > 0x02ff ? 13 : 7.6
  }
  return width
}

/**
 * 根据表头标题与当前页数据行实际展示的按钮文案列表，计算「操作」列像素宽度。
 */
export function measureActionColumnWidth<T>(
  headerTitle: string,
  rows: readonly T[],
  labelsOfRow: (row: T) => readonly string[],
  options?: ActionWidthOptions,
): number {
  const kind = options?.kind ?? 'capsule'
  const itemChrome = kind === 'button' ? 28 : 16
  const gap = kind === 'button' ? 6 : 5
  const cellPadding = 44
  const extra = options?.extraPx ?? 0

  let maxWidth = Math.max(84, visualTextWidth(headerTitle) + cellPadding)

  for (const row of rows) {
    const labels = labelsOfRow(row).filter((item) => item.length > 0)
    if (labels.length === 0) continue
    const itemsWidth = labels.reduce((sum, label) => sum + visualTextWidth(label) + itemChrome, 0)
    const gapsWidth = (labels.length - 1) * gap
    const rowWidth = itemsWidth + gapsWidth + cellPadding + extra
    if (rowWidth > maxWidth) maxWidth = rowWidth
  }

  return Math.ceil(maxWidth)
}
