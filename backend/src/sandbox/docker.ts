/**
 * 沙箱容器 I/O（P1-25e-4 起**只剩 host 传输层**）
 *
 * 控制面不再持有 docker.sock：`exec` 与 `attach` 都经 `sandbox/hostClient.ts` 的签名 API
 * （`POST /host/containers/exec` / `/host/containers/attach`）下发。本文件保留调用点需要的形状
 * （`SandboxExecResult` / `SandboxStdio`），这样 `orchestrator/**` 与 `bridge.ts` 的签名不用改。
 *
 * ⚠️ 模块名仍是 `docker.ts`（历史名字）：它现在**不 import dockerode**，也不做任何本机容器操作。
 */

import { PassThrough } from 'node:stream'

import { execOnHost, openHostAttach, resolveHostIdForContainer, resolveHostTarget } from './hostClient.js'

/** 一次容器内执行的结果（`exitCode` 为 `null` = 没等到退出码就断了） */
export interface SandboxExecResult {
  stdout: Buffer
  stderr: Buffer
  exitCode: number | null
}

/**
 * 在沙箱容器里执行一条命令并**收全**它的输出（附件落盘 / 记忆文档 / 探活 / Skill bins）。
 *
 * `cmd` 是字符串数组、不经过 shell —— 容器里只执行 host 收到的 argv，控制面不拼命令串。
 */
export async function execInSandbox(
  containerId: string,
  cmd: readonly string[],
  options: { timeoutMs?: number; hostId?: string } = {},
): Promise<SandboxExecResult> {
  const timeoutMs = options.timeoutMs ?? 60_000
  const hostId = options.hostId ?? (await resolveHostIdForContainer(containerId))
  if (hostId === undefined) throw new Error(`容器 ${containerId} 没有对应的 host 账本行（无法路由 exec）`)
  const host = await resolveHostTarget(hostId)
  if (host === undefined) throw new Error(`host ${hostId} 不在注册表里（sandbox:host 过期？）`)
  const result = await execOnHost({
    host,
    request: {
      containerId,
      requestId: `exec-${containerId}-${String(Date.now())}`,
      argv: [...cmd],
      timeoutMs,
    },
  })
  return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode }
}

/**
 * `attach()` 在 host 侧同样返回一条可读可写的双工流；桥的 `detach()` 必须能拆掉它，
 * 所以在这一处把类型收紧（`destroy` 必需，不做 `any` 逃逸）。
 */
export type AttachStream = NodeJS.ReadWriteStream & { destroy: () => void }

export interface SandboxStdio {
  /** 裸 attach 连接：写入即引擎 stdin；`detach()` 关它 */
  stream: AttachStream
  /** **已解复用**的协议输出（引擎 stdout）——只有它能喂 JSONL 解析器 */
  stdout: PassThrough
  /** **已解复用**的诊断输出（引擎 stderr）——只进日志，**绝不进 SSE** */
  stderr: PassThrough
  /** 拆连接（不关容器、不杀引擎） */
  detach: () => void
}

/** 接上容器主进程的 stdio（`POST /host/containers/attach`，lease + fencing）。 */
export async function attachSandboxStdio(containerId: string): Promise<SandboxStdio> {
  const hostId = await resolveHostIdForContainer(containerId)
  if (hostId === undefined) throw new Error(`容器 ${containerId} 没有对应的 host 账本行`)
  const host = await resolveHostTarget(hostId)
  if (host === undefined) throw new Error(`host ${hostId} 不在注册表里（sandbox:host 过期？）`)
  const opened = await openHostAttach({ host, containerId })
  return { stream: opened.stream as unknown as AttachStream, stdout: opened.stdout, stderr: opened.stderr, detach: opened.detach }
}

/**
 * 读容器注入的 LLM Key（**只用于 stderr 脱敏**）。
 *
 * v2 的 Host API 契约里没有"读容器 env"——控制面**不为抹日志再走一次 host API**（那会把秘密
 * 暴露面扩大）。拿不到 ⇒ 桥少抹一层 stderr，不阻断建桥。
 */
export async function readSandboxLlmApiKey(_containerId: string): Promise<string | undefined> {
  return undefined
}