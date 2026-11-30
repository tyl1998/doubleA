/**
 * 进程级兜底（P1-25e 验收发现）。
 *
 * 为什么需要：host 是**长驻**服务，`main()` 起的后台 Promise（bootstrap 的退避重试、心跳 tick、
 * watcher、冷备队列）一旦有未处理的 rejection，Node ≥ 15 的默认行为是**直接退出**。
 * 实测：某个后台步骤抛出后进程消失，`docker logs` 只剩最后几行心跳，看起来像"卡死了"，
 * 而 `--restart unless-stopped` 也不会重启（退出码有记录后才会重启，容器却显示 running）。
 *
 * 纪律：
 *   · `unhandledRejection` ⇒ **记日志、不退出**：与 bootstrap「失败不退出、降级成 ready=false」
 *     的纪律一致（设计稿 §3.3）。丢掉一次心跳 tick 的后果远比整台 host 消失轻。
 *   · `uncaughtException` ⇒ 记日志后**非 0 退出**：此时内存状态已不可信，交给 `--restart` 重建。
 *   · `main()` 自身 reject（配置错误 / manifest 拒启 / 抢注冲突）⇒ 打印堆栈后退出 1。
 */
import { mkdirSync } from 'node:fs'

type HostLogger = { warn: (fields: Record<string, unknown>, message: string) => void; error: (fields: Record<string, unknown>, message: string) => void }

/** 可单测的最小宿主接口（回归脚本注入假实现即可，不需要起真进程） */
export interface HostProcessDeps {
  on: (event: 'unhandledRejection' | 'uncaughtException', handler: (error: unknown) => void) => void
  exit: (code: number) => void
  write: (text: string) => void
  logger?: HostLogger | undefined
}

function describe(error: unknown): { detail: string; stack: string | undefined } {
  if (error instanceof Error) return { detail: error.message, stack: error.stack }
  return { detail: String(error), stack: undefined }
}

/**
 * 安装进程级兜底（**幂等**：重复调用只装一次）。
 *
 * @returns 是否本次真的装上了（回归断言用）
 */
export function installProcessGuards(deps: HostProcessDeps): boolean {
  const state = deps as HostProcessDeps & { __hostGuardsInstalled?: boolean }
  if (state.__hostGuardsInstalled === true) return false
  state.__hostGuardsInstalled = true

  deps.on('unhandledRejection', (error) => {
    const { detail, stack } = describe(error)
    // ⚠️ **不退出**：后台 Promise 的失败是"这一步没成功"，不是"进程坏了"。
    deps.logger?.error({ event: 'unhandled-rejection', detail, stack }, '未处理的 Promise rejection（继续运行；按需在上游补 catch）')
    if (deps.logger === undefined) deps.write(`[sandbox-host] unhandledRejection（继续运行）：${detail}\n`)
  })
  deps.on('uncaughtException', (error) => {
    const { detail, stack } = describe(error)
    // 同步抛到顶层的异常 ⇒ 内存状态不可信，让 `--restart` 重建（容器不会停在"假 running"）
    deps.logger?.error({ event: 'uncaught-exception', detail, stack }, '未捕获异常：进程退出（--restart 重建）')
    if (deps.logger === undefined) deps.write(`[sandbox-host] uncaughtException：${detail}\n`)
    deps.exit(1)
  })
  return true
}

/**
 * 入口包装：装兜底 → 跑 `main` → `main` 自己 reject 就打印并退出 1。
 *
 * 注意 `process.on` 在 `main()` 之前装：`main` 里 `void` 掉的后台 Promise 才有人接。
 */
export function startHostProcess(main: () => Promise<void>, deps?: Partial<HostProcessDeps>): void {
  const resolved: HostProcessDeps = {
    on: (event, handler) => process.on(event, handler),
    exit: (code) => process.exit(code),
    write: (text) => process.stderr.write(text),
    ...deps,
  }
  installProcessGuards(resolved)
  main().catch((error: unknown) => {
    const { detail, stack } = describe(error)
    resolved.write(`sandbox-host 启动失败：${stack ?? detail}\n`)
    resolved.exit(1)
  })
}

/**
 * 启动期目录兜底：`SANDBOX_HOST_STATE_ROOT` 及其 toolbox / agent 子目录必须可写。
 *
 * 为什么在进程里做：容器镜像里已 `install -d` 过，但**宿主 bind 覆盖**（多机部署的常态）时
 * 宿主机上可能根本没建目录 —— docker 对不存在的 bind 源会静默建一个空目录，
 * 而 toolbox / agent 物化根在 stateRoot 下，缺了会在 bootstrap 里反复失败。
 * 建不出来 ⇒ 返回 `false`（调用方按配置错误拒启），**不要**降级成"跑到一半才发现"。
 */
export function ensureStateRoots(roots: readonly string[]): { ok: true } | { ok: false; detail: string } {
  for (const root of roots) {
    try {
      mkdirSync(root, { recursive: true, mode: 0o755 })
    } catch (error) {
      return { ok: false, detail: `${root}：${describe(error).detail}` }
    }
  }
  return { ok: true }
}
