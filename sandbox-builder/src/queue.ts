/**
 * builder 的构建队列（P1-25c-1；设计稿 §7.2 第 2~4 步 / §7.3「builder 串行或有限并发」）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 这个文件只做四件事，**不碰 docker / HTTP**
 * ─────────────────────────────────────────────────────────────────────
 *   ① **幂等**：同一个 `idempotencyKey` 只跑一个 job。键里已经含 `builderProfileDigest`，
 *      所以"同 profile 跨 builder 去重"在控制面靠同一把 Redis 锁；builder 这里只是最后一道
 *      "同一个键别重复烧一次构建"。不同 profile 的键不同 ⇒ 天然不复用（设计稿 §7.3）。
 *   ② **有限并发**：超过 `maxConcurrency` 的请求排队；`queued` 的 job 也能被取消。
 *   ③ **结局诚实**：`failed` / `canceled` 保留真实原因；超时与取消都走 `AbortSignal`（真正的
 *      `docker buildx` 会被终止，不会"页面取消了、构建机继续跑"）。
 *   ④ **快照 / 日志尾**：直接投影成 `shared#builderJobSnapshotSchema`，控制面写 `build_jobs` 时
 *      不需要再猜字段。
 *
 * ⚠️ **幂等键不重算**：这里只调用 `buildIdempotencyKey` 一次（由 server 的
 *   `builderRequestVerdict` 先核对过请求），队列按"键字符串"相等去重 —— 键的构造仍然只有
 *   `shared/src/buildApi.ts` 一处。
 *
 * ⚠️ **不持久化**：任务与完整日志由控制面 `build_jobs` + 对象存储负责（设计稿 §7.2 第 7 步：
 *   "builder 重启不丢"）。builder 重启后用它重新拉快照即可；本进程只保留最近一份内存态。
 */

import { randomUUID } from 'node:crypto'

import {
  BUILD_API_CONTRACT_VERSION,
  builderJobSnapshotSchema,
  builderPlatformCoverage,
  type BuilderBuildPhase,
  type BuilderBuildRequest,
  type BuilderBuildState,
  type BuilderJobSnapshot,
} from '@doubulea/shared'

/** 构建 runner 的输入（真实实现 = `docker.ts#runRuntimeBuild`；回归脚本注入内存实现） */
export interface BuildRunnerInput {
  buildId: string
  request: BuilderBuildRequest
  /** 本机真实覆盖的平台（= request.platforms ∩ capabilities.platforms） */
  coveredPlatforms: string[]
  /** 覆盖是否只是请求平台的子集（单平台 builder ⇒ `true`） */
  partial: boolean
  /** 推送到哪个 tag（仅人看；catalog 只认 digest） */
  tag: string
  signal: AbortSignal
  log: (line: string) => void
  /** 阶段 + 0..1 进度（只增不减由队列保证） */
  phase: (phase: BuilderBuildPhase, fraction: number, detail?: string) => void
}

export interface BuildRunnerResult {
  /** manifest list 的 **top digest** */
  digest: string
  /** 实际覆盖的平台（通常 = coveredPlatforms；runner 可如实缩窄） */
  platforms: string[]
  /** 只覆盖了请求平台的子集 */
  partial: boolean
}

export type BuildRunner = (input: BuildRunnerInput) => Promise<BuildRunnerResult>

interface JobCore {
  buildId: string
  idempotencyKey: string
  request: BuilderBuildRequest
  builderId: string
  tag: string
  coveredPlatforms: string[]
  state: BuilderBuildState
  phase: BuilderBuildPhase
  detail: string | null
  progress: number
  digest: string | null
  platforms: string[]
  partial: boolean
  error: string | null
  startedAt: number | null
  finishedAt: number | null
  logs: string[]
  cancelRequested: boolean
  controller: AbortController | undefined
  timer: NodeJS.Timeout | undefined
}

