/**
 * 沙箱 host 页的**零依赖纯逻辑**（P1-25b-7）
 *
 * 依据：`shared/src/sandboxHost.ts`（契约）、`docs/子方案/沙箱制品与部署解耦.md` §四 / §5.2。
 *
 * 只有三类东西：**心跳状态**（在线 / 超时）、**容量与年龄的展示口径**、**制品比对**
 * （注册值里的已安装 digest ↔ 控制面 `release.json` 的期望 digest）。
 * 不 import `antd` / `react` / `api` ⇒ 能进 `verify:sandbox-hosts-ui` 逐条断言。
 *
 * ⚠️ 两个"过期"口径仍要分开（同实例页）：注册值心跳超时 = 这台离线；`ready=false` 是**另一件事**
 * （在线但自检没通过，`detail` 里有原因）。页面不能把二者合成一个红点。
 */

import {
  SANDBOX_BUILD_AUDIT_DEFAULT_LIMIT,
  SANDBOX_BUILD_AUDIT_WINDOW_HOURS,
  SANDBOX_BUILD_PHASE_KEY,
  SANDBOX_CONTRACT_NAMES,
  sandboxBuildAuditSummary,
  sandboxContractSkewVerdict,
  sandboxEgressLag,
  sandboxHostMatchesPlatform,
  translate,
  type HostSidecarStatus,
  type Locale,
  type MessageKey,
  type SandboxBuildAuditJob,
  type SandboxBuildAuditStatus,
  type SandboxBuildAuditSummary,
  type SandboxContractName,
  type SandboxContractSkewVerdict,
  type SandboxContractVersions,
  type SandboxEgressLagVerdict,
  type SandboxHostBootstrapStep,
  type SandboxHostCatalogView,
  type SandboxHostItem,
  type SandboxObservabilityResult,
} from '@doubulea/shared'

// ═════════════════════════════ 心跳 / 容量 ═════════════════════════════

export type SandboxHostState = 'online' | 'stale'

export interface SandboxHostView {
  state: SandboxHostState
  /** 距离最近一次心跳（毫秒；时钟回拨时按 0） */
  heartbeatAgeMs: number
}

/**
 * 心跳状态：`heartbeatAt` 超过 `offlineAfterSec`（= `3 × 心跳`）即离线。
 *
 * 与后端列表的 `current` **同一条判据**；页面用同一个 `offlineAfterSec` 自己算，
 * 是为了让"现在多久没心跳"随时间走，而不是卡在上一次响应的快照上。
 */
export function sandboxHostState(
  item: SandboxHostItem,
  options: { now: number; offlineAfterSec: number },
): SandboxHostView {
  const heartbeatAgeMs = Math.max(0, options.now - item.heartbeatAt)
  const offline = heartbeatAgeMs > options.offlineAfterSec * 1000
  return { state: offline ? 'stale' : 'online', heartbeatAgeMs }
}

export const SANDBOX_HOST_STATE_LABEL_KEY: Readonly<Record<SandboxHostState, MessageKey>> = {
  online: 'label.sandboxHostState.online',
  stale: 'label.sandboxHostState.stale',
}

export function sandboxHostStateLabel(state: SandboxHostState, locale: Locale): string {
  return translate(locale, SANDBOX_HOST_STATE_LABEL_KEY[state])
}

/** 占用率文案（`3/10 · 30%`）；`slotsTotal=0` 只显示 `3/0`（不除零） */
export function capacityRatioText(slotsUsed: number, slotsTotal: number): string {
  if (slotsTotal <= 0) return `${slotsUsed}/0`
  return `${slotsUsed}/${slotsTotal} · ${Math.round((slotsUsed / slotsTotal) * 100)}%`
}

/** 占用率文案（逐台）；与 `capacityRatioText` 同一口径 */
export function capacityText(item: SandboxHostItem): string {
  return capacityRatioText(item.capacity.slotsUsed, item.capacity.slotsTotal)
}

