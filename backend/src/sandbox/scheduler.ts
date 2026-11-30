/**
 * 控制面的 **host 调度**（P1-25b-6）—— 在已注册的 `sandbox:host` 里选一台。
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §四（`sandbox:host` 注册值 / 调度读它）/ §5.2（runtime 桶、
 *       base 升级旧桶失效、release 桶优先）/ §3.3（`ready=false` 不接活）；实施计划 P1-25b-6。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 判据只有这一处（纯函数 + 一层 Redis 读）
 * ─────────────────────────────────────────────────────────────────────
 *   · `ready=true` 且心跳新鲜（`3 × 心跳`，`shared#isSandboxHostRegistrationCurrent`）；
 *   · manifest 声明的平台覆盖 host 的 `hostPlatform`；
 *   · host 的 `toolbox.digest` / `agent.version` 与控制面目录一致（**版本不一致不猜**）；
 *   · host 已安装所选 runtime digest（`runtimes[variant] === 期望 digest`）；
 *   · 在候选里按 `slotsUsed/slotsTotal → queueDepth → hostId` 选**较空闲**的一台。
 *
 * ⚠️ 没装该 runtime 时**不静默换一台没装的**：设计稿 §5.2 的兜底是"先让 host pull，再创建"，
 *    但那属于下一层（manager 可显式 pull）；调度这一层只回答"现在哪台真的能跑"。
 * ⚠️ 这就是"控制面不读 docker.sock"的落点：本文件只读 Redis 注册值，**不探任何机器**。
 */

import {
  isSandboxHostRegistrationCurrent,
  sandboxHostMatchesPlatform,
  type SandboxHostRegistration,
} from '@doubulea/shared'

import { config } from '../config.js'
import { getLogger } from '../infra/logger.js'
import { listSandboxHostDrainIds } from '../services/sandboxHost.service.js'
import { listHostTargetsSafe } from './hostClient.js'

/** 调度输入（一台 host 的全部相关信息） */
export interface SandboxHostView {
  hostId: string
  hostApiUrl: string
  registration: SandboxHostRegistration
  /** 心跳是否在 `3 × 心跳` 内 */
  current: boolean
}

/** 选择条件（全部来自控制面目录 / 会话） */
export interface SandboxHostRequest {
  variant: string
  /** 期望的 runtime 镜像 top digest（manifest 或 DB 桶） */
  imageDigest: string
  /** 期望的 toolbox digest */
  toolboxDigest: string
  /** 期望的 agent 版本（tools digest 不在注册值里，按版本 + seed 判） */
  agentVersion: number
  /** 期望的 agent seed digest（host 注册值的 `agent.digest`） */
  agentDigest: string
  /** manifest 覆盖的平台（host 的 `hostPlatform` 必须被覆盖） */
  platforms: readonly string[]
  /**
   * 是否要求 host **已经装好**该 runtime（默认 true）。
   * `false` = 只按容量/平台/制品版本筛（manager 用它挑一台去 `POST /host/artifacts/pull`）。
   */
  requireRuntime?: boolean
}

export type SandboxHostChoice =
  | { ok: true; host: SandboxHostView }
  | { ok: false; reason: 'no-host' | 'no-ready-host' | 'no-platform' | 'artifact-mismatch' | 'runtime-missing'; detail: string }

/** 心跳新鲜度（注入 `now` / heartbeat 便于回归；生产用配置值） */
export function hostIsFresh(input: {
  registration: SandboxHostRegistration
  now: number
  heartbeatSec: number
}): boolean {
  return isSandboxHostRegistrationCurrent(input.registration, input.now, input.heartbeatSec)
}

/** 把注册表变成调度视图（**纯函数**；过滤发生在选择里，视图保留全部以便管理页/排障） */
export function toSandboxHostViews(input: {
  hosts: readonly { hostId: string; registration: SandboxHostRegistration }[]
  now: number
  heartbeatSec: number
}): SandboxHostView[] {
  return input.hosts.map((item) => ({
    hostId: item.hostId,
    hostApiUrl: item.registration.hostApiUrl,
    registration: item.registration,
    current: hostIsFresh({ registration: item.registration, now: input.now, heartbeatSec: input.heartbeatSec }),
  }))
}

/** 较空闲排序（与网关 P2C 同口径：占用率 → 队深 → id 稳定） */
function hostScore(host: SandboxHostView): [number, number, string] {
  const { slotsUsed, slotsTotal, queueDepth } = host.registration.capacity
  if (slotsTotal <= 0) return [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, host.hostId]
  return [slotsUsed / slotsTotal, queueDepth, host.hostId]
}

/** 逐条判据（导出给回归逐档对拍；**没有 IO**） */
export function hostMatchesRequest(input: {
  host: SandboxHostView
  request: SandboxHostRequest
}): { ok: true } | { ok: false; reason: 'not-ready' | 'platform' | 'artifact' | 'runtime'; detail: string } {
  const registration = input.host.registration
  if (!input.host.current || !registration.ready) {
    return { ok: false, reason: 'not-ready', detail: registration.detail ?? (input.host.current ? 'ready=false' : 'heartbeat-stale') }
  }
  if (!sandboxHostMatchesPlatform([...input.request.platforms], registration.hostPlatform)) {
    return { ok: false, reason: 'platform', detail: `hostPlatform=${registration.hostPlatform} 不在 manifest.platforms 里` }
  }
  if (registration.toolbox.digest !== input.request.toolboxDigest) {
    return { ok: false, reason: 'artifact', detail: `toolbox=${registration.toolbox.digest} ≠ ${input.request.toolboxDigest}` }
  }
  if (registration.agent.version !== input.request.agentVersion || registration.agent.digest !== input.request.agentDigest) {
    return {
      ok: false,
      reason: 'artifact',
      detail: `agent=${String(registration.agent.version)}/${registration.agent.digest} ≠ ${String(input.request.agentVersion)}/${input.request.agentDigest}`,
    }
  }
  if (input.request.requireRuntime === false) return { ok: true }
  const installed = registration.runtimes[input.request.variant]
  if (installed === undefined || installed !== input.request.imageDigest) {
    return {
      ok: false,
      reason: 'runtime',
      detail: installed === undefined ? `runtime ${input.request.variant} 未安装` : `runtime ${input.request.variant}=${installed} ≠ ${input.request.imageDigest}`,
    }
  }
  return { ok: true }
}

