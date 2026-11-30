/**
 * 本机镜像的**读取**（P1-25b-2；`GET /host/artifacts/list` 与冷启动 catalog 上报共用）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * catalog 由 host **实例扫描**上报（设计稿 §3.3 最后一条）
 * ─────────────────────────────────────────────────────────────────────
 * 「**不允许绕过接口手工 `docker pull` 后声称已安装**（catalog 由 host 实例扫描上报，不采信操作员
 * 口头结论）」⇒ 本文件只认三样东西：
 *   ① 本机 `docker image ls --all --digests` 列出来的镜像；
 *   ② 与 `release.json` 里登记过的 digest 的交集（`releaseArtifactPlan` —— 单一来源在 shared）；
 *   ③ 物化目录**必须已经存在**（toolbox / agent 是 `docker cp` 出来的字节，镜像在、目录不在 = 没装完）
 *      且**布局通过**（2026-11-25 实测：只判 `exists(目录)` 会把"目录在、内容是空的/半成品"当成已安装，
 *      管理页因此显示「一致」而实际跑不起来 —— 见 `toolboxLooksInstalled` / `agentLooksInstalled`）。
 *
 * ⚠️ **不从 `RepoTags` 反推变体**（设计稿 §十二「制品发现：digest-only」）：变体 id 只来自 manifest。
 */

import { accessSync, constants, existsSync } from 'node:fs'

import { digestDirName, releaseArtifactPlan, type ReleaseManifest } from '@doubulea/shared'

import { REQUIRED_AGENT_SEED, REQUIRED_AGENT_TOOLS } from '../bundles/agentBundle.js'
import { REQUIRED_TOOLBOX_BIN } from '../bundles/toolboxBundle.js'
import { spawnRunner, type CommandRunner } from '../exec.js'
import { pickRepoDigest, splitRepoRef } from '../registry.js'
import type { DynamicRuntimeEntry } from './dynamicRuntimes.js'

/** `docker image ls` 的一行（只留判据需要的部分） */
export interface LocalImage {
  repo: string
  digest: string
}

/**
 * 解析 `docker image ls --all --digests --format '{{json .}}'` 的输出。
 *
 * `docker` 在"无 digest"时给 `<none>`（scratch / 本地 build），必须丢掉 —— 否则 `<none>@` 会被当成
 * 一个仓库名与任何 repo 的比较失败，症状只是"列表少了几项"，很难查。
 */
export function parseDockerImageList(raw: string): LocalImage[] {
  const out: LocalImage[] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    let decoded: unknown
    try {
      decoded = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (typeof decoded !== 'object' || decoded === null) continue
    const record = decoded as Record<string, unknown>
    const repo = typeof record.Repository === 'string' ? record.Repository : ''
    const digest = typeof record.Digest === 'string' ? record.Digest : ''
    if (repo === '' || repo === '<none>') continue
    if (!digest.startsWith('sha256:')) continue
    out.push({ repo, digest })
  }
  return out
}

/**
 * 真实读取：`docker image ls --all --digests --format '{{json .}}'`。
 *
 * ⚠️ **必须带 `--all`**：host 的制品一律按 digest 拉（`docker pull {repo}@{digest}`），落盘后是
 * **无 tag** 镜像；Docker 28+ 的 containerd image store 在**不带 `--all`** 时把这些镜像隐藏
 * （`docker images` 只列有 tag 的顶层镜像，digest-only 行要 `-a` 才出现）。2026-11-27 真机实测：
 * 不带 `--all` ⇒ catalog 看不见刚拉下来的 toolbox/agent/runtime，GC 也永远收不到这些镜像。
 *
 * 起不来（没有 docker / 权限）⇒ 返回 `[]` + `error` —— **不抛**：一个没有 docker 的 host 仍然要能
 * 启动到 `ready=false`（设计稿 §3.3 的降级纪律）。
 */
export async function readLocalImages(input: { dockerBin?: string; runner?: CommandRunner } = {}): Promise<{ images: LocalImage[]; error: string | undefined }> {
  const runner = input.runner ?? spawnRunner({ timeoutMs: 60_000 })
  const result = await runner(input.dockerBin ?? 'docker', ['image', 'ls', '--all', '--digests', '--format', '{{json .}}'])
  if (result.spawnError !== undefined) return { images: [], error: result.spawnError }
  if (result.code !== 0) return { images: [], error: result.stderr.trim().split('\n').at(-1) ?? `exit ${String(result.code)}` }
  return { images: parseDockerImageList(result.stdout), error: undefined }
}

export interface InstalledCatalog {
  runtimes: { variant: string; digest: string; baseDigest: string }[]
  toolbox: { digest: string }[]
  agent: { version: number; digest: string }[]
}

/**
 * 物化目录是否**真的装完**（不是"目录存在"）：`toolbox.json` + 全部 `bin` 入口存在且可执行。
 * 与 {@link ToolboxBundle.verifyLayout} 同一份清单（这里保持同步 / 无 IO 依赖）。
 */