/** 年龄短文案（`3s` / `2m` / `2h`） */
export function ageText(ageMs: number): string {
  const seconds = Math.round(ageMs / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  return `${Math.round(minutes / 60)}h`
}

// ═════════════════════════════ 制品比对 ═════════════════════════════

/** `ok` = 已安装与期望一致；`mismatch` = 不一致 / 未装；`unknown` = 控制面没有可读 manifest */
export type HostArtifactVerdict = 'ok' | 'mismatch' | 'unknown'

export interface SandboxHostArtifactView {
  toolbox: HostArtifactVerdict
  agent: HostArtifactVerdict
  /** 该 host 平台下 manifest 期望的变体 */
  expectedRuntimes: string[]
  installedRuntimes: string[]
  /** 期望但没装（或 digest 不是期望值） */
  missingRuntimes: string[]
  /** 装的是别的 digest（同一变体） */
  mismatchedRuntimes: string[]
  runtime: HostArtifactVerdict | 'no-expected'
}

/**
 * 制品比对（**纯函数**）。
 *
 * 运行时只比"本机平台被 manifest 覆盖的那几个变体"：manifest 里 amd64 的变体不该让 arm64 host
 * 显示"缺运行时"（host 自己也只拉本机平台覆盖的，见 `bootstrap.ts` 的平台过滤）。
 */
export function hostArtifactView(item: SandboxHostItem, catalog: SandboxHostCatalogView): SandboxHostArtifactView {
  const installedRuntimes = Object.keys(item.runtimes).sort()
  if (!catalog.available) {
    return {
      toolbox: 'unknown',
      agent: 'unknown',
      expectedRuntimes: [],
      installedRuntimes,
      missingRuntimes: [],
      mismatchedRuntimes: [],
      runtime: 'unknown',
    }
  }

  const platformCovered = sandboxHostMatchesPlatform(catalog.platforms, item.hostPlatform)
  const expectedRuntimes = platformCovered ? Object.keys(catalog.runtimes).sort() : []
  const missingRuntimes: string[] = []
  const mismatchedRuntimes: string[] = []
  for (const variant of expectedRuntimes) {
    const installed = item.runtimes[variant]
    const expected = catalog.runtimes[variant]
    if (installed === undefined) missingRuntimes.push(variant)
    else if (expected !== undefined && installed !== expected) mismatchedRuntimes.push(variant)
  }

  const toolbox = item.toolbox.digest === catalog.toolboxDigest ? 'ok' : 'mismatch'
  const agent =
    item.agent.version === catalog.agentVersion && item.agent.digest === catalog.agentSeedDigest ? 'ok' : 'mismatch'
  const runtime =
    expectedRuntimes.length === 0
      ? 'no-expected'
      : missingRuntimes.length === 0 && mismatchedRuntimes.length === 0
        ? 'ok'
        : 'mismatch'

  return { toolbox, agent, expectedRuntimes, installedRuntimes, missingRuntimes, mismatchedRuntimes, runtime }
}

/** 文案：`一致` / `不一致` / `无目录` */
export function artifactVerdictLabel(verdict: HostArtifactVerdict, locale: Locale): string {
  if (verdict === 'ok') return translate(locale, 'sandboxHost.artifact.ok')
  if (verdict === 'mismatch') return translate(locale, 'sandboxHost.artifact.mismatch')
  return translate(locale, 'sandboxHost.artifact.unknown')
}

/** 运行时的读数：`2/3`（已就绪 / 期望）；无期望变体 ⇒ `—` */
export function runtimeArtifactText(view: SandboxHostArtifactView): string {
  if (view.runtime === 'unknown' || view.runtime === 'no-expected') return '—'
  const ready = view.expectedRuntimes.length - view.missingRuntimes.length - view.mismatchedRuntimes.length
  return `${ready}/${view.expectedRuntimes.length}`
}

// ═════════════════════════════ 操作文案（按钮与确认框同源） ═════════════════════════════

export interface SandboxHostDrainView {
  drained: boolean
  actionLabel: string
  confirmTitle: string
  confirmBody: string
}

/**
 * 摘流按钮：与实例页同一套语义 —— **只挡新会话**、已钉住的继续、**不等于下线**。
 * 抽成纯函数是为了让按钮 / 确认框 / 提示条三处永远一致（只靠肉眼对三份文案必然会漂）。
 */
export function drainActionView(item: SandboxHostItem, locale: Locale): SandboxHostDrainView {
  if (item.drained) {
    return {
      drained: true,
      actionLabel: translate(locale, 'sandboxHost.action.resumeLabel'),
      confirmTitle: translate(locale, 'sandboxHost.action.resumeTitle', { id: item.hostId }),
      confirmBody: translate(locale, 'sandboxHost.action.resumeDesc'),
    }
  }
  return {
    drained: false,
    actionLabel: translate(locale, 'sandboxHost.action.drainLabel'),
    confirmTitle: translate(locale, 'sandboxHost.action.drainTitle', { id: item.hostId }),
    confirmBody: translate(locale, 'sandboxHost.action.drainDesc'),
  }
}

/** 补拉结果计数（成功 / 失败 / 跳过）；页面据此选 `success` 还是 `warning` */
export function bootstrapSummary(steps: readonly SandboxHostBootstrapStep[]): {
  ready: number
  failed: number
  skipped: number
} {
  let ready = 0
  let failed = 0
  let skipped = 0
  for (const step of steps) {
    if (step.state === 'ready') ready += 1
    else if (step.state === 'failed') failed += 1
    else skipped += 1
  }
  return { ready, failed, skipped }
}

/** 失败步骤的一行说明（管理页结果面板；空则返回空串） */
export function failedStepText(steps: readonly SandboxHostBootstrapStep[], locale: Locale): string {
  const failed = steps.filter((step) => step.state === 'failed')
  if (failed.length === 0) return ''
  return failed
    .map((step) => {
      const name = step.variant === null ? step.kind : `${step.kind}:${step.variant}`
      return `${name} — ${step.error ?? ''}`
    })
    .join(translate(locale, 'common.listSeparator'))
}

// ═════════════════════════════ 观测面板（P1-25f-3） ═════════════════════════════

/**
 * 契约版本判定（纯函数；与后端 `sandboxContractSkewVerdict` **同一份实现**）。
 *
 * `expected` 为 `null`（`release.json` 不可用）或 `actual` 为 `null`（调不通 / 老 host 不报）
 * ⇒ `unknown`，**不是** `skew`。`agent` 的期望可以是多版本数组。
 */
export function contractSkewVerdict(
  expected: number | readonly number[] | null,
  actual: number | null,
): SandboxContractSkewVerdict {
  return sandboxContractSkewVerdict(expected, actual)
}

export interface SandboxEgressLagView {
  verdict: SandboxEgressLagVerdict
  /** `lagging` 时落后多少；否则 `null` */
  lag: number | null
}

/** egress revision 判定（纯函数）：相等 = `ok`；host 更旧 = `lagging`；任一侧读不到 = `unknown` */
export function egressLagView(expectedRevision: number | null, appliedRevision: number | null): SandboxEgressLagView {
  return sandboxEgressLag(expectedRevision, appliedRevision)
}

/** 构建审计汇总（纯函数；24h 窗 + 默认 20 条，与后端同一份实现） */
export function buildAuditSummary(
  jobs: readonly SandboxBuildAuditJob[],
  now: number,
  limit = SANDBOX_BUILD_AUDIT_DEFAULT_LIMIT,
): SandboxBuildAuditSummary {
  return sandboxBuildAuditSummary(jobs, { now, windowHours: SANDBOX_BUILD_AUDIT_WINDOW_HOURS, limit })
}

export interface SandboxObservabilitySummary {
  hostsOnline: number
  hostsTotal: number
  hostsOffline: number
  notReady: number
  drained: number
  slotsUsed: number
  slotsTotal: number
  queueDepth: number
  contractSkew: number
  contractUnknown: number
  egressLagging: number
  egressUnknown: number
  buildSucceeded: number
  buildFailed: number
  buildRunning: number
  buildQueued: number
}

/** 顶部摘要条的读数（全部来自聚合视图，页面不再自己数一遍） */
export function observabilitySummary(view: SandboxObservabilityResult): SandboxObservabilitySummary {
  const capacity = view.capacity.summary
  return {
    hostsOnline: capacity.online,
    hostsTotal: capacity.hostCount,
    hostsOffline: capacity.offline,
    notReady: capacity.notReady,
    drained: capacity.drained,
    slotsUsed: capacity.slotsUsed,
    slotsTotal: capacity.slotsTotal,
    queueDepth: capacity.queueDepth,
    contractSkew: view.contracts.skewCount,
    contractUnknown: view.contracts.unknownCount,
    egressLagging: view.egress.laggingCount,
    egressUnknown: view.egress.unknownCount,
    buildSucceeded: view.buildAudit.summary.succeeded,
    buildFailed: view.buildAudit.summary.failed,
    buildRunning: view.buildAudit.summary.running,
    buildQueued: view.buildAudit.summary.queued,
  }
}

export interface SandboxObservabilitySummaryItem {
  key: string
  label: string
  value: string
  /** `true` 时页面用警示色（只看事实，不代表故障） */
  alert: boolean
}

/** 摘要条逐项文案（key / label / value 都由模型给，组件不拼字） */
export function observabilitySummaryItems(
  summary: SandboxObservabilitySummary,
  locale: Locale,
): SandboxObservabilitySummaryItem[] {
  const tr = (key: MessageKey, params?: Record<string, string | number>): string => translate(locale, key, params)
  return [
    {
      key: 'hosts',
      label: tr('sandboxObservability.summary.hosts'),
      value: `${summary.hostsOnline}/${summary.hostsTotal}`,
      alert: summary.hostsTotal > 0 && summary.hostsOffline > 0,
    },
    {
      key: 'notReady',
      label: tr('sandboxObservability.summary.notReady'),
      value: String(summary.notReady),
      alert: summary.notReady > 0,
    },
    {
      key: 'slots',
      label: tr('sandboxObservability.summary.slots'),
      value: capacityRatioText(summary.slotsUsed, summary.slotsTotal),
      alert: false,
    },
    {
      key: 'queue',
      label: tr('sandboxObservability.summary.queue'),
      value: String(summary.queueDepth),
      alert: summary.queueDepth > 0,
    },
    {
      key: 'contractSkew',
      label: tr('sandboxObservability.summary.contractSkew'),
      value: summary.contractUnknown > 0 ? `${summary.contractSkew} (${summary.contractUnknown})` : String(summary.contractSkew),
      alert: summary.contractSkew > 0,
    },
    {
      key: 'egressLagging',
      label: tr('sandboxObservability.summary.egressLagging'),
      value: summary.egressUnknown > 0 ? `${summary.egressLagging} (${summary.egressUnknown})` : String(summary.egressLagging),
      alert: summary.egressLagging > 0,
    },
    {
      key: 'buildSucceeded',
      label: tr('sandboxObservability.summary.buildSucceeded'),
      value: String(summary.buildSucceeded),
      alert: false,
    },
    {
      key: 'buildFailed',
      label: tr('sandboxObservability.summary.buildFailed'),
      value: String(summary.buildFailed),
      alert: summary.buildFailed > 0,
    },
  ]
}

const CONTRACT_VERDICT_KEY: Readonly<Record<SandboxContractSkewVerdict, MessageKey>> = {
  ok: 'sandboxObservability.verdict.ok',
  skew: 'sandboxObservability.verdict.skew',
  unknown: 'sandboxObservability.verdict.unknown',
}

export function contractSkewVerdictLabel(verdict: SandboxContractSkewVerdict, locale: Locale): string {
  return translate(locale, CONTRACT_VERDICT_KEY[verdict])
}

const EGRESS_VERDICT_KEY: Readonly<Record<SandboxEgressLagVerdict, MessageKey>> = {
  ok: 'sandboxObservability.verdict.ok',
  lagging: 'sandboxObservability.verdict.lagging',
  unknown: 'sandboxObservability.verdict.unknown',
}

export function egressLagVerdictLabel(verdict: SandboxEgressLagVerdict, locale: Locale): string {
  return translate(locale, EGRESS_VERDICT_KEY[verdict])
}

const CONTRACT_NAME_KEY: Readonly<Record<SandboxContractName, MessageKey>> = {
  agent: 'sandboxObservability.contractName.agent',
  sandboxSpec: 'sandboxObservability.contractName.sandboxSpec',
  hostApi: 'sandboxObservability.contractName.hostApi',
  buildApi: 'sandboxObservability.contractName.buildApi',
}

export function contractNameLabel(name: SandboxContractName, locale: Locale): string {
  return translate(locale, CONTRACT_NAME_KEY[name])
}

/** 契约版本一行（`agent 1 · sandboxSpec 1 · hostApi 8 · buildApi 2`） */
export function contractVersionsText(versions: SandboxContractVersions, locale: Locale): string {
  const separator = translate(locale, 'common.listSeparator')
  return SANDBOX_CONTRACT_NAMES.map((name) => {
    const value = name === 'agent' ? versions.agent.join('/') : String(versions[name])
    return `${contractNameLabel(name, locale)} ${value}`
  }).join(separator)
}

const BUILD_STATUS_KEY: Readonly<Record<SandboxBuildAuditStatus, MessageKey>> = {
  queued: 'sandboxObservability.buildStatus.queued',
  running: 'sandboxObservability.buildStatus.running',
  succeeded: 'sandboxObservability.buildStatus.succeeded',
  failed: 'sandboxObservability.buildStatus.failed',
  canceled: 'sandboxObservability.buildStatus.canceled',
}

export function buildAuditStatusLabel(status: SandboxBuildAuditStatus, locale: Locale): string {
  return translate(locale, BUILD_STATUS_KEY[status])
}

/** 阶段文案：已知阶段走 `label.buildPhase.*`；未知阶段原样显示（老任务可能留着旧阶段名） */
export function buildPhaseLabel(phase: string, locale: Locale): string {
  const key = (SANDBOX_BUILD_PHASE_KEY as Readonly<Record<string, MessageKey | undefined>>)[phase]
  return key === undefined ? phase : translate(locale, key)
}

const HOST_SIDECAR_STATUS_KEY: Readonly<Record<HostSidecarStatus, MessageKey>> = {
  running: 'label.hostSidecarStatus.running',
  stopped: 'label.hostSidecarStatus.stopped',
  missing: 'label.hostSidecarStatus.missing',
  stale: 'label.hostSidecarStatus.stale',
  unknown: 'label.hostSidecarStatus.unknown',
}

export function hostSidecarStatusLabel(status: HostSidecarStatus, locale: Locale): string {
  return translate(locale, HOST_SIDECAR_STATUS_KEY[status])
}

/** 耗时（毫秒）→ `1.2s` / `2m 3s`；`null` = 没有可计耗时的样本 */
export function buildDurationText(durationMs: number | null): string {
  if (durationMs === null) return ''
  const seconds = Math.round(durationMs / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`
}