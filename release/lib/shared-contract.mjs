/**
 * 与 `@doubulea/shared` 的**纯判据**桥（P1-25a-2）
 *
 * 依据：`shared/src/artifactCatalog.ts`（manifest 形状 / `inputsHash` 根 hash / 增量判据 /
 *      平台覆盖）、`shared/src/sandboxSpec.ts`（digest 判据 / 契约版本表）、`shared/src/skill.ts`
 *      （纯 JS SHA-256）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么不在这里重写一遍 manifest 的形状
 * ─────────────────────────────────────────────────────────────────────
 * `artifactCatalog.ts` 文件头写着：manifest 有五类读者（控制面 / host / builder / rollout /
 * `release:check`），"形状只有一个来源"。`release:build` 产出 manifest、`release:check` 校验
 * manifest ⇒ 两者必须与控制面**读同一份 zod**，否则"check 通过、运行期读不懂"这种最难查的分叉
 * 迟早出现。所以本文件只做一件事：**把 shared 的那份实现接进来**。
 *
 * ─────────────────────────────────────────────────────────────────────
 * ★ 两条加载路径（都失败就是硬错）
 * ─────────────────────────────────────────────────────────────────────
 *   ① `shared/dist/index.js`（`pnpm build:shared` 的产物）：
 *      · `release:build` **只认这一条** —— 先有一份已构建的 shared，才能保证写出来的 manifest
 *        就是控制面读得懂的那份；
 *      · `release:check` 优先这一条（发布机上 `dist` 随发布包一起分发）。
 *   ② `shared/src/index.ts`（经仓库已有的 `tsx`）：`release:check` 的兜底 —— 在只有源码、
 *      没跑过 `pnpm build:shared` 的树上，验签仍然要能跑。
 * 两条都失败 ⇒ 抛 `SHARED_CONTRACTS_UNAVAILABLE`。**不在本地重写"差不多的" schema** ——
 * 那正是"形状的第二个来源"，也正是本仓反复记过的静默故障来源。
 *
 * ⚠️ 导出的是**同步** API 且进程级缓存（CLI 构造期就要拿到契约）。源码路径靠 `spawnSync` + `tsx`
 *    取一次；纯**数据**导出（`SANDBOX_CONTRACTS` / 版本号 / 常量）直接从返回值里用，
 *    纯**函数**导出（`computeInputsHashRoot` 等）在源码路径下由「CLI 自己实现、回归对拍」覆盖，
 *    运行时判据一律走 `dist`。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

import { REPO_ROOT } from './inputs.mjs'

const require = createRequire(import.meta.url)

/** 已构建的 shared 入口（`pnpm --filter @doubulea/shared build` 的产物） */
export const SHARED_DIST_ENTRY = resolve(REPO_ROOT, 'shared/dist/index.js')
export const SHARED_SRC_ENTRY = resolve(REPO_ROOT, 'shared/src/index.ts')

/**
 * 需要从 shared 取的名字（少一个 ⇒ 明确报"旧构建"，而不是在某条判据上读到 `undefined`
 * 然后静默放行 —— 后者会让"契约范围"之类的检查变成空转）。
 */
export const SHARED_EXPORTS = Object.freeze([
  'releaseManifestSchema',
  'releasePlatformSchema',
  'releaseInputsHashSchema',
  'RELEASE_INPUTS_HASH_KEYS',
  'RELEASE_PLATFORM_ROLES',
  'SANDBOX_CONTRACTS',
  'SANDBOX_SPEC_CONTRACT_VERSION',
  'BUILD_API_CONTRACT_VERSION',
  'HOST_API_CONTRACT_VERSION',
  'CONTAINER_DIGEST_PATTERN',
  'isContainerDigest',
  'parseReleaseManifest',
  'changedProducts',
  'computeInputsHashRoot',
  'sandboxHostMatchesPlatform',
  'sandboxRuntimeBucketId',
  'RELEASE_BUILDER_PROFILE',
  'sha256HexBytes',
  'SANDBOX_RUNTIME_LANGUAGES',
])

let cache

/**
 * 加载契约（同步、进程级缓存）。
 *
 * @param {{requireDist?: boolean}} [options] `true` = 只认 dist（`release:build` 用）
 * @returns {Record<string, unknown> & {_source: string}}
 */
export function loadContracts(options = {}) {
  if (cache !== undefined) return cache
  if (existsSync(SHARED_DIST_ENTRY)) {
    const mod = safeRequire(SHARED_DIST_ENTRY)
    if (mod !== undefined) {
      cache = facade(mod, 'shared/dist')
      return cache
    }
    if (options.requireDist === true) {
      throw new Error(`require("${SHARED_DIST_ENTRY}") 失败 —— 先 pnpm build:shared`)
    }
  } else if (options.requireDist === true) {
    throw new Error(`找不到 ${SHARED_DIST_ENTRY} —— 先 pnpm build:shared（release:build 不自己构建依赖）`)
  }
  cache = facade(loadSourceExports(), 'shared/src')
  return cache
}

