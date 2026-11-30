/**
 * `agent` 制品的**物化**（P1-25b-2；设计稿 §5.1 / §5.3「agent-seed（extensions/settings）挂 `/opt/pi/agent`；
 * agent-tools（gen-models 等）物化到 `/opt/pi-tools`，**不能落进 `/opt/pi/agent`**」）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 一次物化 = create → cp(两段) → rm → 校验
 * ─────────────────────────────────────────────────────────────────────
 *   · seed：`{container}:/opt/pi/agent/.` → `{agentRoot}/{seedHex}` → 容器 `/opt/pi/agent`（只读）
 *   · tools：`{container}:/opt/pi-tools/.` → `{agentRoot}/{toolsHex}` → 容器 `/opt/pi-tools`
 *
 * ★ 为什么按**两段 digest 分两个目录**而不是一个：复用判据是 `agent = <seed>:<tools>`（`sandboxSpec.ts`），
 *   两段可以独立升级；一个目录会让"只换了 tools"变成"整个 agent 重物化"。容器侧要两个 bind，
 *   宿主这一侧就**必须**两个目录 —— 一份物化只能回答一个目录。
 *
 * ★ 校验**成对**做：`seed/settings.json` + 三个扩展在（原 base 断言，P1-25b-1 迁来）；
 *   `tools/gen-models.mjs` 能 `node --check` 通过（语法没错 ⇒ 容器启动时 entrypoint 调它不会当场炸）；
 *   **且 `seed/gen-models.mjs` 必须不存在**（它是负向断言：生成器不许落进 agent-dir）。
 */

import { existsSync } from 'node:fs'
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises'

/**
 * 删目录/文件：**带重试**（ENOTEMPTY / EBUSY 在刚被 `docker cp` 写过的树上出现过；Node 的
 * `maxRetries` 只覆盖这几个错误码）。`force` 只忽略 ENOENT，不会吞掉 ENOTEMPTY。
 */
