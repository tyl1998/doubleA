/**
 * 双工 attach + 流式 exec（P1-25b-4；设计稿 §3.3「attach 是双工 stdin/stdout/stderr」、§4「锁到期/接管后
 * 旧 owner 的 attach 必须被拒绝；attach 断线由 owner 重连续接」、§十二「网络分区与重连续接必须定义」）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么这里是 CLI + 原始流直通，而不是 dockerode
 * ─────────────────────────────────────────────────────────────────────
 *   ① `sandbox-host` **不引 dockerode**（b-2 / b-3 的同一纪律：host 只装着 docker CLI）；
 *   ② `docker attach` / `docker exec` 的**进程本身**就是这条流：它的 stdin 是我们的上行、它的
 *      stdout / stderr 是容器的下行。**CLI 已经解过 8 字节头**（`Tty:false` 时 API 是复用的，
 *      但 CLI 在转发到自己的 stdout/stderr 前会 demux）⇒ 我们这里看到的是**原始字节**，
 *      不能再解一次。于是"取消 / 半关闭 / 退出码"全都不必再发明一套协议 —— 见下面三条推论。
 *
 * ─────────────────────────────────────────────────────────────────────
 * ★ 三条推论（每一条都对应一个"不这样写就挂死"的场景）
 * ─────────────────────────────────────────────────────────────────────
 *   1. **半关闭 = 关 docker CLI 的 stdin**：CLI 收到 EOF 才去关容器的 stdin；而 CLI 自己继续跑着
 *      把容器剩余的 stdout/stderr 转出来 ⇒ `exit` 帧与退出码都还在（下行不被上行拖死）。
 *      反过来，`cancel` 是**连输出一起断**（拆 CLI 进程），两者刻意分开。
 *      （试过用 `sleep` 兄弟进程共享 stdout 管道来"精细关 stdin"：`spawn` 的 stdio 只能是
 *      pipe/fd/ignore，无法让两个子进程写同一个 pipe —— 见 `spawnStdioProcess` 的注释。）
 *   2. **完成信号只看"流结束"，不看退出码**：被取消 / 被 SIGKILL 时 docker CLI 的退出码无意义；
 *      而**正常结束时** docker 会把容器主进程的退出码当作自己的退出码 ⇒ 直接用它（`exit` 帧）。
 *      若在正常结束时再补一刀 SIGKILL，那个退出码就丢了（会变成 137）。
 *   3. **背压**：`child.stdout` 的上限是 `highWaterMark`；写端不 `await` drain 就会把整段输出堆在
 *      我们进程内存里。⇒ {@link DockerAttachConnection#writeFrame} 是 async 的，写满就等。
 *
 * ⚠️ 本文件**不含路由 / 鉴权 / fencing 表**（那些在 `server.ts` 的 attach 会话表里）；它只回答
 *   "怎么把一条连接变成一对可读可写的流，以及怎么把它干净地收掉"。
 */

import { spawn, type ChildProcess, type StdioOptions } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'

import {
  hostAttachFencingVerdict,
  hostAttachFrameSchema,
  hostExecFrameSchema,
  type HostAttachFrame,
  type HostExecFrame,
} from '@doubulea/shared'

/** 单帧 base64 载荷的原始字节上限（超过就拆成多帧；与 `pi` 单条记录 8MB 的量级一致） */
export const ATTACH_CHUNK_BYTES = 256 * 1024

/** 一条下行的原始字节分片（CLI 已解复用，见文件头 ②） */
interface StreamChunk {
  stream: 'stdout' | 'stderr'
  data: Buffer
}

/** 打开失败的原因（直接进 `rejected.reason` 的候选） */
export type AttachOpenFailureReason = 'unknown-container' | 'stopped' | 'docker-unavailable' | 'docker-failed'

export type AttachOpenResult = { ok: true; connection: DockerAttachConnection } | { ok: false; reason: AttachOpenFailureReason; detail: string }

/** 连接要吐的帧（`ready` 之外；`ready` 由 `openDockerAttach` 在构造**之前**发出） */
export type AttachEmit = 'data' | 'exit' | 'rejected'

