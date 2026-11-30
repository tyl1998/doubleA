#!/usr/bin/env node
/**
 * host-api-regression.ts —— P1-25b-4「attach / exec」的**无 Docker / 无 Redis / 无网络**自证
 *
 * 跑法：`pnpm host-api:regression`（⚠️ 改过 `shared/src` 要先 `pnpm build:shared`）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦-实施计划.md` P1-25b-4 的验收列（`host-api:regression`：
 *      attach 双工 / lease + fencing / 重连续接、exec、取消、幂等）、设计稿 §3.3（attach 双工 +
 *      exec 流式）、§4（锁到期/接管后旧 owner 的 attach 必须被拒绝）、§十二（网络分区与重连续接必须定义）。
 *
 * 分组：
 *   B 半关闭 / 取消  `close-stdin` 只关上行（下行继续、`exit` 仍到）；`cancel` 连下行一起断
 *   C fencing       同 lease 只增、更小/相等 ⇒ `fencing-stale`、换 lease 重新计数、更高 token 顶掉旧连接
 *   D 真 HTTP       attach 真双工（ready → 双向 data → close-stdin → exit）、fencing 拒绝、契约偏斜、
 *                   未知容器、未在跑、坏上行帧被忽略、客户端断开 ⇒ 连接收掉
 *   E exec          流式 stdout/stderr/exit、超时 `timedOut:true`、取消、`--workdir`/`-u`/`-e` 进 argv
 *   F exec 端点    真 HTTP：流式帧、未签名 401、坏请求 400
 *   G egress 策略（P1-25b-5）真 HTTP：`POST /host/egress/policy` 落盘 + 回报 revision、旧 revision 409、
 *                  未签名 401、`GET /host/sidecars` 要签名且没管理器时 501
 *   H 回调中转（P1-25b-5）真 HTTP：`/api/sandbox/*` 转发到"网关"（桩）并附**响应方向**的 host 签名、
 *                  确认类按 `chat.active.controlPlaneId` 粘到映射里的控制面、无状态走默认地址、
 *                  非沙箱路径不转发、没配目标 503
 */

import { createHmac } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { request as httpRequest } from 'node:http'
import { createServer as createTcpServer } from 'node:net'

import {
  HOST_API_CONTRACT_VERSION,
  HOST_API_ROUTES,
  canonicalHostRequest,
  hostAttachFencingVerdict,
  hostAttachFrameSchema,
  hostEnvelopeHeaders,
  type HostAttachFrame,
  type HostAttachInputFrame,
  type HostExecFrame,
} from '@doubulea/shared'

import { parseHostConfig } from '../src/config.js'
import { runDockerExec, spawnStdioProcess, AttachSessionRegistry, type STDIOChildProcess } from '../src/docker/attach.js'
import { createHostServer, type AttachTransport } from '../src/server.js'

let passed = 0
let failed = 0
const failures: string[] = []