async function rmSafe(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

/** 同一进程内多次物化用**不同的** staging 名（同一 PID 重试会撞上上一次的半成品目录）。 */
let stagingSequence = 0

import { digestDirName } from '@doubulea/shared'

import { spawnRunner, type CommandRunner } from '../exec.js'

export interface AgentBundleOptions {
  /** `{STATE_ROOT}/agent` */
  agentRoot: string
  dockerBin?: string
  runner?: CommandRunner
  exists?: (path: string) => boolean
}

/** seed 段必须有的文件（与 `infra/sandbox/agent/selfcheck.sh` 第 1 节同一份清单） */
export const REQUIRED_AGENT_SEED = [
  'settings.json',
  'extensions/mcp-bridge/index.ts',
  'extensions/workspace/index.ts',
  'extensions/skills/index.ts',
  'extensions/skills/contract.ts',
] as const

/** tools 段必须有的文件（生成器；entrypoint 按 `PI_TOOLS_DIR/gen-models.mjs` 调它） */
export const REQUIRED_AGENT_TOOLS = ['gen-models.mjs'] as const

/** agent-dir 里**绝不能有**的东西（放进去会被 pi 当成配置资源扫描） */
export const FORBIDDEN_IN_AGENT_SEED = ['gen-models.mjs', 'auth.json'] as const

export type AgentBundleOutcome =
  | { ok: true; seed: string; tools: string; seedPath: string; toolsPath: string; reused: boolean }
  | {
      ok: false
      reason: 'create-failed' | 'copy-failed' | 'layout-invalid' | 'docker-unavailable'
      detail: string
      seedPath: string | undefined
      toolsPath: string | undefined
    }

export class AgentBundle {
  private readonly agentRoot: string
  private readonly dockerBin: string
  private readonly runner: CommandRunner
  private readonly exists: (path: string) => boolean

  constructor(options: AgentBundleOptions) {
    this.agentRoot = options.agentRoot.replace(/\/+$/u, '')
    this.dockerBin = options.dockerBin ?? 'docker'
    this.runner = options.runner ?? spawnRunner({ timeoutMs: 600_000 })
    this.exists = options.exists ?? existsSync
  }

  /**
   * 物化目录：`{agentRoot}/{hex}/{seed|tools}`。
   *
   * ⚠️ **必须带段名**：`release.json` 的 `sandbox.agent.seed` 与 `tools` 可能是**同一个镜像 digest**
   *    （阶段 a 一次构建同时产出两段，见 `release-build.mjs`）；两段若都落 `{root}/{hex}`，
   *    后一段的 `rm(target)→rename` 会把前一段清掉，最终 seed 布局永远校验不过
   *    （2026-11-25 实测：agent 每次 bootstrap 都 `layout-invalid`）。段名也正好保证
   *    tools 永远不会出现在 seed 的挂载源里（§5.3 负向约束）。
   */
  pathFor(digest: string, kind: 'seed' | 'tools'): string {
    return `${this.agentRoot}/${digestDirName(digest)}/${kind}`
  }

  /** digest 的**父目录**（GC 删完 seed / tools 两段后若空了就一并收掉） */
  parentPathFor(digest: string): string {
    return `${this.agentRoot}/${digestDirName(digest)}`
  }

  /**
   * 布局校验（两个目录**分开**回答：seed 与 tools 可以一个已物化、一个还没有）。
   * `kind='seed'` / `'tools'` 各自可单独调用（bootstrap 会先验已存在的那一段，省一次 docker）。
   */
  verifyLayout(path: string, kind: 'seed' | 'tools'): { ok: true } | { ok: false; detail: string } {
    const required = kind === 'seed' ? REQUIRED_AGENT_SEED : REQUIRED_AGENT_TOOLS
    const missing = required.filter((rel) => !this.exists(`${path}/${rel}`))
    if (missing.length > 0) return { ok: false, detail: `缺文件：${missing.join(', ')}` }
    if (kind === 'seed') {
      const forbidden = FORBIDDEN_IN_AGENT_SEED.filter((rel) => this.exists(`${path}/${rel}`))
      if (forbidden.length > 0) return { ok: false, detail: `agent-dir 里不许有：${forbidden.join(', ')}（§5.3）` }
    }
    return { ok: true }
  }

  /**
   * 物化两段（幂等：两段都已在且布局通过 ⇒ `reused:true`，不碰 docker）。
   *
   * @param input.ref      `{repo}@{digest}`（puller 已验过白名单与 digest）
   * @param input.seedDigest / toolsDigest  `release.json.sandbox.agent` 的两段
   */
  async materialize(input: { ref: string; seedDigest: string; toolsDigest: string }): Promise<AgentBundleOutcome> {
    const seedPath = this.pathFor(input.seedDigest, 'seed')
    const toolsPath = this.pathFor(input.toolsDigest, 'tools')
    const seedOk = this.exists(seedPath) ? this.verifyLayout(seedPath, 'seed') : { ok: false as const, detail: '不存在' }
    const toolsOk = this.exists(toolsPath) ? this.verifyLayout(toolsPath, 'tools') : { ok: false as const, detail: '不存在' }
    if (seedOk.ok && toolsOk.ok) {
      return { ok: true, seed: input.seedDigest, tools: input.toolsDigest, seedPath, toolsPath, reused: true }
    }
    // 坏的那一段（不是两段）删掉重来
    if (!seedOk.ok && this.exists(seedPath)) await rmSafe(seedPath)
    if (!toolsOk.ok && this.exists(toolsPath)) await rmSafe(toolsPath)

    await mkdir(this.agentRoot, { recursive: true })
    const create = await this.runner(this.dockerBin, ['create', input.ref])
    if (create.spawnError !== undefined) return { ok: false, reason: 'docker-unavailable', detail: create.spawnError, seedPath: undefined, toolsPath: undefined }
    const containerId = create.stdout.trim().split('\n').at(-1)?.trim() ?? ''
    if (create.code !== 0 || containerId === '') {
      return {
        ok: false,
        reason: 'create-failed',
        detail: create.stderr.trim().split('\n').at(-1) ?? `exit ${String(create.code)}`,
        seedPath: undefined,
        toolsPath: undefined,
      }
    }

    try {
      for (const [source, target, kind, digest] of [
        ['/opt/pi/agent/.', seedPath, 'seed', input.seedDigest],
        ['/opt/pi-tools/.', toolsPath, 'tools', input.toolsDigest],
      ] as const) {
        const copied = await this.copySegment(containerId, source, target, kind, digest)
        if (!copied.ok) {
          await rmSafe(target)
          return { ok: false, reason: copied.reason, detail: copied.detail, seedPath: kind === 'seed' ? undefined : seedPath, toolsPath: kind === 'tools' ? undefined : toolsPath }
        }
      }
    } finally {
      await this.runner(this.dockerBin, ['rm', '--force', containerId])
    }

    // P1-25e 验收：只记 `layout-invalid` 时完全看不出**缺哪一段的哪个文件**（实测只能靠
    // `docker cp` 手猜）。失败分支带上 `docker cp` 的落点与目录实况，下一眼就能定位。
    const seedVerified = this.verifyLayout(seedPath, 'seed')
    if (!seedVerified.ok) {
      const listing = await this.listDir(seedPath)
      await rmSafe(seedPath)
      return { ok: false, reason: 'layout-invalid', detail: `seed：${seedVerified.detail}（落点 ${seedPath}；实际内容：${listing}）`, seedPath: undefined, toolsPath }
    }
    const toolsVerified = this.verifyLayout(toolsPath, 'tools')
    if (!toolsVerified.ok) {
      const listing = await this.listDir(toolsPath)
      await rmSafe(toolsPath)
      return { ok: false, reason: 'layout-invalid', detail: `tools：${toolsVerified.detail}（落点 ${toolsPath}；实际内容：${listing}）`, seedPath, toolsPath: undefined }
    }
    return { ok: true, seed: input.seedDigest, tools: input.toolsDigest, seedPath, toolsPath, reused: false }
  }

  /** 目录内容摘要（`layout-invalid` 的诊断用；读不到就如实回 `unreadable`） */
  private async listDir(path: string): Promise<string> {
    try {
      const entries = await readdir(path, { recursive: false })
      return entries.length === 0 ? '空目录' : entries.slice(0, 10).join(', ')
    } catch {
      return 'unreadable'
    }
  }

  /** 拷一段到 `staging` → 校验 → 改名（坏目录绝不以最终名出现） */
  private async copySegment(
    containerId: string,
    source: string,
    target: string,
    kind: 'seed' | 'tools',
    _digest: string,
  ): Promise<{ ok: true } | { ok: false; reason: 'copy-failed' | 'docker-unavailable'; detail: string }> {
    const staging = `${target}.partial-${String(process.pid)}-${Date.now().toString(36)}-${String(stagingSequence++)}`
    await rmSafe(staging)
    await mkdir(staging, { recursive: true })
    const copy = await this.runner(this.dockerBin, ['cp', `${containerId}:${source}`, staging])
    if (copy.code !== 0 || copy.spawnError !== undefined) {
      await rmSafe(staging)
      return {
        ok: false,
        reason: copy.spawnError === undefined ? 'copy-failed' : 'docker-unavailable',
        detail: copy.spawnError ?? (copy.stderr.trim().split('\n').at(-1) ?? `exit ${String(copy.code)}`),
      }
    }
    const verified = this.verifyLayout(staging, kind)
    if (!verified.ok) {
      await rmSafe(staging)
      return { ok: false, reason: 'copy-failed', detail: `${kind}：${verified.detail}` }
    }
    await rmSafe(target)
    await rename(staging, target)
    return { ok: true }
  }
}

/** 列出现有物化目录（GC 用；`{agentRoot}` 下所有 `{hex}`） */
export async function listAgentDigests(root: string): Promise<string[]> {
  if (!existsSync(root)) return []
  return (await readdir(root)).filter((entry) => /^[0-9a-f]{64}$/u.test(entry))
}

/**
 * 列出**实际存在的段目录**（GC 用；`{agentRoot}/{hex}/{seed|tools}`）。
 *
 * 只有目录真的在才列 —— 父目录在、段目录被手工删了的情况不该让 GC 去"删一个不存在的东西"。
 */
export async function listAgentSegments(
  root: string,
): Promise<{ digest: string; segment: 'seed' | 'tools' }[]> {
  if (!existsSync(root)) return []
  const out: { digest: string; segment: 'seed' | 'tools' }[] = []
  for (const entry of await readdir(root)) {
    if (!/^[0-9a-f]{64}$/u.test(entry)) continue
    for (const segment of ['seed', 'tools'] as const) {
      const info = await stat(`${root}/${entry}/${segment}`).catch(() => undefined)
      if (info?.isDirectory() === true) out.push({ digest: `sha256:${entry}`, segment })
    }
  }
  return out
}