export interface AttachConnectionOptions {
  dockerBin?: string
  env?: NodeJS.ProcessEnv
  /** 容器主进程退出后，docker CLI 进程迟迟不退 ⇒ 兜底 SIGKILL 的宽限（毫秒） */
  killGraceMs?: number
  /** 单帧载荷上限（字节；超过拆帧） */
  chunkBytes?: number
  /** 注入 spawn（回归脚本用内存实现） */
  spawnProcess?: SpawnProcess
  /**
   * 下行帧的出口（`server.ts` 收到就写进 HTTP 响应）。
   *
   * ⚠️ `ready` **不会**经由这里发（它在连接建立之前就发了，见 `openDockerAttach`）——
   *   否则 `onFrame` 一挂上就会被 docker 的第一块输出抢先，`ready` 排到 `data` 后面，
   *   控制面按"第一帧必须是 ready"解析就会错位。
   */
  onFrame: (frame: HostAttachFrame) => void
  /** 连接结束（一次）—— `server.ts` 用它清理会话表 */
  onClose?: (info: { exitCode: number | null; signal: string | null; cancelled: string | null; error: string | null }) => void
}

/** 子进程的 `stdio` 约定（同一份形状：真实现直接喂给 `spawn`，回归脚本用它造内存流） */
export interface STDIOChildProcess {
  stdin: {
    write: (chunk: Buffer, callback?: (error?: Error | null) => void) => boolean
    end: () => unknown
    on: (event: string, listener: (...args: never[]) => void) => unknown
  } | null
  stdout: {
    on: (event: string, listener: (chunk: Buffer | string) => void) => unknown
  } | null
  stderr: {
    on: (event: string, listener: (chunk: Buffer | string) => void) => unknown
  } | null
  on: (event: string, listener: (...args: unknown[]) => void) => unknown
  kill: (signal?: NodeJS.Signals) => boolean
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
}

/**
 * 被 `kill()` 置为 true 的 sleep 句柄：它的 `close` 事件**必须**继续走到 `kill()` 里的"立刻收尾"分支
 * （见那里的注释）—— 用 `unref()` 而不是"提前 finish"。
 */
export const EXEC_KILL_SETTLE_MS = 500

/** spawn 的最小形状（只取本文件用到的部分；回归脚本给内存实现） */
export type SpawnProcess = (
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; stdio: StdioOptions },
) => STDIOChildProcess

/**
 * 真实现的适配：`ChildProcess` 的结构与 {@link STDIOChildProcess} 一致，但 `on()` 的重载签名
 * 比这里窄（这里只要"按事件名注册"），所以显式转一次 —— 不做 `any` 逃逸。
 */
function adapt(child: ChildProcess): STDIOChildProcess {
  return child as unknown as STDIOChildProcess
}

const DEFAULT_KILL_GRACE_MS = 5_000

/**
 * 一条 attach 连接（**已经是内存里的对象**：`openDockerAttach` 成功之后才存在）。
 *
 * 上行：{@link sendInput} / {@link closeStdin} / {@link cancel}
 * 下行：构造时给的 `onFrame`
 */
export class DockerAttachConnection {
  readonly containerId: string
  #child: STDIOChildProcess
  #decoder = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') }
  #options: AttachConnectionOptions
  #closed = false
  #cancelReason: string | null = null
  #stdinClosed = false
  /** 上一次「写满」的等待（背压：同一时刻只有一条写者，所以一份就够） */
  #drainWaiters: (() => void)[] = []
  /** 上行队列（帧串行：一帧 base64 可到 256KB，并发写会让 CLI 的 stdin 交错） */
  #writeChain: Promise<boolean> = Promise.resolve(true)

  constructor(input: { containerId: string; child: STDIOChildProcess; options: AttachConnectionOptions }) {
    this.containerId = input.containerId
    this.#child = input.child
    this.#options = input.options
    this.#wire()
  }

  get closed(): boolean {
    return this.#closed
  }

  get cancelled(): string | null {
    return this.#cancelReason
  }

  get stdinClosed(): boolean {
    return this.#stdinClosed
  }