/**
 * 摘流过滤（**纯函数**）：`drained` 里的 host 不参与新调度。
 *
 * ⚠️ 已钉住的会话（`input.pinnedHostId`）**不过滤**：摘流只挡新会话，已调度到那台的会话继续
 * （容器与工作区都在它本地）；这条与 v1 `sandbox:drain:*` 的语义一致，别改成"摘流就迁移"。
 */
export function filterDrainedHosts(input: {
  views: readonly SandboxHostView[]
  drained: ReadonlySet<string>
  pinnedHostId?: string
}): SandboxHostView[] {
  // 粘性：已钉住的会话只认那一台（摘流不迁移）；调用方通常已按 pinned 过滤过，这里再收敛一次，
  // 让纯函数自己也能表达"给这台开绿灯"。
  if (input.pinnedHostId !== undefined) return input.views.filter((host) => host.hostId === input.pinnedHostId)
  return input.views.filter((host) => !input.drained.has(host.hostId))
}

/** 选 host（**纯函数**：调用方给视图与条件，结果可逐条断言） */
export function chooseSandboxHost(input: {
  hosts: readonly SandboxHostView[]
  request: SandboxHostRequest
}): SandboxHostChoice {
  if (input.hosts.length === 0) return { ok: false, reason: 'no-host', detail: '没有 sandbox:host 注册值' }
  const live = input.hosts.filter((host) => host.current)
  if (live.length === 0) return { ok: false, reason: 'no-ready-host', detail: '所有 host 的心跳都过期了' }
  const perReason = new Map<string, string[]>()
  const eligible: SandboxHostView[] = []
  for (const host of live) {
    const verdict = hostMatchesRequest({ host, request: input.request })
    if (verdict.ok) eligible.push(host)
    else perReason.set(verdict.reason, [...(perReason.get(verdict.reason) ?? []), `${host.hostId}: ${verdict.detail}`])
  }
  if (eligible.length > 0) {
    const picked = [...eligible].sort((left, right) => {
      const [la, qa, ia] = hostScore(left)
      const [lb, qb, ib] = hostScore(right)
      if (la !== lb) return la - lb
      if (qa !== qb) return qa - qb
      return ia.localeCompare(ib)
    })[0] as SandboxHostView
    return { ok: true, host: picked }
  }
  if ((perReason.get('runtime')?.length ?? 0) > 0) {
    return { ok: false, reason: 'runtime-missing', detail: perReason.get('runtime')?.join('; ') ?? '' }
  }
  if ((perReason.get('artifact')?.length ?? 0) > 0) {
    return { ok: false, reason: 'artifact-mismatch', detail: perReason.get('artifact')?.join('; ') ?? '' }
  }
  if ((perReason.get('platform')?.length ?? 0) > 0) {
    return { ok: false, reason: 'no-platform', detail: perReason.get('platform')?.join('; ') ?? '' }
  }
  return { ok: false, reason: 'no-ready-host', detail: perReason.get('not-ready')?.join('; ') ?? '没有 ready=true 的 host' }
}

/** 读注册表并选 host（生产入口；`now` / heartbeat 可注入） */
export async function selectSandboxHost(input: {
  request: SandboxHostRequest
  /** 已钉住会话的执行面（`sandbox:owner` 的值）：**只在这台里选**，粘性不让位给"更空闲的那台" */
  pinnedHostId?: string
  now?: number
  heartbeatSec?: number
}): Promise<SandboxHostChoice> {
  const hosts = (await listHostTargetsSafe()).filter((host) => input.pinnedHostId === undefined || host.hostId === input.pinnedHostId)
  const views = toSandboxHostViews({
    hosts: hosts.flatMap((host) =>
      host.registration === undefined ? [] : [{ hostId: host.hostId, registration: host.registration }],
    ),
    now: input.now ?? Date.now(),
    heartbeatSec: input.heartbeatSec ?? config.sandbox.instanceHeartbeatSec,
  })
  const drained = await listSandboxHostDrainIds()
  const available = filterDrainedHosts({
    views,
    drained,
    ...(input.pinnedHostId === undefined ? {} : { pinnedHostId: input.pinnedHostId }),
  })
  if (available.length === 0 && views.length > 0) {
    getLogger().info(
      { hostIds: views.map((host) => host.hostId), pinnedHostId: input.pinnedHostId ?? null },
      '所有候选 sandbox host 均已摘流（sandbox:host-drain:*）',
    )
    return { ok: false, reason: 'no-ready-host', detail: '所有候选 host 均已摘流（sandbox:host-drain:*）' }
  }
  const choice = chooseSandboxHost({ hosts: available, request: input.request })
  if (!choice.ok) {
    getLogger().info({ reason: choice.reason, detail: choice.detail, variant: input.request.variant }, '没有可调度的 sandbox host')
  }
  return choice
}
