/**
 * 工作区「编辑」的**纯替换逻辑**（P1-9 · P2；判据本体自 P1-25d-1 起在 `shared/src/workspace.ts`）
 *
 * 依据：`docs/子方案/Code模式工作区.md` §五 2（pi workspace 扩展的 `edit`）；`06` §五·补 P1-9 · R8
 *      （**入参形状对齐 pin `0.87.1` 的内置 `edit`：`{ path, edits: [{ oldText, newText }] }`）。
 *
 * ★ 为什么搬到 `shared`：P1-25d-1 起 host 也要执行同一套 `edits[]` 语义（host 不 import backend）。
 *   判据只留一份，backend 这里只做转出口 —— 既有 import 路径（`./edit.js`）与自证脚本都不变。
 */

export {
  applyWorkspaceEdit,
  applyWorkspaceEdits,
  type ApplyWorkspaceEditResult,
  type WorkspaceEdit,
} from '@doubulea/shared'