  /**
   * 写一帧上行的 `input`（base64 → 原始字节 → docker CLI 的 stdin）。
   *
   * 返回值 = "这条帧是否真的交出去了"。写满时**等 drain**（背压，见文件头推论 3）；连接已关 ⇒
   * 返回 `false` 而不抛（控制面抢先写一条到已断的连接是常态，不该把服务打挂）。
   *
   * ★ 帧**串行**：同一时刻只允许一个写者在 CLI 的 stdin 上（大帧的字节交错会让引擎看到半条 JSON）。
   */
  writeFrame(frame: { data: string }): Promise<boolean> {
    const next = this.#writeChain.then(async () => this.#writeOne(frame.data), async () => false)
    this.#writeChain = next
    return next
  }

  async #writeOne(base64: string): Promise<boolean> {
    // 半关闭**之后** docker CLI 会很快关掉容器 stdin ⇒ 再写就是 `EPIPE`。直接拒绝（不静默丢字节：
    //   调用方拿到 `false`，控制面据此知道"这一帧没送到"）。
    if (this.#closed || this.#stdinClosed) return false
    const bytes = Buffer.from(base64, 'base64')
    if (bytes.length === 0) return true
    const stdin = this.#child.stdin
    if (stdin === null) return false
    return await new Promise<boolean>((resolve) => {
      try {
        const flushed = stdin.write(bytes, (error?: Error | null) => {
          if (error !== undefined && error !== null) resolve(false)
        })
        if (flushed) {
          resolve(true)
          return
        }
        this.#drainWaiters.push(() => resolve(true))
      } catch {
        resolve(false)
      }
    })
  }

  /**
   * `close-stdin`：本连接的上行到此为止（容器主进程收到 EOF，**下行继续读**，直到它自己退出）。
   *
   * ⚠️ 这只关 **docker CLI 的 stdin**：CLI 收到 EOF 才会去关容器的 stdin；它自己继续跑着把容器的
   *   剩余输出转出来，因此 `exit` 帧与退出码都还在。别把它和 {@link destroy} 混为一谈 ——
   *   后者是"这一轮不要了"（连输出一起断）。
   */
  closeStdin(): void {
    if (this.#stdinClosed) return
    this.#stdinClosed = true
    try {
      this.#child.stdin?.end()
    } catch {
      // 已经断了 ⇒ 目标状态已达成
    }
    // ★ 半关闭之后**这条连接不再复用**：docker CLI 的 stdin 只是转发器，容器主进程在退出前
    //   "快速写一段、再等输入"的时序下，CLI 的退出可能比分帧完成更早 ⇒ 再写只是徒增 `EPIPE`。
    //   收尾交给 `onClose`（`exit` 帧或正常关闭），这里只保证"不再往它嘴里塞字节"。
  }

  /**
   * `cancel`：结束这一轮。
   *
   * 只拆**本连接**（`docker attach` 进程），容器与引擎由控制面决定（复用容器是常态，
   * 与 v1 `detach()` 的语义一致）；静默（不补 `exit` 帧，由 `server.ts` 发一条 `rejected` 之外的收尾）。
   */
  cancel(reason: string): void {
    this.#cancelReason = reason
    this.#teardown()
  }

  /** 幂等关闭（进程退出 / HTTP 连接断开 / 服务关闭都走它） */
  destroy(): void {
    this.#teardown()
  }

  // ───────────────────────────── 内部 ─────────────────────────────

  #wire(): void {
    const child = this.#child
    const buffered: StreamChunk[] = []
    let finished = false
    const flush = (): void => {
      while (buffered.length > 0) {
        const chunk = buffered.shift()
        if (chunk === undefined) return
        const text = this.#decoder[chunk.stream].write(chunk.data)
        if (text !== '') this.#emit({ kind: 'data', stream: chunk.stream, data: Buffer.from(text, 'utf8').toString('base64') })
      }
    }
    const drainWaiters = (): void => {
      const waiters = this.#drainWaiters
      this.#drainWaiters = []
      for (const waiter of waiters) waiter()
    }

    /**
     * CLI 的 stdout / stderr **已经是原始字节**（见文件头 ②）⇒ 直接切块，**不再解 8 字节头**。
     * 每一块按 `chunkBytes` 拆分后进 `buffered`，由 `flush()` 统一按流解码 / 发帧。
     */
    const pushRaw = (stream: 'stdout' | 'stderr', bytes: Buffer): void => {
      const limit = this.#options.chunkBytes ?? ATTACH_CHUNK_BYTES
      for (let offset = 0; offset < bytes.length; offset += limit) {
        buffered.push({ stream, data: bytes.subarray(offset, offset + limit) })
      }
      flush()
    }

    child.stdout?.on('data', (raw: Buffer | string) => {
      if (this.#closed) return
      pushRaw('stdout', typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw)
    })
    // 容器的 stderr 经 docker CLI 自己的 stderr 转出来（与 stdout 分开，不能并进同一条流）
    child.stderr?.on('data', (raw: Buffer | string) => {
      if (this.#closed) return
      pushRaw('stderr', typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw)
    })
    child.stdout?.on('drain', drainWaiters)
    child.stdin?.on('error', () => {
      // `EPIPE`：docker CLI 已经走了 —— 下行那边会收到 'close'，这里不再重复上报
    })
    child.stdout?.on('error', () => undefined)
    child.stderr?.on('error', () => undefined)

    // ⚠️ **完成信号只有这一个**（文件头推论 2）：docker CLI 的 stdout 结束 = 容器主进程的 stdout 结束。
    const onGone = (code: number | null, signal: string | null): void => {
      if (finished) return
      finished = true
      for (const stream of ['stdout', 'stderr'] as const) {
        const tail = this.#decoder[stream].end()
        if (tail !== '') this.#emit({ kind: 'data', stream, data: Buffer.from(tail, 'utf8').toString('base64') })
      }
      const cancelled = this.#cancelReason
      if (!this.#closed) {
        // 正常结束 ⇒ 退出码有意义（docker attach 把容器主进程的退出码当作自己的）；被取消 ⇒ 不报假退出码
        if (cancelled === null) this.#emit({ kind: 'exit', exitCode: code, signal })
        this.#closed = true
      }
      this.#teardown()
      this.#options.onClose?.({ exitCode: code, signal, cancelled, error: null })
    }
    child.on('close', (...args) => {
      const [code, signal] = args as [number | null, string | null]
      onGone(code, signal)
    })
    child.on('error', (...args) => {
      if (finished) return
      finished = true
      this.#closed = true
      this.#teardown()
      const error = args[0]
      this.#options.onClose?.({ exitCode: null, signal: null, cancelled: this.#cancelReason, error: error instanceof Error ? error.message : String(error) })
    })
  }

  #emit(frame: HostAttachFrame): void {
    try {
      this.#options.onFrame(frame)
    } catch {
      // 下游（HTTP 响应）已断 —— 不再往它身上写；连接的收尾由 `onClose` 负责
    }
  }

  #teardown(): void {
    for (const waiter of this.#drainWaiters) waiter()
    this.#drainWaiters = []
    const child = this.#child
    if (child.exitCode === null && child.signalCode === null) {
      // 先给 docker CLI 一个正常收尾的机会；宽限后再 SIGKILL（卡住的 CLI 会一直占着一条连接槽）
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }, this.#options.killGraceMs ?? DEFAULT_KILL_GRACE_MS)
      timer.unref?.()
      try {
        child.kill('SIGTERM')
      } catch {
        // 已经没了
      }
    }
  }
}