export interface BuilderQueueOptions {
  builderId: string
  maxConcurrency: number
  logMaxLines: number
  /** 本机如实支持的平台（`capabilities.platforms`） */
  supportedPlatforms: readonly string[]
  runner: BuildRunner
  /** 推 tag（`{runtimeRepo}:{...}`）；只给 docker，不参与判据 */
  tagFor: (input: { request: BuilderBuildRequest; coveredPlatforms: string[] }) => string
  /** 超时（毫秒；0 = 不超时） */
  timeoutMs?: number
  now?: () => number
  newBuildId?: () => string
}

export interface SubmitResult {
  snapshot: BuilderJobSnapshot
  /** `true` = 已有同键 job（队列没有再执行一次） */
  deduped: boolean
}

export class BuilderQueueError extends Error {
  readonly reason: 'platforms-uncovered' | 'unknown-job'

  constructor(reason: 'platforms-uncovered' | 'unknown-job', message: string) {
    super(message)
    this.name = 'BuilderQueueError'
    this.reason = reason
  }
}

export class BuilderQueue {
  private readonly options: BuilderQueueOptions
  private readonly now: () => number
  private readonly newBuildId: () => string
  private readonly jobs = new Map<string, JobCore>()
  private readonly byKey = new Map<string, string>()
  private readonly pending: string[] = []
  private readonly running = new Set<string>()
  private closed = false

  constructor(options: BuilderQueueOptions) {
    this.options = options
    this.now = options.now ?? Date.now
    this.newBuildId = options.newBuildId ?? (() => `bld_${randomUUID()}`)
  }

  /**
   * 入队（幂等）。
   *
   * 同键 job 只要**没失败**就复用：`queued` / `running` / `succeeded` 都返回同一份快照。
   * `failed` / `canceled` 允许重试（新的 buildId，但删掉旧键映射 —— 否则一次网络抖动会
   * 让这个变体永远无法再次构建）。
   */
  submit(request: BuilderBuildRequest): SubmitResult {
    if (this.closed) throw new BuilderQueueError('unknown-job', 'builder 正在关闭：拒绝新构建')

    const dedupedId = this.byKey.get(request.idempotencyKey)
    if (dedupedId !== undefined) {
      const existing = this.jobs.get(dedupedId)
      if (existing !== undefined && existing.state !== 'failed' && existing.state !== 'canceled') {
        return { snapshot: this.snapshotOf(existing), deduped: true }
      }
      this.byKey.delete(request.idempotencyKey)
    }

    const coverage = builderPlatformCoverage({ requested: request.platforms, supported: this.options.supportedPlatforms })
    if (coverage.covered.length === 0) {
      throw new BuilderQueueError(
        'platforms-uncovered',
        `本 builder 只支持 ${this.options.supportedPlatforms.join(', ')}，请求平台 ${request.platforms.join(', ')} 一个都覆盖不了`,
      )
    }

    const buildId = this.newBuildId()
    const job: JobCore = {
      buildId,
      idempotencyKey: request.idempotencyKey,
      request,
      builderId: this.options.builderId,
      tag: this.options.tagFor({ request, coveredPlatforms: coverage.covered }),
      coveredPlatforms: coverage.covered,
      state: 'queued',
      phase: 'queued',
      detail: coverage.partial ? `partial：未覆盖 ${coverage.missing.join(', ')}` : null,
      progress: 0,
      digest: null,
      platforms: [],
      partial: coverage.partial,
      error: null,
      startedAt: null,
      finishedAt: null,
      logs: [],
      cancelRequested: false,
      controller: undefined,
      timer: undefined,
    }
    this.jobs.set(buildId, job)
    this.byKey.set(request.idempotencyKey, buildId)
    this.pending.push(buildId)
    this.appendLog(job, `queued ${request.variant}（key=${request.idempotencyKey}）`)
    void this.pump()
    return { snapshot: this.snapshotOf(job), deduped: false }
  }

  /** 快照（未知 id ⇒ `BuilderQueueError('unknown-job')`） */
  snapshot(buildId: string): BuilderJobSnapshot {
    return this.snapshotOf(this.requireJob(buildId))
  }