function safeRequire(path) {
  try {
    return require(path)
  } catch {
    return undefined
  }
}

/**
 * 源码路径：用 `tsx` 在一个一次性子进程里把需要的导出**序列化**回来。
 *
 * 只能取到数据（常量 / schema 无法跨进程传），所以源码路径下只有常量类判据可用；
 * 需要函数的判据由 `release:check` 明确降级为"静态校验"并在报告里写明 `contractSource`。
 */
function loadSourceExports() {
  if (!existsSync(SHARED_SRC_ENTRY)) {
    const error = new Error(`既没有 ${SHARED_DIST_ENTRY} 也没有 ${SHARED_SRC_ENTRY}`)
    error.code = 'SHARED_CONTRACTS_UNAVAILABLE'
    throw error
  }
  const script = `
import * as mod from ${JSON.stringify(SHARED_SRC_ENTRY)}
const names = ${JSON.stringify(SHARED_EXPORTS)}
const out = {}
for (const name of names) {
  const value = mod[name]
  if (value === undefined) continue
  if (typeof value === 'function' || (value !== null && typeof value === 'object' && typeof value.safeParse === 'function')) {
    out[name] = { __kind: 'runtime' }
    continue
  }
  out[name] = { __kind: 'data', value }
}
process.stdout.write(JSON.stringify(out))
`
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: process.env,
    maxBuffer: 8 * 1024 * 1024,
  })
  if (result.status !== 0) {
    const error = new Error(
      [
        '加载 shared/src 失败（tsx 不可用 / 缺依赖）。',
        '  修法：pnpm install；或在一台跑过 `pnpm build:shared` 的机器上产出 release-dist 再分发。',
        `  细节：${(result.stderr ?? '').trim() || `exit ${String(result.status)}`}`,
      ].join('\n'),
    )
    error.code = 'SHARED_CONTRACTS_UNAVAILABLE'
    throw error
  }
  const decoded = JSON.parse(result.stdout)
  const missing = SHARED_EXPORTS.filter((name) => decoded[name] === undefined)
  if (missing.length > 0) {
    const error = new Error(`shared/src 缺导出：${missing.join(', ')}`)
    error.code = 'SHARED_CONTRACTS_UNAVAILABLE'
    throw error
  }
  const out = {}
  for (const [name, entry] of Object.entries(decoded)) out[name] = entry.__kind === 'data' ? entry.value : undefined
  return out
}

/** 导出表 + `_source`（`release:check` 把来源写进报告：`shared/dist` / `shared/src`） */
function facade(mod, source) {
  const missing = SHARED_EXPORTS.filter((name) => mod[name] === undefined)
  if (missing.length > 0) {
    const error = new Error(`shared 产物缺导出：${missing.join(', ')}（旧构建？先 pnpm build:shared）`)
    error.code = 'SHARED_CONTRACTS_UNAVAILABLE'
    throw error
  }
  const out = { _source: source }
  for (const name of SHARED_EXPORTS) out[name] = mod[name]
  return out
}

/** 源码路径下"没有运行期函数"的判据必须显式降级（`release:check` 据此把结论标成 static） */
export function contractRuntimeAvailable(contracts) {
  return typeof contracts.parseReleaseManifest === 'function' && typeof contracts.computeInputsHashRoot === 'function'
}

/**
 * manifest 的**规范化字节**（验签对象）。
 *
 * 规则：键按字典序递归排序、数组保序、`JSON.stringify(value, null, 2) + '\n'`（UTF-8）。
 * 为什么不让签名覆盖"文件原样字节"：`release.json` 会被人打开看一眼再保存（编辑器改缩进 / 换行），
 * 那时**内容没变、字节变了**，签名就会假失败 —— 最后大家的反应一定是"把验签关掉"。
 * 规范化后"语义相同 ⇒ 签名字节相同"（同 cosign / in-toto 的 canonical JSON 口径）。
 */
export function canonicalManifestJson(manifest) {
  return `${JSON.stringify(sortKeys(manifest), null, 2)}\n`
}

/** 递归键排序（数组保持顺序 —— 它们有语义） */
export function sortKeys(value) {
  if (Array.isArray(value)) return value.map((item) => sortKeys(item))
  if (value === null || typeof value !== 'object') return value
  const out = {}
  for (const key of Object.keys(value).sort()) out[key] = sortKeys(value[key])
  return out
}

/** 读 manifest 文件（JSON；坏 JSON 返回 `{ok:false, error}`，不抛） */
export function readManifestFile(path) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return { ok: false, error: `读不到 ${path}：${error instanceof Error ? error.message : String(error)}`, text: undefined }
  }
  if (text.trim() === '') return { ok: false, error: `${path} 是空文件`, text }
  try {
    return { ok: true, value: JSON.parse(text), text }
  } catch (error) {
    return { ok: false, error: `${path} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`, text }
  }
}