/**
 * 开一条 attach（`docker attach --sig-proxy=false <cid>`）。
 *
 * 先 `inspect` 判存在 / 在跑：**404 与"停着"是 business 答案**，不该让控制面靠一次 attach 失败去猜。
 * （`rejected.reason` 的 `unknown-container` / `stopped` 就来自这里。）
 */
export async function openDockerAttach(input: {
  containerId: string
  inspect: (containerId: string) => Promise<{ exists: boolean; running: boolean; detail?: string }>
  options: AttachConnectionOptions
}): Promise<AttachOpenResult> {
  const inspected = await input.inspect(input.containerId)
  if (!inspected.exists) return { ok: false, reason: 'unknown-container', detail: input.containerId }
  if (!inspected.running) return { ok: false, reason: 'stopped', detail: inspected.detail ?? '容器不在 running 状态（先 start 再 attach）' }

  // `--sig-proxy=false`：容器主进程不该被我们这边的信号带走（用户取消只拆连接，容器留给下一轮复用）
  const spawned = spawnStdioProcess({
    command: input.options.dockerBin ?? 'docker',
    args: ['attach', '--sig-proxy=false', input.containerId],
    ...(input.options.env === undefined ? {} : { env: input.options.env }),
    ...(input.options.spawnProcess === undefined ? {} : { spawnProcess: input.options.spawnProcess }),
  })
  if (!spawned.ok) return { ok: false, reason: 'docker-unavailable', detail: spawned.detail }
  const connection = new DockerAttachConnection({
    containerId: input.containerId,
    child: spawned.child,
    options: input.options,
  })
  input.options.onFrame(hostAttachFrameSchema.parse({ kind: 'ready', containerId: input.containerId }))
  return { ok: true, connection }
}

