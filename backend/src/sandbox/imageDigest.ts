/**
 * 镜像 digest 判据（P1-25a-3）—— 纯函数：`RepoDigests` / `repo:tag` → top digest。
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §5.2「digest 一律是 buildx manifest list 的 top digest，
 *      全链路只有一个口径」+「存量行同时保留 `image`（旧 tag，仅审计）与 `image_digest`（权威引用）」。
 *
 * ⚠️ 本文件**零 config / 零 DB / 零 Docker**：`backfill-sandbox-image-digest.ts` 与
 *    `runtime-catalog:regression` 都逐条核对同一批判据；取镜像的动作在 `docker.ts#readImageRepoDigests`。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么"从 RepoDigests 里挑一个"需要判据，而不是直接取 [0]
 * ─────────────────────────────────────────────────────────────────────
 * `docker inspect` 的 `RepoDigests` 是**多个仓库**的 digest 列表（同一镜像被 `tag` / `pull` 到不同
 * registry，或一次 pull 留下 `docker.io/...` 与 `registry.local/...` 两条）。取 `[0]` 会让"哪台机器先
 * 拉过它"决定这一列的值 —— 换一台机器回填得到不同结果，还不是幂等的。这里的规则：
 *   ① 仓库名（digest 前的部分）与目标 ref 的仓库**逐字相同**的优先（`doubulea/sandbox-toolkit`）；
 *   ② 都没有同名仓库时，任何一条 `sha256:<64hex>` 形状的都可以用（同镜像内容不论从哪拉都是同一个）；
 *   ③ 形状不合法（`<none>`、无 `@`、算法不是 sha256）一律丢掉。
 */

import { isContainerDigest } from '@doubulea/shared'

/**
 * 解析一条 `docker inspect` 的 `RepoDigests` 条目（`repo@sha256:<64hex>`）→ digest。
 * @param expectedRepo 目标仓库名（`doubulea/sandbox-toolkit`；`undefined` = 不挑仓库）
 * @returns `sha256:<64hex>` 或 `undefined`（形状不合法）
 */
export function pickDigestFromRepoDigests(
  repoDigests: readonly string[],
  expectedRepo?: string,
): string | undefined {
  const parsed = repoDigests
    .map((entry) => parseRepoDigest(entry))
    .filter((item): item is { repo: string; digest: string } => item !== undefined)
  if (parsed.length === 0) return undefined
  if (expectedRepo !== undefined) {
    const sameRepo = parsed.find((item) => item.repo === expectedRepo)
    if (sameRepo !== undefined) return sameRepo.digest
  }
  return parsed[0]?.digest
}

/** `repo@sha256:<hex>` → `{repo, digest}`；形状不合法 ⇒ `undefined` */
export function parseRepoDigest(entry: string): { repo: string; digest: string } | undefined {
  const trimmed = entry.trim()
  const at = trimmed.lastIndexOf('@')
  if (at <= 0) return undefined
  const repo = trimmed.slice(0, at)
  // ⚠️ **不做大小写归一**：`sha256:<64 位小写 hex>` 是唯一口径，大写 hex 视为不合法（别猜）
  const digest = trimmed.slice(at + 1)
  if (!isContainerDigest(digest)) return undefined
  return { repo, digest }
}

/**
 * 从一条镜像 ref（`repo:tag` / `repo@sha256:…` / 裸 `repo`）里取出**仓库名**（去掉 tag 与 digest）。
 *
 * 规则与 `imageExpectation.ts#imageTagOf` 互补：那个取 tag，这个取仓库。
 * ⚠️ 端口（`registry.local:5000/repo`）不是 tag：只有**最后一段路径之后**的 `:` 才是 tag 分隔符。
 */
export function imageRepoOf(ref: string): string {
  const trimmed = ref.trim()
  const at = trimmed.lastIndexOf('@')
  const withoutDigest = at > 0 ? trimmed.slice(0, at) : trimmed
  const lastSlash = withoutDigest.lastIndexOf('/')
  const lastColon = withoutDigest.lastIndexOf(':')
  return lastColon > lastSlash ? withoutDigest.slice(0, lastColon) : withoutDigest
}

/**
 * digest 的**短形式**（`sha256:abcd1234…` 前 12 位 hex）—— 只用于日志 / 错误文案。
 * ⚠️ 任何**判据**（比较、键、label）都必须用完整 digest，不能用它。
 */
export function shortDigest(digest: string | null | undefined): string {
  if (digest === null || digest === undefined || digest === '') return '（无 digest）'
  const hex = digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest
  return `sha256:${hex.slice(0, 12)}`
}

/** 形状校验的别名（与 `CONTAINER_DIGEST_PATTERN` 同源，便于回归里逐条对拍） */
export function isSandboxImageDigest(value: unknown): value is string {
  return isContainerDigest(value)
}