export function toolboxLooksInstalled(
  path: string,
  exists: (path: string) => boolean = existsSync,
  executable: (path: string) => boolean = (candidate) => {
    try {
      accessSync(candidate, constants.X_OK)
      return true
    } catch {
      return false
    }
  },
): boolean {
  if (!exists(`${path}/toolbox.json`)) return false
  return REQUIRED_TOOLBOX_BIN.every((name) => exists(`${path}/bin/${name}`) && executable(`${path}/bin/${name}`))
}

/**
 * agent **两段**是否都装完：seed 的五个必需文件 + tools 的生成器。
 * 段目录是 `{root}/{seedHex}/seed` 与 `{root}/{toolsHex}/tools`（seed 与 tools 可能是同一个镜像 digest）。
 */
export function agentLooksInstalled(
  root: string,
  seedDigest: string,
  toolsDigest: string,
  exists: (path: string) => boolean = existsSync,
): boolean {
  const seedPath = `${root}/${digestDirName(seedDigest)}/seed`
  const toolsPath = `${root}/${digestDirName(toolsDigest)}/tools`
  return (
    REQUIRED_AGENT_SEED.every((rel) => exists(`${seedPath}/${rel}`)) &&
    REQUIRED_AGENT_TOOLS.every((rel) => exists(`${toolsPath}/${rel}`))
  )
}

/**
 * 本机**已安装**的制品清单（= `hostArtifactListResultSchema` 的三个数组）。
 *
 * @param input.manifest   通过验签的 `release.json`（**唯一**的变体 id / digest 来源）
 * @param input.images     本机镜像（{@link readLocalImages} 或回归桩）
 * @param input.roots      物化根（toolbox / agent 的目录**必须存在**才算装好）
 * @param input.repos      `manifest.build.repos`（repo 前缀匹配用；缺省按 `doubulea/` 兜底）
 * @param input.extraRuntimes  **非 manifest** 的动态 runtime 登记（重启后从 state 文件恢复；
 *                        只有镜像仍在本机时才进 catalog —— 与基线同一条"实例扫描"纪律）
 */
export function intersectInstalledCatalog(input: {
  manifest: Pick<ReleaseManifest, 'runtimes' | 'sandbox'>
  images: readonly LocalImage[]
  roots: { toolbox: string; agent: string }
  repos?: Record<string, string> | undefined
  exists?: (path: string) => boolean
  /** 可执行位判据（缺省 `access(X_OK)`；回归传内存实现） */
  executable?: (path: string) => boolean
  extraRuntimes?: readonly DynamicRuntimeEntry[]
}): InstalledCatalog {
  const plan = releaseArtifactPlan(input.manifest)
  const exists = input.exists ?? existsSync
  const digests = new Set<string>()
  for (const image of input.images) {
    const { path } = splitRepoRef(image.repo)
    // 只认"看起来像我们的制品仓库"的那些（`doubulea/sandbox-*` 一类的末段名），避免把用户
    // 手工拉的 `nginx` 也算进来。判据宽松在"多认一份"，但下面还要再过 digest 交集，所以不会误报。
    if (!path.startsWith('doubulea/') && !path.startsWith('doubulea-')) continue
    digests.add(image.digest)
  }
  const baseDigest = input.manifest.sandbox.base.digest

  const toolbox = plan.toolbox.filter(
    (item) =>
      digests.has(item.digest) &&
      toolboxLooksInstalled(`${input.roots.toolbox}/${item.materializedPath}`, exists, input.executable),
  )
  const agent = plan.agent.filter(
    (item) =>
      digests.has(item.digest) && agentLooksInstalled(input.roots.agent, item.seed, item.tools, exists),
  )
  const runtimes = plan.runtimes.filter((item) => digests.has(item.digest))
  const manifestVariants = new Set(plan.runtimes.map((item) => item.variant))
  // 动态变体：只认登记过、且镜像确实还在本机的那几项（与基线同一套"扫描"判据）。
  const dynamic = (input.extraRuntimes ?? []).filter(
    (entry) =>
      entry.baseDigest === baseDigest &&
      !manifestVariants.has(entry.variant) &&
      digests.has(entry.digest),
  )

  return {
    runtimes: [
      ...runtimes.map((item) => ({ variant: item.variant, digest: item.digest, baseDigest })),
      ...dynamic.map((entry) => ({ variant: entry.variant, digest: entry.digest, baseDigest: entry.baseDigest })),
    ],
    toolbox: toolbox.map((item) => ({ digest: item.digest })),
    agent: agent.map((item) => ({ version: item.version, digest: item.digest })),
  }
}

/** 单个镜像的 top digest（`RepoDigests` 同仓库优先；与 puller 的判据同一份实现） */
export function localImageDigest(images: readonly LocalImage[], repo: string): string | undefined {
  return pickRepoDigest(
    images.filter((image) => image.repo === repo).map((image) => `${image.repo}@${image.digest}`),
    repo,
  )
}