// ═════════════════════════════ attach 会话表（lease + fencing） ═════════════════════════════

/** 会话表对连接的全部要求（`DockerAttachConnection` 与回归脚本的假连接都满足它） */
export interface AttachedConnection {
  writeFrame: (frame: { data: string }) => Promise<boolean>
  closeStdin: () => void
  cancel: (reason: string) => void
  destroy: () => void
}

export interface AttachHolder {
  containerId: string
  leaseId: string
  fencingToken: number
  openedAt: number
  /**
   * 真连上之后才有值（`admit` 与"docker attach 成功"之间还有一次 docker 往返）。
   * 期间被更高 token 顶掉 ⇒ 新连接起来后自己发现"已不是当前代"，立刻退位。
   *
   * ⚠️ 用**结构类型**而不是 `DockerAttachConnection`：这条表只关心"能写 / 能关 / 能取消"，
   *   回归脚本的假连接因此不需要实现整条 docker 依赖。
   */
  connection?: AttachedConnection
}

export type AttachAdmission =
  | { ok: true; holder: AttachHolder; superseded: AttachHolder | undefined }
  | { ok: false; reason: 'fencing-stale' }

/**
 * 本进程的 attach 会话表（**一个 host 进程一份**；`server.ts` 建，测试直接 new）。
 *
 * 判据（与 `shared#hostAttachFencingVerdict` 同一口径）：
 *   · 新 lease ⇒ 接受；
 *   · 同一 lease 的新 token **严格更大** ⇒ 接受，并把旧的那一代标成 `superseded`
 *     （§4「attach 断线由 owner 重连续接」：控制面用更大的 token 重连，旧连接退位）；
 *   · 同一 lease 的 token **≤ 已接受的最高值** ⇒ `fencing-stale`（锁已过期/被接管，旧 owner 复活）。
 *
 * ⚠️ 只按 `containerId` 记账：同一个容器同时只允许**一个**活跃连接（两个读者会互相吃掉对方的字节，
 *   两条写者会把帧交错）。这与 v1「进程内一个会话一条桥」是同一个理由。
 */
export class AttachSessionRegistry {
  #byContainer = new Map<string, AttachHolder>()
  #highest = new Map<string, number>()