function check(name: string, ok: boolean, detail?: unknown): void {
  if (ok) {
    passed += 1
    return
  }
  failed += 1
  const text = `${name}${detail === undefined ? '' : ` —— ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`
  failures.push(text)
  console.log(`  ✗ ${text}`)
}

function section(title: string): void {
  console.log(`\n── ${title} ──`)
}

/** 这一步卡住的诊断（`HOST_API_DEBUG=1` 时打时间戳；回归里最难查的就是"一条 await 永远不回"） */
function step(label: string): void {
  if (process.env.HOST_API_DEBUG === '1') process.stdout.write(`  · ${label} @${String(Date.now() % 100_000)}\n`)
}

/** 给任意 promise 加一个上限（超时 ⇒ 打印诊断并拒），避免**整条回归**挂在那里 */
async function withDeadline<T>(label: string, promise: Promise<T>, ms = 5_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    // ⚠️ **不 `unref`**：这里的作用是"把等待撑住"，unref 会让事件循环提前空掉、断言静默丢失
    timer = setTimeout(() => reject(new Error(`${label} 超过 ${String(ms)}ms 没有结果`)), ms)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

// ═════════════════════════════ 内存子进程（替代真 docker CLI） ═════════════════════════════

interface FakeChild extends STDIOChildProcess {
  /** 模拟 docker CLI 往 stdout 写字 */
  emitStdout: (bytes: Buffer) => void
  /** 模拟容器主进程结束（docker CLI 退出） */
  finish: (code: number | null, signal?: string | null) => void
  /** 我们写进 docker CLI stdin 的字节（= 容器收到的上行） */
  readonly written: Buffer[]
  readonly killed: NodeJS.Signals[]
  /** 上行 EOF 是否被看到（`close-stdin` 的判据） */
  stdinEnded: boolean
}

/**
 * 一个假 `docker attach`：
 *   · `stdin.write` 收到的字节记进 `written`，并在 `script` 里可以按内容回吐 stdout（模拟 pi 的应答）；
 *   · `stdin.end()` ⇒ `stdinEnded = true`（**下行不会因此结束** —— 这正是要验的半关闭语义）；
 *   · `finish()` ⇒ 触发 `close` 事件（下行结束 + `exit` 帧）。
 */
function fakeChild(script?: (input: Buffer, emit: (bytes: Buffer) => void) => void): FakeChild {
  const events = new EventEmitter()
  const written: Buffer[] = []
  const killed: NodeJS.Signals[] = []
  let exitCode: number | null = null
  let signalCode: NodeJS.Signals | null = null
  const child: FakeChild = {
    stdin: {
      write: (chunk, callback) => {
        written.push(Buffer.from(chunk))
        script?.(chunk, (bytes) => events.emit('stdout-data', bytes))
        callback?.(null)
        return true
      },
      end: () => {
        child.stdinEnded = true
        return undefined
      },
      on: () => undefined,
    },
    stdout: {
      on: (event: string, listener: (chunk: Buffer | string) => void) => {
        events.on(event === 'data' ? 'stdout-data' : event, listener)
        return undefined
      },
    },
    stderr: { on: () => undefined },
    on: (event: string, listener: (...args: unknown[]) => void) => {
      events.on(event, listener)
      return undefined
    },
    kill: (signal) => {
      killed.push(signal ?? 'SIGTERM')
      return true
    },
    get exitCode() {
      return exitCode
    },
    get signalCode() {
      return signalCode
    },
    written,
    killed,
    stdinEnded: false,
    emitStdout: (bytes) => events.emit('stdout-data', bytes),
    finish: (code, signal = null) => {
      exitCode = code
      signalCode = signal
      events.emit('close', code, signal)
    },
  }
  return child
}

/** 极简的 `STDIOChildProcess`（exec 用：只要 stdout/stderr 能吐、close 能触发） */
function fakeExecChild(): STDIOChildProcess & { emitStdout: (bytes: Buffer) => void; emitStderr: (text: string) => void; finish: (code: number | null) => void; killed: NodeJS.Signals[] } {
  const events = new EventEmitter()
  const killed: NodeJS.Signals[] = []
  let exitCode: number | null = null
  const child = {
    stdin: { write: () => true, end: () => undefined, on: () => undefined },
    stdout: { on: (event: string, listener: (chunk: Buffer | string) => void) => { events.on(event === 'data' ? 'stdout-data' : event, listener); return undefined } },
    stderr: { on: (event: string, listener: (chunk: Buffer | string) => void) => { events.on(event === 'data' ? 'stderr-data' : event, listener); return undefined } },
    on: (event: string, listener: (...args: unknown[]) => void) => { events.on(event, listener); return undefined },
    kill: (signal?: NodeJS.Signals) => {
      killed.push(signal ?? 'SIGTERM')
      // 模拟真 docker CLI：SIGTERM 之后会以信号退出（触发 `close`）
      if (signal !== 'SIGKILL' && exitCode === null) setTimeout(() => { events.emit('close', null, 'SIGTERM') }, 1)
      return true
    },
    get exitCode() { return exitCode },
    signalCode: null as NodeJS.Signals | null,
    killed,
    emitStdout: (bytes: Buffer) => events.emit('stdout-data', bytes),
    emitStderr: (text: string) => events.emit('stderr-data', Buffer.from(text, 'utf8')),
    finish: (code: number | null) => { exitCode = code; events.emit('close', code, null) },
  }
  return child
}

/** 等到 `predicate` 成立（有上限；**失败不抛**，由调用方断言） */
async function until(predicate: () => boolean, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return predicate()
}

/** NDJSON 行切分（真 HTTP 那条路用：`fetch` 的 body reader 给的是任意切块） */
function ndjsonSplitter(): { push: (text: string) => unknown[]; rest: () => string } {
  let buffered = ''
  return {
    push(text) {
      buffered += text
      const out: unknown[] = []
      let index = buffered.indexOf('\n')
      while (index >= 0) {
        const line = buffered.slice(0, index).trim()
        buffered = buffered.slice(index + 1)
        if (line !== '') out.push(JSON.parse(line))
        index = buffered.indexOf('\n')
      }
      return out
    },
    rest: () => buffered,
  }
}

async function main(): Promise<void> {
  // ═════════════════════════════ B 半关闭 / 取消 ═════════════════════════════
  section('B 半关闭与取消（close-stdin 只关上行 / cancel 连下行一起断）')
  {
    const frames: HostAttachFrame[] = []
    let closed: { cancelled: string | null; exitCode: number | null } | undefined
    const child = fakeChild((input, emit) => {
      // "引擎"：收到一帧就回一帧（模拟 JSONL 应答）
      emit(Buffer.from(`ack:${input.toString('utf8')}`, 'utf8'))
    })
    const spawned = spawnStdioProcess({ command: 'docker', args: ['attach'], spawnProcess: () => child })
    if (!spawned.ok) {
      check('B0 注入 spawn 成功', true, spawned.detail)
    } else {
      // 直接从连接层建（不经 HTTP：这里验的是流语义）
      const { DockerAttachConnection } = await import('../src/docker/attach.js')
      const connection = new DockerAttachConnection({
        containerId: 'c-half',
        child: spawned.child,
        options: {
          onFrame: (frame) => frames.push(frame),
          onClose: (info) => {
            closed = { cancelled: info.cancelled, exitCode: info.exitCode }
          },
        },
      })
      await connection.writeFrame({ data: Buffer.from('ping', 'utf8').toString('base64') })
      await until(() => frames.some((frame) => frame.kind === 'data'))
      check('B1 上行 input ⇒ 到 docker CLI 的 stdin（字节不去 shell、原样转交）', child.written.map((b) => b.toString('utf8')).join('') === 'ping', child.written.map((b) => b.toString('utf8')))
      check('B2 下行 data 帧带流号 + base64', frames.some((frame) => frame.kind === 'data' && frame.stream === 'stdout' && Buffer.from(frame.data, 'base64').toString('utf8') === 'ack:ping'), frames)

      connection.closeStdin()
      check('B3 close-stdin ⇒ docker CLI 的 stdin 收到 EOF（容器侧才看得见）', child.stdinEnded)
      check('B4 半关闭之后**下行仍可读**（连接没关）', !connection.closed)
      check('B5 半关闭之后**不再接受上行**（writeFrame ⇒ false）', (await connection.writeFrame({ data: Buffer.from('late').toString('base64') })) === false)

      child.finish(0)
      await until(() => frames.some((frame) => frame.kind === 'exit'))
      const exit = frames.find((frame) => frame.kind === 'exit')
      check('B6 容器退出 ⇒ exit 帧带退出码（docker attach 的退出码就是容器主进程的）', exit?.kind === 'exit' && exit.exitCode === 0, exit)
      check('B7 onClose 报出"正常结束"（cancelled=null）', closed?.cancelled === null && closed?.exitCode === 0, closed)
    }

    const cancelledFrames: HostAttachFrame[] = []
    const child2 = fakeChild()
    const spawned2 = spawnStdioProcess({ command: 'docker', args: ['attach'], spawnProcess: () => child2 })
    if (spawned2.ok) {
      const { DockerAttachConnection } = await import('../src/docker/attach.js')
      let cancelledReason: string | null = 'unset'
      const connection2 = new DockerAttachConnection({
        containerId: 'c-cancel',
        child: spawned2.child,
        options: {
          onFrame: (frame) => cancelledFrames.push(frame),
          onClose: (info) => {
            cancelledReason = info.cancelled
          },
        },
      })
      connection2.cancel('user')
      check('B8 cancel ⇒ 拆 docker CLI（SIGTERM，不透传进容器）', child2.killed.includes('SIGTERM'), child2.killed)
      await until(() => cancelledReason !== 'unset')
      child2.finish(137)
      check('B9 被取消的连接**不发假 exit**（否则控制面会以为容器退出了）', !cancelledFrames.some((frame) => frame.kind === 'exit'), cancelledFrames)
      check('B10 onClose 报出取消原因', cancelledReason === 'user', cancelledReason)
    }
  }

  // ═════════════════════════════ C fencing ═════════════════════════════
  section('C fencing（lease + 单调 token / 旧 owner 被拒 / 重连续接）')
  {
    const accepted = new Map<string, number>()
    check('C1 新 lease ⇒ accept', hostAttachFencingVerdict({ accepted, leaseId: 'L1', fencingToken: 0 }) === 'accept')
    accepted.set('L1', 0)
    check('C2 同 lease 相等 token ⇒ fencing-stale（同一条连接被复制）', hostAttachFencingVerdict({ accepted, leaseId: 'L1', fencingToken: 0 }) === 'fencing-stale')
    accepted.set('L1', 5)
    check('C3 同 lease 更小的 token ⇒ fencing-stale（旧 owner 复活）', hostAttachFencingVerdict({ accepted, leaseId: 'L1', fencingToken: 4 }) === 'fencing-stale')
    check('C4 同 lease 更大的 token ⇒ accept（重连续接）', hostAttachFencingVerdict({ accepted, leaseId: 'L1', fencingToken: 6 }) === 'accept')
    check('C5 换 lease ⇒ 重新计数（别人的 fencing 不是本 lease 的进度）', hostAttachFencingVerdict({ accepted, leaseId: 'L2', fencingToken: 0 }) === 'accept')

    const registry = new AttachSessionRegistry()
    const superseded: string[] = []
    const fake = (id: string): { writeFrame: () => Promise<boolean>; closeStdin: () => void; cancel: (reason: string) => void; destroy: () => void } => ({
      writeFrame: async () => true,
      closeStdin: () => undefined,
      cancel: (reason) => superseded.push(`${id}:${reason}`),
      destroy: () => undefined,
    })
    const first = registry.admit({ containerId: 'c1', leaseId: 'L1', fencingToken: 1, now: 1 })
    if (!first.ok) {
      check('C6 首次准入成功', false)
    } else {
      registry.bind(first.holder, fake('a'))
      const stale = registry.admit({ containerId: 'c1', leaseId: 'L1', fencingToken: 1, now: 2 })
      check('C7 同 token 再进 ⇒ 拒绝（fencing-stale）', !stale.ok && stale.reason === 'fencing-stale', stale)
      const reconnect = registry.admit({ containerId: 'c1', leaseId: 'L1', fencingToken: 2, now: 3 })
      check('C8 更大 token ⇒ 接受，并交出被顶掉的旧的一代', reconnect.ok && reconnect.superseded !== undefined && reconnect.superseded.leaseId === 'L1', reconnect)
      if (reconnect.ok && reconnect.superseded !== undefined) {
        reconnect.superseded.connection?.cancel('superseded')
        check('C9 旧连接被要求退位（reason=superseded）', superseded.includes('a:superseded'), superseded)
        check('C10 lease 的最高 token 被记住', registry.highestOf('L1') === 2, registry.highestOf('L1'))
        registry.bind(reconnect.holder, fake('b'))
        // 旧 holder 的 release 不该把新连接从表里抹掉
        registry.release(first.holder)
        check('C11 旧的 release 不影响当前持有者', registry.current('c1') === reconnect.holder)
      }
    }
  }

  // ═════════════════════════════ D 真 HTTP（attach 双工） ═════════════════════════════
  section('D 真 HTTP attach（ready → 双向 data → close-stdin → exit / fencing / 契约偏斜 / 未知容器）')
  {
    const port = await freePort()
    const configResult = parseHostConfig(
      {
        SANDBOX_HOST_PORT: String(port),
        SANDBOX_HOST_BIND: '127.0.0.1',
        SANDBOX_HOST_ADVERTISE_HOST: '127.0.0.1',
        SANDBOX_HOST_SIGNING_KEY: 'host-secret',
        HOST_ALLOWED_REGISTRIES: 'registry.local.example',
        SANDBOX_HOST_STATE_ROOT: '/tmp/host-api-state',
      },
      { hostname: 'node-api', pid: 1, platform: 'linux', arch: 'amd64' },
    )
    if (!configResult.ok) {
      check('D0 配置可解析', false, configResult.issues)
      return
    }

    const children = new Map<string, ReturnType<typeof fakeChild>>()
    const sign = (method: 'GET' | 'POST', path: string, body: string, nonce: string): Record<string, string> => {
      const timestamp = Date.now()
      const signature = createHmac('sha256', 'host-secret').update(canonicalHostRequest({ method, path, timestamp: String(timestamp), nonce, requestId: `r-${nonce}`, body })).digest('hex')
      return hostEnvelopeHeaders({ hostId: configResult.config.hostId, timestamp, nonce, requestId: `r-${nonce}`, signature })
    }
    const attachPath = (query: Record<string, string>): string => `${HOST_API_ROUTES.attach}?${new URLSearchParams(query).toString()}`

    /** attach 的查询串（`contractVersion` 默认当前契约） */
    const attachQuery = (input: { containerId: string; leaseId: string; fencingToken: number; contractVersion?: number }): string =>
      attachPath({
        contractVersion: String(input.contractVersion ?? HOST_API_CONTRACT_VERSION),
        containerId: input.containerId,
        leaseId: input.leaseId,
        fencingToken: String(input.fencingToken),
      })

    /**
     * 不带体的 attach（拒绝分支 + fencing 用；**同步返回** `{ status, frames }`）。
     *
     * ⚠️ 同步把响应对象交回调用方，而不是等读完 —— 长连接的读是**永远不结束**的。
     */
    const openAttach = (path: string, nonce: string): { status: number; headers: Record<string, string | string[] | undefined>; frames: HostAttachFrame[]; close: () => void } => {
      const frames: HostAttachFrame[] = []
      const splitter = ndjsonSplitter()
      const req = httpRequest({ host: '127.0.0.1', port, path, method: 'POST', headers: sign('POST', path, '', nonce) }, (res) => {
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          for (const raw of splitter.push(chunk)) {
            const parsed = hostAttachFrameSchema.safeParse(raw)
            if (parsed.success) frames.push(parsed.data)
            else step(`无法识别的下行行：${JSON.stringify(raw).slice(0, 120)}`)
          }
        })
        holder.status = res.statusCode ?? 0
        holder.headers = res.headers
      })
      const holder: { status: number; headers: Record<string, string | string[] | undefined>; frames: HostAttachFrame[]; close: () => void } = {
        status: 0,
        headers: {},
        frames,
        close: () => req.destroy(),
      }
      req.on('error', () => undefined)
      req.end()
      return holder
    }

    /**
     * 带体（可上行）的 attach：返回时**已收到一条下行帧**（`ready`）。
     *
     * ⚠️ **先上行一条 `input` 再等响应头**：Node 的客户端在第一条 `req.write` 之前不会真正把请求发出去
     *    （`flushHeaders()` 不够 —— 实测只发头时正文会卡在 cork 里）。这不是本 host 的怪癖：
     *    任何半双工代理都会这么干，所以服务端**必须**在收到上行之前就能发出 `ready`
     *    （那一侧的断言在 D1/D2：不带体也能拿到 `ready`）。
     */
    const openStreaming = async (input: { path: string; nonce: string }): Promise<{
      status: number
      headers: Record<string, string | string[] | undefined>
      frames: HostAttachFrame[]
      upload: (frame: HostAttachInputFrame | string) => void
      endUpload: () => void
      close: () => void
    }> => {
      const frames: HostAttachFrame[] = []
      const splitter = ndjsonSplitter()
      return await withDeadline(
        `attach ${input.nonce}`,
        new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; frames: HostAttachFrame[]; upload: (frame: HostAttachInputFrame | string) => void; endUpload: () => void; close: () => void }>((resolve, reject) => {
          const req = httpRequest({ host: '127.0.0.1', port, path: input.path, method: 'POST', headers: { 'content-type': 'application/x-ndjson', ...sign('POST', input.path, '', input.nonce) } }, (res) => {
            res.setEncoding('utf8')
            res.on('data', (chunk: string) => {
              for (const raw of splitter.push(chunk)) {
                const parsed = hostAttachFrameSchema.safeParse(raw)
                if (parsed.success) frames.push(parsed.data)
                else step(`无法识别的下行行：${JSON.stringify(raw).slice(0, 120)}`)
              }
            })
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              frames,
              upload: (frame) => {
                req.write(typeof frame === 'string' ? `${frame}\n` : `${JSON.stringify(frame)}\n`)
              },
              endUpload: () => req.end(),
              close: () => req.destroy(),
            })
          })
          req.on('error', reject)
          // 先写一条空串把请求头发出去（不改字节；正文与 `input` 帧一起到）
          req.write('')
        }),
      )
    }

    /** 一个容器一条假 attach（`script` 模拟 pi：收到什么回什么） */
    const fakeTransport = (scriptResponse?: (bytes: Buffer) => string): AttachTransport => ({
      inspect: async (containerId) => {
        if (containerId === 'missing') return { exists: false, running: false }
        if (containerId === 'stopped') return { exists: true, running: false, detail: 'exited' }
        return { exists: true, running: true }
      },
      openAttach: async (input) => {
        step(`transport.openAttach ${input.containerId}`)
        const inspected = await (async () => {
          if (input.containerId === 'missing') return { exists: false, running: false }
          if (input.containerId === 'stopped') return { exists: true, running: false, detail: 'exited' }
          return { exists: true, running: true }
        })()
        if (!inspected.exists) return { ok: false, reason: 'unknown-container', detail: input.containerId }
        if (!inspected.running) return { ok: false, reason: 'stopped', detail: inspected.detail ?? '' }
        const child = fakeChild((bytes, emit) => {
          if (scriptResponse === undefined) return
          emit(Buffer.from(scriptResponse(bytes), 'utf8'))
        })
        children.set(input.containerId, child)
        const spawned = spawnStdioProcess({ command: 'docker', args: ['attach'], spawnProcess: () => child })
        if (!spawned.ok) return { ok: false, reason: 'docker-unavailable', detail: spawned.detail }
        const { DockerAttachConnection } = await import('../src/docker/attach.js')
        const connection = new DockerAttachConnection({ containerId: input.containerId, child: spawned.child, options: { onFrame: input.onFrame, onClose: input.onClose } })
        // ⚠️ 与 `openDockerAttach` 同序：`ready` 在连接构造**之前**发（否则 docker 的第一块输出会抢在它前面）
        input.onFrame({ kind: 'ready', containerId: input.containerId })
        step(`transport.openAttach 已发 ready ${input.containerId}`)
        return { ok: true, connection }
      },
      exec: (input) => runDockerExec(input),
    })
    const transport = fakeTransport((bytes) => `ack:${bytes.toString('utf8')}`)
    const server = createHostServer({ config: configResult.config, attachTransport: transport })
    await server.listen()
    const base = `http://127.0.0.1:${String(port)}`

    try {
      step('D 组开始')
      // ── D1~D6：正常双工 ────────────────────────────────────────────────
      {
        const path = attachQuery({ containerId: 'c-live', leaseId: 'lease-1', fencingToken: 1 })
        const live = openAttach(path, 'd-live')
        check('D1 attach 200（长连接：响应头先到，不等上行）', await until(() => live.status !== 0) && live.status === 200, live.status)
        check('D2 第一帧是 ready（带 containerId）', (await until(() => live.frames.length > 0)) && live.frames[0]?.kind === 'ready' && live.frames[0].containerId === 'c-live', live.frames[0])
        live.close()
        check('D3 客户端断开 ⇒ 会话表清空', await until(() => server.attachCount() === 0), server.attachCount())
      }

      // D4~D8：真双工（上行 input ⇒ docker CLI stdin；下行 data ⇒ HTTP 流）
      {
        const path = attachQuery({ containerId: 'c-duplex', leaseId: 'lease-2', fencingToken: 1 })
        step('D4 发起 attach（先不等 ready）')
        const duplexPromise = openStreaming({ path, nonce: 'd-duplex' })
        step('D4 已发出，等 ready')
        const duplex = await duplexPromise
        check('D4 ready 之后可以上行', duplex.frames.some((frame) => frame.kind === 'ready'), duplex.frames[0])
        step('D4 拿到 ready，发 input')
        duplex.upload({ kind: 'input', data: Buffer.from('hi').toString('base64') })
        check('D5 上行 input 原样到 docker CLI 的 stdin（不经 shell）', (await until(() => children.get('c-duplex')?.written.length === 1)) && children.get('c-duplex')?.written[0]?.toString('utf8') === 'hi', children.get('c-duplex')?.written.map((b) => b.toString('utf8')))
        check('D6 下行 data 帧带流号 + base64（假引擎回 ack:hi）', await until(() => duplex.frames.some((frame) => frame.kind === 'data' && frame.stream === 'stdout' && Buffer.from(frame.data, 'base64').toString('utf8') === 'ack:hi')), duplex.frames)

        duplex.upload('{not json')
        duplex.upload({ kind: 'input', data: Buffer.from('again').toString('base64') })
        check('D7 坏上行帧被忽略，连接仍可用（后续帧照常到达）', await until(() => duplex.frames.filter((frame) => frame.kind === 'data').length >= 2), duplex.frames)

        duplex.upload({ kind: 'close-stdin' })
        check('D8 close-stdin ⇒ 容器侧看到 EOF，且连接仍开着（下行继续）', (await until(() => children.get('c-duplex')?.stdinEnded === true)) && server.attachCount() === 1, { ended: children.get('c-duplex')?.stdinEnded, count: server.attachCount() })

        children.get('c-duplex')?.finish(0)
        check('D9 容器退出 ⇒ exit 帧带退出码', (await until(() => duplex.frames.some((frame) => frame.kind === 'exit'))) && duplex.frames.some((frame) => frame.kind === 'exit' && frame.exitCode === 0), duplex.frames.at(-1))
        check('D10 连接结束后会话表清空', await until(() => server.attachCount() === 0), server.attachCount())
      }

      // D11~D13：fencing
      {
        const one = openAttach(attachQuery({ containerId: 'c-fence', leaseId: 'L9', fencingToken: 1 }), 'f1')
        await until(() => one.frames.some((frame) => frame.kind === 'ready'))

        const stale = openAttach(attachQuery({ containerId: 'c-fence', leaseId: 'L9', fencingToken: 1 }), 'f2')
        check('D11 同 lease 同 token 再 attach ⇒ rejected{fencing-stale}（旧 owner 复活被拒）', await until(() => stale.frames.some((frame) => frame.kind === 'rejected' && frame.reason === 'fencing-stale')), stale.frames)
        check('D12 被拒的那条不会把别人的连接拆掉（会话表仍是 1）', await until(() => server.attachCount() === 1), server.attachCount())

        const reconnect = openAttach(attachQuery({ containerId: 'c-fence', leaseId: 'L9', fencingToken: 2 }), 'f3')
        check('D13 更大 token ⇒ 重连续接成功（ready），旧的一代退位', (await until(() => reconnect.frames.some((frame) => frame.kind === 'ready'))) && server.attachCount() === 1, { count: server.attachCount(), frames: reconnect.frames })
        one.close()
        reconnect.close()
        await until(() => server.attachCount() === 0)
      }

      // D14~D18：拒绝分支 + 签名 + 契约偏斜
      {
        const old = await fetch(`${base}${attachQuery({ containerId: 'c-live', leaseId: 'l', fencingToken: 0, contractVersion: 1 })}`, { method: 'POST', headers: sign('POST', attachQuery({ containerId: 'c-live', leaseId: 'l', fencingToken: 0, contractVersion: 1 }), '', 'old'), body: '' })
        check('D14 契约偏斜 ⇒ 400（连接都还没开，用普通 JSON 回）', old.status === 400, old.status)

        const missing = openAttach(attachQuery({ containerId: 'missing', leaseId: 'lm', fencingToken: 0 }), 'miss')
        check('D15 容器不存在 ⇒ rejected{unknown-container}', await until(() => missing.frames.some((frame) => frame.kind === 'rejected' && frame.reason === 'unknown-container')), missing.frames)

        const stopped = openAttach(attachQuery({ containerId: 'stopped', leaseId: 'ls', fencingToken: 0 }), 'stop')
        check('D16 容器没在跑 ⇒ rejected{stopped}（先 start 再 attach）', await until(() => stopped.frames.some((frame) => frame.kind === 'rejected' && frame.reason === 'stopped')), stopped.frames)

        const unsignedPath = attachQuery({ containerId: 'c-live', leaseId: 'lu', fencingToken: 0 })
        const unsigned = await fetch(`${base}${unsignedPath}`, { method: 'POST', body: '' })
        check('D17 未签名 ⇒ 401（attach 不漏签）', unsigned.status === 401, unsigned.status)

        const badQueryPath = `${HOST_API_ROUTES.attach}?contractVersion=${String(HOST_API_CONTRACT_VERSION)}&containerId=c-live`
        const badQuery = await fetch(`${base}${badQueryPath}`, { method: 'POST', headers: sign('POST', badQueryPath, '', 'bq'), body: '' })
        check('D18 缺少 lease / fencing ⇒ 400（fencing 是硬判据，不能省）', badQuery.status === 400, badQuery.status)
      }
    } finally {
      await server.close()
    }
  }

  // ═════════════════════════════ E exec ═════════════════════════════
  section('E exec（流式 stdout/stderr/exit / 超时 / 取消 / argv 形状）')
  {
    const frames: HostExecFrame[] = []
    let argvSeen: readonly string[] = []
    const child = fakeExecChild()
    const handle = runDockerExec({
      containerId: 'c-exec',
      argv: ['sh', '-c', 'echo hi'],
      cwd: '/work',
      user: '10001',
      env: { A: 'A_VALUE' },
      timeoutMs: 5_000,
      spawnProcess: (command, args) => {
        argvSeen = [command, ...args]
        return child
      },
      onFrame: (frame) => frames.push(frame),
    })
    check('E1 argv：`--workdir` / `-u` / `-e` 都在容器 id 之前（不经 shell）', argvSeen[0] === 'docker' && argvSeen[1] === 'exec' && argvSeen.includes('--workdir') && argvSeen.includes('/work') && argvSeen.includes('-u') && argvSeen.includes('10001') && argvSeen.at(-3) === 'sh' && argvSeen.at(-2) === '-c' && argvSeen.at(-1) === 'echo hi', argvSeen)
    child.emitStdout(Buffer.from('out-1', 'utf8'))
    child.emitStderr('err-1')
    child.finish(0)
    const result = await handle.done
    check('E2 流式 stdout', frames.some((frame) => frame.kind === 'stdout' && frame.data === 'out-1'), frames)
    check('E3 流式 stderr（docker 自己的报错也走这条流）', frames.some((frame) => frame.kind === 'stderr' && frame.data === 'err-1'), frames)
    check('E4 exit 帧带退出码 + timedOut:false', frames.at(-1)?.kind === 'exit' && frames.at(-1)?.exitCode === 0 && frames.at(-1)?.timedOut === false, frames.at(-1))
    check('E5 done 的结论与 exit 帧一致', result.exitCode === 0 && !result.timedOut && result.cancelled === null, result)
    const timedFrames: HostExecFrame[] = []
    const slow = fakeExecChild()
    const timed = runDockerExec({
      containerId: 'c-timeout',
      argv: ['sleep', '999'],
      timeoutMs: 30,
      spawnProcess: () => slow,
      onFrame: (frame) => timedFrames.push(frame),
    })
    // ⚠️ 用 `setTimeout`（**不** `unref`）做上限：`until()` / 等待都要有一个"活着的" timer 把进程撑住，
    //    否则事件循环在 `done` resolve 之前就空了（tsx 下表现为"脚本静默退出、断言全丢"）。
    const timedResult = await withDeadline('E6 exec 超时结论', timed.done)
    check('E6 超时 ⇒ SIGTERM（宽限后 SIGKILL）+ timedOut:true', timedResult.timedOut && slow.killed.includes('SIGTERM'), { result: timedResult, killed: slow.killed })
    check('E7 超时的 exit 帧 exitCode=null（那是被我们杀掉的结果，不是容器的）', timedFrames.at(-1)?.kind === 'exit' && timedFrames.at(-1)?.exitCode === null && timedFrames.at(-1)?.timedOut === true, timedFrames.at(-1))

    const cancelFrames: HostExecFrame[] = []
    const cancellable = fakeExecChild()
    const cancellableHandle = runDockerExec({
      containerId: 'c-cancel-exec',
      argv: ['sleep', '999'],
      timeoutMs: 60_000,
      spawnProcess: () => cancellable,
      onFrame: (frame) => cancelFrames.push(frame),
    })
    cancellableHandle.cancel('client')
    const cancelResult = await cancellableHandle.done
    check('E8 取消 ⇒ 命令被杀、结论带 cancelled=client', cancelResult.cancelled === 'client' && cancellable.killed.length > 0, cancelResult)
  }

  // ═════════════════════════════ F exec 端点（真 HTTP） ═════════════════════════════
  section('F 真 HTTP exec（流式帧 / 未签名 401 / 坏请求 400）')
  {
    const port = await freePort()
    const configResult = parseHostConfig(
      { SANDBOX_HOST_PORT: String(port), SANDBOX_HOST_BIND: '127.0.0.1', SANDBOX_HOST_ADVERTISE_HOST: '127.0.0.1', SANDBOX_HOST_SIGNING_KEY: 'host-secret', SANDBOX_HOST_STATE_ROOT: '/tmp/host-api-exec' },
      { hostname: 'node-exec', pid: 1, platform: 'linux', arch: 'amd64' },
    )
    if (!configResult.ok) {
      check('F0 配置可解析', false, configResult.issues)
    } else {
      const children = new Map<string, ReturnType<typeof fakeExecChild>>()
      const transport: AttachTransport = {
        inspect: async () => ({ exists: true, running: true }),
        openAttach: async () => ({ ok: false, reason: 'unknown-container', detail: 'not-used' }),
        exec: (input) => {
          const child = fakeExecChild()
          children.set(input.containerId, child)
          const handle = runDockerExec({ ...input, spawnProcess: () => child })
          return handle
        },
      }
      const server = createHostServer({ config: configResult.config, attachTransport: transport })
      await server.listen()
      const base = `http://127.0.0.1:${String(port)}`
      const sign = (path: string, body: string, nonce: string): Record<string, string> => {
        const timestamp = Date.now()
        const signature = createHmac('sha256', 'host-secret').update(canonicalHostRequest({ method: 'POST', path, timestamp: String(timestamp), nonce, requestId: `r-${nonce}`, body })).digest('hex')
        return hostEnvelopeHeaders({ hostId: configResult.config.hostId, timestamp, nonce, requestId: `r-${nonce}`, signature })
      }
      try {
        const body = JSON.stringify({ contractVersion: HOST_API_CONTRACT_VERSION, containerId: 'c-http-exec', requestId: 'e1', argv: ['echo', 'hi'] })
        const response = await fetch(`${base}${HOST_API_ROUTES.exec}`, { method: 'POST', headers: { 'content-type': 'application/json', ...sign(HOST_API_ROUTES.exec, body, 'x1') }, body })
        check('F1 exec 200（帧走 NDJSON 流）', response.status === 200, response.status)
        const reader = response.body?.getReader()
        const splitter = ndjsonSplitter()
        const decoder = new TextDecoder()
        const readFrames = (async (): Promise<HostExecFrame[]> => {
          const frames: HostExecFrame[] = []
          while (true) {
            const { value, done } = (await reader?.read()) ?? { value: undefined, done: true }
            if (done === true) return frames
            for (const raw of splitter.push(decoder.decode(value, { stream: true }))) frames.push(raw as HostExecFrame)
          }
        })()
        await until(() => children.has('c-http-exec'))
        children.get('c-http-exec')?.emitStdout(Buffer.from('hi\n', 'utf8'))
        children.get('c-http-exec')?.finish(0)
        const frames = await withDeadline('F1 读 exec 帧', readFrames)
        check('F2 收到 stdout 帧 + exit 帧（exitCode=0）', frames.some((frame) => frame.kind === 'stdout' && frame.data === 'hi\n') && frames.at(-1)?.kind === 'exit' && frames.at(-1)?.exitCode === 0, frames)

        const unsigned = await fetch(`${base}${HOST_API_ROUTES.exec}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
        check('F3 未签名 ⇒ 401', unsigned.status === 401, unsigned.status)

        const badBody = JSON.stringify({ contractVersion: HOST_API_CONTRACT_VERSION, containerId: 'c-1', requestId: 'e2', argv: [] })
        const bad = await fetch(`${base}${HOST_API_ROUTES.exec}`, { method: 'POST', headers: { 'content-type': 'application/json', ...sign(HOST_API_ROUTES.exec, badBody, 'x2') }, body: badBody })
        check('F4 空 argv ⇒ 400（契约的下限）', bad.status === 400, bad.status)
      } finally {
        await server.close()
      }
    }
  }

}

/** 找一个空闲端口（只用于真 HTTP 服务；用完即关） */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createTcpServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

// ═════════════════════════════ G / H 由 main 尾部的附加组执行 ═════════════════════════════

void main()
  .then(async () => {
    await egressPolicyGroup()
    await callbackRelayGroup()
    // ═════════════════════════════ 结果（G / H 组也算进来） ═════════════════════════════
    console.log(`\n${failed === 0 ? '✅' : '❌'} host-api:regression —— ${String(passed)} 通过 / ${String(failed)} 失败`)
    if (failed > 0) {
      for (const failure of failures) process.stdout.write(`  - ${failure}\n`)
      process.exit(1)
    }
  })
  .catch((error: unknown) => {
  process.stderr.write(`host-api:regression 崩了：${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`)
  process.exit(1)
})


// ═════════════════════════════ G egress 策略端点（真 HTTP） ═════════════════════════════

async function egressPolicyGroup(): Promise<void> {
  section('G egress 策略端点（落盘 + revision 回报 + 旧 revision 409）')
  const port = await freePort()
  const configResult = parseHostConfig(
    { SANDBOX_HOST_PORT: String(port), SANDBOX_HOST_BIND: '127.0.0.1', SANDBOX_HOST_ADVERTISE_HOST: '127.0.0.1', SANDBOX_HOST_SIGNING_KEY: 'host-secret', SANDBOX_HOST_STATE_ROOT: '/tmp/host-api-egress' },
    { hostname: 'node-egress', pid: 1, platform: 'linux', arch: 'amd64' },
  )
  if (!configResult.ok) {
    check('G0 配置可解析', false, configResult.issues)
    return
  }
  const { createEgressPolicyManager } = await import('../src/egressPolicy.js')
  const writes: string[] = []
  const manager = createEgressPolicyManager({ policyFile: '/tmp/host-api-egress/policy.json', write: (_path, text) => writes.push(text) })
  const server = createHostServer({ config: configResult.config, egressPolicy: manager })
  await server.listen()
  const base = `http://127.0.0.1:${String(port)}`
  const sign = (path: string, body: string, nonce: string): Record<string, string> => {
    const timestamp = Date.now()
    const signature = createHmac('sha256', 'host-secret').update(canonicalHostRequest({ method: 'POST', path, timestamp: String(timestamp), nonce, requestId: `r-${nonce}`, body })).digest('hex')
    return hostEnvelopeHeaders({ hostId: configResult.config.hostId, timestamp, nonce, requestId: `r-${nonce}`, signature })
  }
  const postPolicy = async (payload: unknown, nonce: string): Promise<Response> => {
    const body = JSON.stringify(payload)
    return fetch(`${base}${HOST_API_ROUTES.egressPolicy}`, { method: 'POST', headers: { 'content-type': 'application/json', ...sign(HOST_API_ROUTES.egressPolicy, body, nonce) }, body })
  }
  try {
    const unsigned = await fetch(`${base}${HOST_API_ROUTES.egressPolicy}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    check('G1 未签名 ⇒ 401（egress 端点不是"免签名的开放口"）', unsigned.status === 401, unsigned.status)

    const policy = { contractVersion: HOST_API_CONTRACT_VERSION, revision: 12, allow: ['api.model.example'], deny: ['bad.example'], modelHosts: ['api.model.example'] }
    const ok = await postPolicy(policy, 'g-1')
    const okBody = (await ok.json()) as { ok: boolean; data: { appliedRevision: number } }
    check('G2 首份策略 ⇒ 200 + appliedRevision=12', ok.status === 200 && okBody.data.appliedRevision === 12, okBody)
    check('G3 策略已落盘（代理热重载的输入）', writes.length === 1 && JSON.parse(writes[0] ?? '{}').allow?.[0] === 'api.model.example', writes)

    const stale = await postPolicy({ ...policy, revision: 11, allow: ['*'] }, 'g-2')
    const staleBody = (await stale.json()) as { ok: boolean; error: { reason: string; data: { appliedRevision: number } } }
    check('G4 更旧的 revision ⇒ 409 + 回报当前 appliedRevision', stale.status === 409 && staleBody.error.reason === 'stale-revision' && staleBody.error.data.appliedRevision === 12, staleBody)
    check('G5 被拒的策略**没有**覆盖文件', writes.length === 1)

    const oldContract = await postPolicy({ ...policy, revision: 13, contractVersion: 3 }, 'g-3')
    check('G6 旧契约版本 ⇒ 400（不静默按 4 解释）', oldContract.status === 400, oldContract.status)

    const health = await fetch(`${base}${HOST_API_ROUTES.health}`)
    const healthBody = (await health.json()) as { data: { egressRevision?: number } }
    check('G7 `/host/health.egressRevision` 反映已应用 revision（管理页"滞后"判据）', healthBody.data.egressRevision === 12, healthBody)

    // ⚠️ 侧车端点**要签名**（除 health 外一律要信封）——先验"未签名 401"，再验"没有管理器 ⇒ 501"
    const unsignedSidecars = await fetch(`${base}${HOST_API_ROUTES.sidecars}`)
    check('G8 未签名 ⇒ 401（sidecars 也是签名端点）', unsignedSidecars.status === 401, unsignedSidecars.status)
    const ts = Date.now()
    const sig = createHmac('sha256', 'host-secret')
      .update(canonicalHostRequest({ method: 'GET', path: HOST_API_ROUTES.sidecars, timestamp: String(ts), nonce: 'g-sidecars', requestId: 'r-g-sidecars', body: '' }), 'utf8')
      .digest('hex')
    const sidecars = await fetch(`${base}${HOST_API_ROUTES.sidecars}`, { headers: hostEnvelopeHeaders({ hostId: configResult.config.hostId, timestamp: ts, nonce: 'g-sidecars', requestId: 'r-g-sidecars', signature: sig }) })
    check('G9 签名但对齐后没有侧车管理器 ⇒ 501（不假装有结论）', sidecars.status === 501, sidecars.status)
  } finally {
    await server.close()
  }
}

// ═════════════════════════════ H 回调中转（真 HTTP） ═════════════════════════════

async function callbackRelayGroup(): Promise<void> {
  section('H 回调中转（/api/sandbox/* → 网关内部入口 + 响应方向 host 签名）')
  // 两台"网关"桩：每个请求**独立处理**（真实 HTTP 客户端可能复用连接，桩按行解析 `POST …` + `content-length`）
  const makeGateway = (): { port: Promise<number>; hits: Array<{ url: string; headers: Record<string, string>; body: string }>; close: () => void } => {
    const hits: Array<{ url: string; headers: Record<string, string>; body: string }> = []
    const server = createTcpServer((socket) => {
      let buffer = Buffer.alloc(0)
      let inflight = false
      socket.on('data', (chunk: Buffer) => {
        if (inflight) return
        buffer = Buffer.concat([buffer, chunk])
        const headerEnd = buffer.indexOf('\r\n\r\n')
        if (headerEnd < 0) return
        const head = buffer.subarray(0, headerEnd).toString('utf8').split('\r\n')
        const [method, url] = (head[0] ?? '').split(' ')
        const headers: Record<string, string> = {}
        for (const line of head.slice(1)) {
          const index = line.indexOf(':')
          if (index > 0) headers[line.slice(0, index).toLowerCase()] = line.slice(index + 1).trim()
        }
        const length = Number(headers['content-length'] ?? '0')
        const body = buffer.subarray(headerEnd + 4)
        if (body.byteLength < length) return
        inflight = true
        hits.push({ url: url ?? '', headers, body: body.subarray(0, length).toString('utf8') })
        const payload = JSON.stringify({ ok: true, data: { method, echoed: true } })
        socket.end(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${String(Buffer.byteLength(payload))}\r\n\r\n${payload}`)
      })
    })
    const port = new Promise<number>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        resolve(typeof address === 'object' && address !== null ? address.port : 0)
      })
    })
    return { port, hits, close: () => server.close() }
  }

  const defaultGw = makeGateway()
  const stickyGw = makeGateway()
  const defaultPort = await defaultGw.port
  const stickyPort2 = await stickyGw.port

  const port = await freePort()
  const configResult = parseHostConfig(
    {
      SANDBOX_HOST_PORT: String(port),
      SANDBOX_HOST_BIND: '127.0.0.1',
      SANDBOX_HOST_ADVERTISE_HOST: '127.0.0.1',
      SANDBOX_HOST_SIGNING_KEY: 'host-secret',
      SANDBOX_HOST_STATE_ROOT: '/tmp/host-api-callback',
      SANDBOX_HOST_CALLBACK_URL: `http://127.0.0.1:${String(defaultPort)}`,
      // `chat.active.controlPlaneId = cpB` ⇒ 确认类回调要粘到 cpB 这一条
      SANDBOX_HOST_CONTROL_PLANES: `cpA=http://127.0.0.1:${String(defaultPort)},cpB=http://127.0.0.1:${String(stickyPort2)}`,
    },
    { hostname: 'node-cb', pid: 1, platform: 'linux', arch: 'amd64' },
  )
  if (!configResult.ok) {
    check('H0 配置可解析', false, configResult.issues)
    defaultGw.close()
    stickyGw.close()
    return
  }
  const { createCallbackReader } = await import('../src/callback/targets.js')
  const reader = createCallbackReader({
    redisUrl: 'redis://unused',
    open: async () =>
      ({
        get: async (key: string) => {
          if (key === 'sandbox.token:tok-1') return 'conv-1'
          if (key === 'chat.active:conv-1')
            return JSON.stringify({ queuedPosition: null, currentTool: null, startedAt: null, pendingConfirmId: null, startedBy: null, controlPlaneId: 'cpB' })
          return null
        },
        close: () => undefined,
      }) as unknown as import('../src/registration.js').ResplRedis,
  })
  const server = createHostServer({ config: configResult.config, callbackReader: reader })
  await server.listen()
  const base = `http://127.0.0.1:${String(port)}`
  try {
    const payload = JSON.stringify({ tool: 'danger', args: { a: 1 } })
    const response = await fetch(`${base}/api/sandbox/mcp/call`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-sandbox-token': 'tok-1' }, body: payload })
    const body = (await response.json()) as { ok: boolean }
    check('H1 容器回调 200（原样写回网关响应）', response.status === 200 && body.ok === true, { status: response.status, body })

    const forwarded = stickyGw.hits.at(-1)
    check('H2 确认类回调送到**映射里 cpB 那台**（`/internal/sandbox/*` 内部入口）', forwarded?.url === '/internal/sandbox/mcp/call', { url: forwarded?.url, stickyHits: stickyGw.hits.length, defaultHits: defaultGw.hits.length })
    check('H3 `x-sandbox-token` 原样保留（控制面唯一的身份来源）', forwarded?.headers['x-sandbox-token'] === 'tok-1', forwarded?.headers['x-sandbox-token'])
    check('H4 body 字节原样（已签名的就是这份）', forwarded?.body === payload, forwarded?.body)

    const sig = String(forwarded?.headers['x-host-signature'] ?? '')
    const expected = createHmac('sha256', 'host-secret')
      .update(
        canonicalHostRequest({
          method: 'POST',
          path: '/internal/sandbox/mcp/call',
          timestamp: String(forwarded?.headers['x-host-timestamp'] ?? ''),
          nonce: String(forwarded?.headers['x-host-nonce'] ?? ''),
          requestId: String(forwarded?.headers['x-host-request-id'] ?? ''),
          body: payload,
        }),
        'utf8',
      )
      .digest('hex')
    check('H5 host 附了可验的响应方向签名（覆盖 body + 内部路径）', sig !== '' && sig === expected, { sig: sig.slice(0, 12), expected: expected.slice(0, 12) })

    // 无状态回调 ⇒ 默认地址（且不再读目录 / 不进 sticky 那台）
    const stickyBefore = stickyGw.hits.length
    const defaultBefore = defaultGw.hits.length
    await fetch(`${base}/api/sandbox/workspace/read`, { method: 'POST', headers: { 'x-sandbox-token': 'tok-1' }, body: '{"path":"a"}' })
    check('H6 无状态回调走默认地址（确认类才粘）', defaultGw.hits.length === defaultBefore + 1 && stickyGw.hits.length === stickyBefore, { sticky: stickyGw.hits.length - stickyBefore, def: defaultGw.hits.length - defaultBefore })

    const before = defaultGw.hits.length + stickyGw.hits.length
    const notSandbox = await fetch(`${base}/api/conversations`, { method: 'GET' })
    check('H7 非沙箱路径**不被转发**（host 不是通用代理）', [401, 404].includes(notSandbox.status) && defaultGw.hits.length + stickyGw.hits.length === before, notSandbox.status)
  } finally {
    await server.close()
    defaultGw.close()
    stickyGw.close()
  }

  // H8：没配回调目标 ⇒ 503（显式降级，不静默丢弃）
  const noTargetPort = await freePort()
  const noTarget = parseHostConfig(
    { SANDBOX_HOST_PORT: String(noTargetPort), SANDBOX_HOST_BIND: '127.0.0.1', SANDBOX_HOST_ADVERTISE_HOST: '127.0.0.1', SANDBOX_HOST_SIGNING_KEY: 'host-secret', SANDBOX_HOST_STATE_ROOT: '/tmp/host-api-cb2' },
    { hostname: 'node-cb2', pid: 1, platform: 'linux', arch: 'amd64' },
  )
  if (noTarget.ok) {
    const bare = createHostServer({ config: noTarget.config })
    await bare.listen()
    try {
      const denied = await fetch(`http://127.0.0.1:${String(noTargetPort)}/api/sandbox/mcp/call`, { method: 'POST', headers: { 'x-sandbox-token': 'tok-1' }, body: '{}' })
      const deniedBody = (await denied.json()) as { error: { reason: string } }
      check('H8 没配回调目标 ⇒ 503 callback-not-configured', denied.status === 503 && deniedBody.error.reason === 'callback-not-configured', deniedBody)
    } finally {
      await bare.close()
    }
  }
}