  /**
   * 日志尾（从 `since` 行之后开始）。`follow` 交给 server：它按返回的 `next` 轮询本方法。
   * 返回的 `lines` **不含行号**，`next` 是下一次应传的 `since`。
   */
  logs(buildId: string, since = 0): { lines: string[]; next: number; running: boolean } {
    const job = this.requireJob(buildId)
    const start = Math.max(0, Math.min(job.logs.length, Math.trunc(since)))
    return { lines: job.logs.slice(start), next: job.logs.length, running: job.state === 'queued' || job.state === 'running' }
  }

  /** 取消（幂等；已结束的 job 回 `{canceled:false}`） */
  cancel(buildId: string): { canceled: boolean; snapshot: BuilderJobSnapshot } {
    const job = this.requireJob(buildId)
    if (job.state === 'queued') {
      job.cancelRequested = true
      const index = this.pending.indexOf(buildId)
      if (index >= 0) this.pending.splice(index, 1)
      job.state = 'canceled'
      job.phase = 'done'
      job.finishedAt = this.now()
      job.detail = '在排队时被取消'
      this.appendLog(job, 'canceled（排队中）')
      this.byKey.delete(job.idempotencyKey)
      return { canceled: true, snapshot: this.snapshotOf(job) }
    }
    if (job.state === 'running') {
      job.cancelRequested = true
      job.controller?.abort(new BuildCanceledError())
      this.appendLog(job, 'cancel requested')
      return { canceled: true, snapshot: this.snapshotOf(job) }
    }
    return { canceled: false, snapshot: this.snapshotOf(job) }
  }

  /** 队列统计（`capabilities` 用） */
  stats(): { running: number; queued: number } {
    return { running: this.running.size, queued: this.pending.length }
  }

  /** 当前内存里的 job 数（回归 / 排障） */
  get size(): number {
    return this.jobs.size
  }