  /**
   * 准入判断（**不做 IO**：调用方先判完再 `docker attach`，避免"先连上再被拒"里那段白连）。
   *
   * 被接受时：旧的那一代（若有）交给调用方去 `cancel('superseded')` —— 本类不直接拆连接，
   * 这样"谁被顶掉"这件事在日志里有一行明确的来源。
   */
  admit(input: { containerId: string; leaseId: string; fencingToken: number; now: number }): AttachAdmission {
    const verdict = hostAttachFencingVerdict({ accepted: this.#highest, leaseId: input.leaseId, fencingToken: input.fencingToken })
    if (verdict !== 'accept') return { ok: false, reason: verdict }
    const previous = this.#byContainer.get(input.containerId)
    const holder: AttachHolder = {
      containerId: input.containerId,
      leaseId: input.leaseId,
      fencingToken: input.fencingToken,
      openedAt: input.now,
    }
    this.#highest.set(input.leaseId, Math.max(this.#highest.get(input.leaseId) ?? 0, input.fencingToken))
    this.#byContainer.set(input.containerId, holder)
    return { ok: true, holder, superseded: previous }
  }

  /**
   * attach 成功之后把连接绑上去。
   *
   * @returns `false` = bind 之前已被更高 token 顶掉 ⇒ 调用方必须立刻 `cancel('superseded')`
   */
  bind(holder: AttachHolder, connection: AttachedConnection): boolean {
    if (this.#byContainer.get(holder.containerId) !== holder) return false
    holder.connection = connection
    return true
  }

  /** 连接结束：只有**当前这一代**才清表（旧的退位连接不该把新连接从表里抹掉） */
  release(holder: AttachHolder): void {
    if (this.#byContainer.get(holder.containerId) === holder) this.#byContainer.delete(holder.containerId)
  }

  /** 某容器当前的持有者（观测 / 回归断言用） */
  current(containerId: string): AttachHolder | undefined {
    return this.#byContainer.get(containerId)
  }

  /** 某 lease 上已接受的最高 fencing（回归断言用） */
  highestOf(leaseId: string): number {
    return this.#highest.get(leaseId) ?? 0
  }

  /** 拆掉全部连接（服务关闭 / drain） */
  closeAll(reason: string): void {
    for (const holder of [...this.#byContainer.values()]) holder.connection?.cancel(reason)
    this.#byContainer.clear()
  }

  get size(): number {
    return this.#byContainer.size
  }
}

// ═════════════════════════════ exec（流式） ═════════════════════════════

export interface ExecOptions {
  containerId: string
  argv: readonly string[]
  cwd?: string
  env?: Record<string, string>
  user?: string
  timeoutMs: number
  dockerBin?: string
  processEnv?: NodeJS.ProcessEnv
  spawnProcess?: SpawnProcess
  onFrame: (frame: HostExecFrame) => void
}

/** `docker exec` 的结局（被取消 / 超时 ⇒ `exitCode` 为 `null`：那是我们杀掉它的结果） */
export interface DockerExecResult {
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  cancelled: string | null
}

export interface DockerExecHandle {
  /** 取消（SIGTERM → 宽限 SIGKILL）；`cancel` 是"谁取消了"，会进日志 / 返回值 */
  cancel(reason: string): void
  readonly done: Promise<DockerExecResult>
}

/**
 * 流式 `docker exec`（§3.3「stdout/stderr 流式、exitCode、timeout、可取消」）。
 *
 * ⚠️ 只用于**非主进程命令**（探活 / 附件落盘 / 记忆文档 / git scan）。**不要用它跑 pi**
 *   —— 那会在容器里造出第二个引擎（§3.3 的注）。
 *
 * ⚠️ `--workdir` / `-u` / `-e` 的取值**不进 shell**（CLI 的 argv 形态，同 `spec.ts` 的纪律）。
 */
export function runDockerExec(options: ExecOptions): DockerExecHandle {
  const args = ['exec']
  if (options.cwd !== undefined) args.push('--workdir', options.cwd)
  if (options.user !== undefined) args.push('-u', options.user)
  for (const [key, value] of Object.entries(options.env ?? {})) args.push('-e', `${key}=${value}`)
  args.push(options.containerId, ...options.argv)

  let cancelReason: string | null = null
  let timedOut = false
  let settled = false
  let resolveDone: (value: DockerExecResult) => void = () => undefined
  const done = new Promise<DockerExecResult>((resolve) => {
    resolveDone = resolve
  })

  const spawned = spawnStdioProcess({
    command: options.dockerBin ?? 'docker',
    args,
    ...(options.processEnv === undefined ? {} : { env: options.processEnv }),
    ...(options.spawnProcess === undefined ? {} : { spawnProcess: options.spawnProcess }),
  })
  if (!spawned.ok) {
    options.onFrame(hostExecFrameSchema.parse({ kind: 'exit', exitCode: null, signal: null, timedOut: false }))
    resolveDone({ exitCode: null, signal: null, timedOut: false, cancelled: null })
    return { cancel: () => undefined, done }
  }

  const child = spawned.child
  const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') }
  const emitChunk = (stream: 'stdout' | 'stderr', data: Buffer): void => {
    const text = decoders[stream].write(data)
    if (text === '') return
    options.onFrame(hostExecFrameSchema.parse({ kind: stream, data: text }))
  }

  /**
   * 杀掉容器里的命令。
   *
   * ⚠️ 真 `docker exec` 被 SIGTERM 时**自己**也会以信号退出（→ `close`），但**容器的进程**可能没跟着退
   *   （exec CLI 只是转发）。所以"取消 / 超时"的结论**不能等 `close`**：等 `EXEC_KILL_SETTLE_MS` 之后
   *   还没结束 ⇒ 直接按"已取消"收尾，并在此之后 SIGKILL 兜底（防止 CLI 卡在容器里的进程上）。
   */
  const kill = (): void => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const hard = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }, EXEC_KILL_SETTLE_MS * 4)
    hard.unref?.()
    const settle = setTimeout(() => {
      // 容器里的进程没跟着退 ⇒ 我们这边的结论已经确定了（`timedOut` / `cancelled`），别再等它
      finish(child.exitCode, child.signalCode)
    }, EXEC_KILL_SETTLE_MS)
    settle.unref?.()
    child.kill('SIGTERM')
  }

  child.stdout?.on('data', (raw: Buffer | string) => {
    // ⚠️ docker CLI 已经把 8 字节头解掉了（文件头 ②）⇒ 这里只能按原始字节转发；
    //    再解一次会把 `DIR` / `MISSING` 这类短输出整个吞掉（P1-25 实测：Skill 挂载探针恒 MISSING）。
    emitChunk('stdout', typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw)
  })
  child.stderr?.on('data', (raw: Buffer | string) => {
    // `docker exec` 自己的报错（`No such container` / `OCI runtime exec failed`）也在这条流上
    const bytes = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw
    emitChunk('stderr', bytes)
  })
  child.on('error', (...args) => {
    const error = args[0]
    emitChunk('stderr', Buffer.from(`${error instanceof Error ? error.message : String(error)}\n`, 'utf8'))
  })

  const finish = (code: number | null, signal: string | null): void => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    for (const stream of ['stdout', 'stderr'] as const) {
      const tail = decoders[stream].end()
      if (tail !== '') options.onFrame(hostExecFrameSchema.parse({ kind: stream, data: tail }))
    }
    // 被取消 / 超时 ⇒ 退出码已无意义（那是我们杀掉它的结果），如实回 `null` + `timedOut`
    const usable = cancelReason === null && !timedOut
    options.onFrame(hostExecFrameSchema.parse({ kind: 'exit', exitCode: usable ? code : null, signal, timedOut }))
    resolveDone({ exitCode: usable ? code : null, signal, timedOut, cancelled: cancelReason })
  }

  child.on('close', (...args) => {
    const [code, signal] = args as [number | null, string | null]
    finish(code, signal)
  })

  const timer = setTimeout(() => {
    timedOut = true
    kill()
  }, options.timeoutMs)
  timer.unref?.()

  return {
    cancel(reason: string) {
      if (settled || cancelReason !== null) return
      cancelReason = reason
      kill()
    },
    done,
  }
}

// ═════════════════════════════ spawn 底座 ═════════════════════════════

/**
 * 起 docker CLI（`stdio` 形态见文件头推论 1）。
 *
 * · `capture: 'pipe'`（默认，exec / attach 都用它）：标准三管。
 *   attach **不需要**任何额外的 fd 技巧 —— 它的 `close-stdin` 用的是 docker CLI 自己的 stdin
 *   （{@link DockerAttachConnection#closeStdin}），语义见那里的注释。
 *
 * ⚠️ 曾经试过"用一个 `sleep` 兄弟进程持有同一条 stdout 管道"来实现半关闭，结论是**做不到**：
 *   Node 的 `spawn` 只能把 stdio 接成 `pipe` / fd / `ignore`，无法让两个子进程写同一个 `pipe`；
 *   而换成 fd 共享又会在 EOF 判定、fd 泄漏与"谁先退出"上埋下比它解决的问题更多的坑。
 *   ⇒ 半关闭按 docker 自己的语义来：**关 CLI 的 stdin = 对容器说"我这边说完了"**。
 */

/** 真实现的 spawn（`env` 之外一律走默认：继承本进程的 cwd / uid） */
const defaultSpawn: SpawnProcess = (command, args, options) => adapt(spawn(command, [...args], { env: options.env, stdio: options.stdio }))

export function spawnStdioProcess(input: {
  command: string
  args: readonly string[]
  env?: NodeJS.ProcessEnv
  capture?: 'pipe'
  spawnProcess?: SpawnProcess
}): { ok: true; child: STDIOChildProcess } | { ok: false; detail: string } {
  const spawnProcess = input.spawnProcess ?? defaultSpawn
  const env = input.env ?? process.env
  try {
    const child = spawnProcess(input.command, input.args, { env, stdio: 'pipe' })
    return { ok: true, child }
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) }
  }
}
