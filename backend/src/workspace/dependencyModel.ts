/**
 * 工作区**依赖目录**判据（P1-17b）—— 纯函数：哪些路径属于"运行期拉下来的依赖/构建产物"。
 *
 * 依据：`docs/子方案/Code模式工作区.md` §五之二 3（依赖目录按 `.gitignore` 风格排除：
 *      ① 不进产物、② 不进冷备、③ 配额区分源码字节 vs 依赖字节）+ §十三 已决 10。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么单独一个文件（同 `quotaModel.ts` / `artifactChanges.ts` 的切分纪律）
 * ─────────────────────────────────────────────────────────────────────
 * 本文件**零 `config` / 零 DB / 零 FS**：判据能在自证脚本里逐条核对。三个消费方共用**同一份名单**：
 *   · `workspace/store.ts#scanWorkspaceFiles`（**不进索引** ⇒ 不进文件树 / 配额 / 冷备）；
 *   · `sandbox/artifactChanges.ts`（**不进产物**）；
 *   · `workspace/service.ts`（**写闸门**：中介写拒绝落进依赖目录）。
 *
 * ★ **一个名单、三处生效**：名单写在别处就会分叉，而分叉的症状是"产物里没有 node_modules，
 *   但冷备/配额里却有"——没有一层会报错。
 *
 * ⚠️ **为什么依赖目录要整体排除（而不是"算小一点"）**：`node_modules` 动辄几百 MB、上万个小文件，
 *    它会**顶爆** `WORKSPACE_MAX_FILES`(2000) 与 `WORKSPACE_MAX_TOTAL_MB`(512) 两条源码配额，
 *    且**不该进 S3 冷备**（可再生、巨大 ⇒ 换机重建白备几百 MB）。
 *    排除后：源码字节走源码配额、依赖字节单独计量（`scanWorkspaceTree.dependencyBytes`）。
 */

/**
 * 名单与判据本体自 P1-25d-1 起在 `shared/src/workspace.ts`（host 的枚举 / 配额与 backend 共用一份）。
 * 这里只做转出口 —— 既有 import 路径（`./dependencyModel.js`）与自证脚本都不变。
 */
export {
  isWorkspaceDependencyDirName,
  isWorkspaceDependencyPath,
  WORKSPACE_DEPENDENCY_DIRS,
} from '@doubulea/shared'
