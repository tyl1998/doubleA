/**
 * 外部命令的唯一出口（P1-25b-2）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么是"注入一个 runner"，而不是各处直接 `spawn`
 * ─────────────────────────────────────────────────────────────────────
 * host 对 docker / registry 的每一次交互都要能被 `host-bootstrap:regression` **在无 docker、无网络**
 * 的机器上复现（仓库纪律：不为验证自建探测工具 ⇒ 那就让真实代码不带 docker 也能跑）。做法与
 * `backend/src/sandbox/docker.ts` 抽 `DockerEngine` 接口同款：**默认实现是真 spawn，测试传内存桩**。
 *
 * ★ 本文件**不带业务判据**：输出/退出码原样返回，由调用方（`artifacts/**`）解释。
 *   理由：docker CLI 的报错文本是给人看的（`pull access denied` / `no space left on device`），
 *   把匹配写在 runner 里会让"新增一种失败"必须改 runner；交给调用方，它自己决定哪条算
 *   `digest-mismatch`、哪条算 `pull-failed`。
 */

import { spawn } from 'node:child_process'

/** 一次命令的结果（never throws；`spawnError` 只在"根本起不来"时非空，如 `ENOENT`） */
export interface CommandResult {
  code: number | null
  signal: string | null
  stdout: string
  stderr: string
  /** 起不来（二进制不存在 / 权限）时的错误消息 */
  spawnError: string | undefined
}

/** 执行一条命令（**argv 形态**，不经 shell —— 设计稿 §9 的同一纪律，避免拼接注入） */
export type CommandRunner = (command: string, args: readonly string[]) => Promise<CommandResult>

/** 真实现：`spawn` + 收满 stdout/stderr（不流式 —— 本批的命令都很短） */
export function spawnRunner(input: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): CommandRunner {
  return (command, args) =>
    new Promise<CommandResult>((resolve) => {
      const child = spawn(command, [...args], {
        env: input.env ?? process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      let settled = false
      const finish = (result: CommandResult): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(result)
      }
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        finish({
          code: null,
          signal: 'SIGKILL',
          stdout,
          stderr: `${stderr}\n[timeout after ${String(input.timeoutMs ?? 0)}ms]`,
          spawnError: undefined,
        })
      }, input.timeoutMs ?? 600_000)
      timer.unref?.()
      child.stdout?.setEncoding('utf8')
      child.stderr?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => {
        stdout += chunk
      })
      child.stderr?.on('data', (chunk: string) => {
        stderr += chunk
      })
      child.on('error', (error) => {
        finish({ code: null, signal: null, stdout, stderr, spawnError: error.message })
      })
      child.on('close', (code, signal) => {
        finish({ code, signal, stdout, stderr, spawnError: undefined })
      })
    })
}

/** 组合两条 runner（回归用：先查桩，桩里没有才落到真命令 —— 避免测试意外连网） */
export function chainRunners(first: CommandRunner, second: CommandRunner, matches: (command: string) => boolean): CommandRunner {
  return (command, args) => (matches(command) ? first(command, args) : second(command, args))
}