  /** 关闭：取消在跑的（等它们的 abort 落定，最多 `graceMs`） */
  async close(graceMs = 1_000): Promise<void> {
    this.closed = true
    const runningIds = [...this.running]
    for (const buildId of [...this.pending]) this.cancel(buildId)
    for (const buildId of runningIds) this.cancel(buildId)
    const deadline = this.now() + graceMs
    while (this.running.size > 0 && this.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10))
    }
  }

  // ───────────────────────────── 内部 ─────────────────────────────

  private async pump(): Promise<void> {
    if (this.closed) return
    while (this.running.size < this.options.maxConcurrency && this.pending.length > 0) {
      const buildId = this.pending.shift()
      if (buildId === undefined) return
      const job = this.jobs.get(buildId)
      if (job === undefined || job.state !== 'queued') continue
      void this.run(job)
    }
  }

  private async run(job: JobCore): Promise<void> {
    job.state = 'running'
    job.phase = 'preparing'
    job.startedAt = this.now()
    job.detail = null
    this.running.add(job.buildId)
    this.appendLog(job, `start ${job.request.variant}（平台 ${job.coveredPlatforms.join(', ')}${job.partial ? '；partial' : ''}）`)

    const controller = new AbortController()
    job.controller = controller
    const timeoutMs = this.options.timeoutMs ?? 0
    if (timeoutMs > 0) {
      job.timer = setTimeout(() => controller.abort(new BuildTimeoutError()), timeoutMs)
      job.timer.unref?.()
    }

    try {
      const result = await Promise.race([
        this.options.runner({
          buildId: job.buildId,
          request: job.request,
          coveredPlatforms: job.coveredPlatforms,
          partial: job.partial,
          tag: job.tag,
          signal: controller.signal,
          log: (line) => this.appendLog(job, line),
          phase: (phase, fraction, detail) => this.setPhase(job, phase, fraction, detail),
        }),
        rejectionOnAbort(controller.signal),
      ])
      if (job.state !== 'running') return
      job.state = 'succeeded'
      job.phase = 'done'
      job.progress = 1
      job.digest = result.digest
      job.platforms = result.platforms
      job.partial = result.partial
      job.detail = result.partial ? 'partial：只覆盖请求平台的一部分' : null
      job.finishedAt = this.now()
      this.appendLog(job, `succeeded ${result.digest}（${result.platforms.join(', ')}${result.partial ? '；partial' : ''}）`)
      // 成功的 job 保留键映射：同键重放直接回这份结果
    } catch (error) {
      if (job.state !== 'running') return
      const timedOut = error instanceof BuildTimeoutError || isAbortReason(error, controller.signal) === 'timeout'
      const canceled = job.cancelRequested || error instanceof BuildCanceledError || isAbortReason(error, controller.signal) === 'canceled'
      job.state = canceled ? 'canceled' : 'failed'
      job.phase = 'done'
      job.finishedAt = this.now()
      job.error = canceled ? null : error instanceof Error ? error.message : String(error)
      job.detail = canceled ? '构建被取消' : timedOut ? `构建超时（${String(timeoutMs)}ms）` : job.error
      this.appendLog(job, canceled ? 'canceled' : `failed: ${job.detail ?? 'unknown'}`)
      this.byKey.delete(job.idempotencyKey)
    } finally {
      if (job.timer !== undefined) clearTimeout(job.timer)
      job.timer = undefined
      job.controller = undefined
      this.running.delete(job.buildId)
      void this.pump()
    }
  }

  private setPhase(job: JobCore, phase: BuilderBuildPhase, fraction: number, detail?: string): void {
    if (job.state !== 'running') return
    job.phase = phase
    // 进度只增不减（设计稿 §7.2：观感字段；倒退会让页面看起来"重新开始"）
    job.progress = Math.max(job.progress, Math.max(0, Math.min(1, Number.isFinite(fraction) ? fraction : job.progress)))
    if (detail !== undefined) job.detail = detail
  }

  private appendLog(job: JobCore, line: string): void {
    const text = line.replace(/\r$/u, '')
    if (this.options.logMaxLines > 0 && job.logs.length >= this.options.logMaxLines) {
      job.logs.splice(0, job.logs.length - this.options.logMaxLines + 1)
    }
    job.logs.push(text)
  }

  private requireJob(buildId: string): JobCore {
    const job = this.jobs.get(buildId)
    if (job === undefined) throw new BuilderQueueError('unknown-job', `没有这个构建任务：${buildId}`)
    return job
  }

  private snapshotOf(job: JobCore): BuilderJobSnapshot {
    return builderJobSnapshotSchema.parse({
      contractVersion: BUILD_API_CONTRACT_VERSION,
      buildId: job.buildId,
      idempotencyKey: job.idempotencyKey,
      builderId: job.builderId,
      variant: job.request.variant,
      state: job.state,
      phase: job.phase,
      detail: job.detail,
      progress: job.progress,
      logTail: job.logs.slice(-20).join('\n'),
      digest: job.digest,
      platforms: job.platforms,
      partial: job.partial,
      error: job.error,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
    })
  }
}

export class BuildCanceledError extends Error {
  constructor() {
    super('build canceled')
    this.name = 'BuildCanceledError'
  }
}

export class BuildTimeoutError extends Error {
  constructor() {
    super('build timeout')
    this.name = 'BuildTimeoutError'
  }
}

function rejectionOnAbort(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new BuildCanceledError())
      return
    }
    signal.addEventListener(
      'abort',
      () => reject(signal.reason instanceof Error ? signal.reason : new BuildCanceledError()),
      { once: true },
    )
  })
}

function isAbortReason(error: unknown, signal: AbortSignal): 'canceled' | 'timeout' | undefined {
  if (signal.reason instanceof BuildTimeoutError) return 'timeout'
  if (signal.reason instanceof BuildCanceledError) return 'canceled'
  if (error instanceof BuildTimeoutError) return 'timeout'
  if (error instanceof BuildCanceledError) return 'canceled'
  return undefined
}