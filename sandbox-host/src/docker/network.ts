/**
 * 专用 internal bridge（P1-25b-3；设计稿 §六「`sandbox-host/src/docker/**`」＋ v1 `network.ts` 的同一条纪律）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 只做三件事
 * ─────────────────────────────────────────────────────────────────────
 *   ① `docker network inspect <name>` 看它在不在、`Internal` 是不是 true；
 *   ② 不在 ⇒ `docker network create --internal`；
 *   ③ 在但**不是 internal** ⇒ **不修**，返回 `not-internal` 让 `lifecycle` 拒建
 *      —— 一条能出公网的 bridge 会让"两条白名单出口"整个失效（§四 3），这是**不能**静默接受的状态。
 *
 * ★ 为什么 host 自己建网络而不是让部署脚本建：容器是 host 建的，网络是容器的前提（`create` 时不存在
 *   就直接 `command-failed`，错误信息还只有一行 `network not found`）。让 host 保证它存在，出问题时
 *   日志里能指到本文件。
 */

export type NetworkReady =
  | { ok: true; created: boolean }
  | { ok: false; reason: 'not-internal' | 'docker-unavailable' | 'command-failed'; detail: string }

/** `docker network inspect --format '{{json .}}'` 的一小段 */
export interface NetworkInspect {
  name: string
  internal: boolean
  driver: string
}

/** 解析 `docker network inspect --format '{{json .}}' <name>`（不存在 ⇒ `undefined`） */
export function parseNetworkInspect(raw: string): NetworkInspect | undefined {
  let decoded: unknown
  try {
    decoded = JSON.parse(raw)
  } catch {
    return undefined
  }
  const row = Array.isArray(decoded) ? (decoded[0] as unknown) : decoded
  if (typeof row !== 'object' || row === null) return undefined
  const data = row as { Name?: unknown; Internal?: unknown; Driver?: unknown }
  if (typeof data.Name !== 'string' || data.Name === '') return undefined
  return { name: data.Name, internal: data.Internal === true, driver: typeof data.Driver === 'string' ? data.Driver : 'bridge' }
}

/**
 * 确保网络存在且是 internal。
 *
 * ⚠️ 用 runner 直调而不挂在 {@link DockerClient} 上：网络是**一次性启动动作**（不是热路径），放进客户端
 *   会让那个类的每个方法都要"顺便"支持网络语义。这里只用 `CommandRunner`，回归照样能注入。
 */
export async function ensureInternalNetwork(input: {
  name: string
  run: (args: readonly string[]) => Promise<{ code: number | null; stdout: string; stderr: string; spawnError: string | undefined }>
}): Promise<NetworkReady> {
  const inspect = await input.run(['network', 'inspect', '--format', '{{json .}}', input.name])
  if (inspect.spawnError !== undefined) return { ok: false, reason: 'docker-unavailable', detail: inspect.spawnError }
  if (inspect.code === 0) {
    const parsed = parseNetworkInspect(inspect.stdout)
    if (parsed === undefined) return { ok: false, reason: 'command-failed', detail: `network inspect 的输出不是 JSON（${input.name}）` }
    if (!parsed.internal) {
      return {
        ok: false,
        reason: 'not-internal',
        detail: `网络 ${input.name} 已存在但**不是** internal —— 它能出公网，拒绝在它上面建沙箱（§四 3）。请人工确认后改名或重建该网络`,
      }
    }
    return { ok: true, created: false }
  }
  // 不存在 ⇒ 建（`--internal` 是硬要求：没有它，容器能直连公网）
  const created = await input.run(['network', 'create', '--driver', 'bridge', '--internal', input.name])
  if (created.spawnError !== undefined) return { ok: false, reason: 'docker-unavailable', detail: created.spawnError }
  if (created.code !== 0) {
    const first = created.stderr.split('\n').map((line) => line.trim()).find((line) => line !== '') ?? `exit ${String(created.code)}`
    // 竞态：两个并发调用都可能走到 create，第二个会拿 `already exists` ⇒ 再 inspect 一次即可
    if (/already exists/i.test(created.stderr)) {
      const again = await input.run(['network', 'inspect', '--format', '{{json .}}', input.name])
      const parsed = again.code === 0 ? parseNetworkInspect(again.stdout) : undefined
      if (parsed !== undefined) {
        if (parsed.internal) return { ok: true, created: false }
        // 并发里"别人刚建出来"的这条**不是** internal：同样不能静默接受（§四 3）
        return {
          ok: false,
          reason: 'not-internal',
          detail: `网络 ${input.name} 已存在但**不是** internal —— 它能出公网，拒绝在它上面建沙箱（§四 3）。请人工确认后改名或重建该网络`,
        }
      }
    }
    return { ok: false, reason: 'command-failed', detail: first }
  }
  return { ok: true, created: true }
}

/** 给 `DockerClient` 的 runner 包一层（`lifecycle` 用它，避免把 dockerBin 传两遍） */
export function networkRun(input: { dockerBin: string; run: (command: string, args: readonly string[]) => Promise<{ code: number | null; stdout: string; stderr: string; spawnError: string | undefined }> }): (args: readonly string[]) => Promise<{ code: number | null; stdout: string; stderr: string; spawnError: string | undefined }> {
  return (args) => input.run(input.dockerBin, args)
}
