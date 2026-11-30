/**
 * 输入目录 → `inputsHash`（P1-25a-2）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §5.2「变更判据 = 构建上下文目录内容 hash」
 *      + `shared/src/artifactCatalog.ts#computeInputsHashRoot`（拼接口径的另一半在 shared 里定型）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * ★ 为什么仓库里有两份 SHA-256 实现（这里一份、`shared` 一份）
 * ─────────────────────────────────────────────────────────────────────
 * `shared` 那份是**纯 JS**（它同时进浏览器图 ⇒ 不能 `node:crypto`）且只做"小文本/小字节树"。
 * 这里要对**几个 MB 到几十 MB 的锁文件 + 源码树**取哈希，纯 JS 会慢得离谱 ⇒ 用 `node:crypto`。
 * **两者的串格式必须逐字节一致**，否则"同一棵树在脚本里算出来"与"在控制面里算出来"不同 ⇒
 * 增量判据在两边各判各的。`release/test/release-check.mjs` 用一棵小树把两份实现对拍（A3）。
 */
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'



/** 仓库根（`release/lib/*.mjs` → 上两级）；允许 `RELEASE_REPO_ROOT` 覆盖（离线构建 / 沙箱里跑） */
export const REPO_ROOT = resolve(process.env.RELEASE_REPO_ROOT ?? new URL('../..', import.meta.url).pathname)

/** 文件是否存在 */
function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * 递归枚举一个输入路径下的文件（`path` 是文件 ⇒ 只有它自己；目录 ⇒ 全树；不存在 ⇒ **空**）。
 *
 * 为什么"不存在 ⇒ 空"而不是报错：阶段 a 的登记表里已经写上了 `sandbox-host/src` / `infra/sandbox/agent`
 * 这些**阶段 b 才存在**的路径。把它们当硬错会让 a-2 的 `release:build` 在阶段 a 完全不可用；
 * 当空又会让"补上这个目录"这件事**静默**地不改变 hash ⇒ 所以第三步（`emptyInputs`）会**大声报告**
 * "这个输入路径还不存在"，并在 `release.json.build.missingInputs` 里留档，供 rollout 与人工复核。
 */
export function collectInputFiles(paths, repoRoot = REPO_ROOT) {
  const files = []
  const missing = []
  for (const path of paths) {
    const absolute = resolve(repoRoot, path)
    if (isFile(absolute)) {
      files.push({ path: path.split(sep).join('/'), absolute })
      continue
    }
    let entries
    try {
      entries = readdirSync(absolute, { withFileTypes: true })
    } catch {
      missing.push(path)
      continue
    }
    walk(absolute, path, files, repoRoot)
    void entries
  }
  return { files, missing }
}

function walk(directory, logical, out, repoRoot) {
  const entries = readdirSync(directory, { withFileTypes: true })
  const sorted = [...entries].sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  for (const entry of sorted) {
    const absolute = join(directory, entry.name)
    const next = `${logical}/${entry.name}`
    if (entry.isDirectory()) {
      walk(absolute, next, out, repoRoot)
      continue
    }
    if (!entry.isFile()) continue
    out.push({ path: relative(repoRoot, absolute).split(sep).join('/'), absolute })
  }
}

/** 读一组文件的字节（按 `path` 字节序排序，供根 hash 使用） */
export function readEntries(files) {
  return files.map((file) => ({ path: file.path, content: readFileSync(file.absolute) }))
}

/**
 * 一个制品的 `inputsHash`（`sha256:…`）。
 *
 * 串格式 = `shared#computeInputsHashRoot`（`path\0len\0content\0`，按 path 字节序）；
 * 哈希函数 = `node:crypto`（见文件头）。**`computeRoot` 由调用方从 shared 注入**（`loadContracts()`
 * 的 `computeInputsHashRoot`），这样"串格式"与"哈希实现"两边都只有一份：
 * 本文件用 `node:crypto` 做 SHA-256，但拼接与排序规则不在这里重写。
 */
export function inputsHashOf(paths, computeRoot, repoRoot = REPO_ROOT) {
  const { files, missing } = collectInputFiles(paths, repoRoot)
  const root = computeRoot(readEntries(files), (bytes) => createHash('sha256').update(bytes).digest('hex'))
  return { hash: root, files: files.length, missing }
}

/**
 * 整个仓的一次**构建输入快照**（所有制品 + 每个 runtime 变体各算一次）。
 *
 * `runtime:<variant>` 这类键**不进** `release.json.inputsHash`（设计稿的七个键是固定的），
 * 但它们参与"变体镜像要不要重建"的判据 ⇒ 一并算在这里，由 `assembleManifest` 消费。
 */
export function computeInputsSnapshot(inputs, computeRoot, options = {}) {
  const repoRoot = options.repoRoot ?? REPO_ROOT
  const result = {}
  for (const [key, paths] of Object.entries(inputs)) {
    result[key] = inputsHashOf(paths, computeRoot, repoRoot)
  }
  return result
}

/**
 * 用 `node:crypto` 对一个字符串取 `sha256:<hex>`（manifest 签名 / body 摘要在 `signing.mjs` 里用）
 */
export function sha256OfString(text) {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`
}
