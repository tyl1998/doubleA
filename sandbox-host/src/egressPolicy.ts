/**
 * egress 策略的**本地落盘**（P1-25b-5；设计稿 §9「出网策略由控制面下发，不由 host 读库」）。
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §9（控制面在 `setEgressPolicy` 与周期心跳里把
 *      解析后的 `{allow, deny, modelHosts, revision}` 推给**每个已注册 host（含 `ready=false`）**；
 *      host 原子写入本地策略文件，egress 侧车热重载；host 回报 `appliedRevision`）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 一条规则：**host 不读库、不解析 scope**
 * ─────────────────────────────────────────────────────────────────────
 * v1 的 `egress-up.sh` 用 `docker exec pg psql` 直读 `egress_policy` + `model_providers`，再把
 * scope 解析成两张表写进策略文件。v2 里后半段（解析 + 注入模型池主机）留在**控制面**
 * （`services/egressPolicy.service.ts#resolveEgressForHosts`），host 只做三件机械的事：
 *
 *   ① **形状校验**（`shared#hostEgressPolicySchema`）—— 策略是控制面签过名的请求体，形状不对就拒；
 *   ② **单调守门**：`revision` 比已应用的小 ⇒ **不覆盖**（并发的两次下发、或控制面回滚后又追上，
 *      都可能让旧的 revision 晚到）。回 `appliedRevision=<当前的>`，让控制面看到"滞后"而不是"已应用"；
 *   ③ **原子落盘**（临时文件 + `fsync` + `rename`）：egress 侧车每 5s 轮询这个路径，
 *      `rename` 保证它**永远读到一个完整的 JSON**（写一半被读到 ⇒ 代理拿空表 ⇒ 可能变成"全放行"）。
 *
 * ⚠️ 代理侧的精确定义见 `infra/scripts/egress-proxy.mjs`（零依赖 .mjs，不引仓内代码）：
 *   策略文件的形状就是 `{allow,deny,modelHosts}` 三个数组 —— 与 v1 `write_policy_file` 逐字相同
 *   （`revision` 不写进去：代理不认识它，写进去只会让"文件变了"多一个无意义的原因）。
 */

import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { hostEgressPolicySchema, type HostEgressPolicy } from '@doubulea/shared'

/** egress 侧车认识的策略文件形状（`egress-proxy.mjs#loadPolicy`） */
export interface EgressPolicyFile {
  allow: string[]
  deny: string[]
  modelHosts: string[]
}

/** 一次应用的结果（进 `hostEgressPolicyResultSchema`） */
export interface EgressApplyResult {
  ok: boolean
  /** 应用后的 revision（`ok=false` 且原因是"revision 倒退"时 = 当前的 revision） */
  appliedRevision: number
  reason?: 'stale-revision' | 'write-failed'
  detail?: string
}

/**
 * 策略文件的**磁盘写入口**（注入点：回归脚本用内存实现，不碰真文件系统）。
 *
 * `write(path, text)` 必须是**原子的**（临时文件 + rename）；真实现见 {@link writeFileAtomically}。
 */
export type PolicyFileWriter = (path: string, text: string) => void

/** 真实现：同目录临时文件 + `fsync` + `rename`（跨设备 rename 才会失败，这里同目录） */
export function writeFileAtomically(path: string, text: string): void {
  // ⚠️ 宿主冷启动时 `{STATE_ROOT}/egress/` 往往还不存在（`workspaces` 是另一条链路建的）：
  //    不建目录会让每拍下发都 `ENOENT ... policy.json.tmp`（2026-11-25 实测）。
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, text, { encoding: 'utf8' })
  renameSync(tmp, path)
}

/**
 * egress 策略管理器的配置。
 *
 * `policyFile` = `{policyDir}/policy.json`（与侧车的只读挂载点对应；见 `config.ts#egress`）。
 */
export interface EgressPolicyManagerOptions {
  policyFile: string
  /** 起始 revision（重启后从 0 开始；控制面会以小间隔重推，不必持久化） */
  initialRevision?: number
  write?: PolicyFileWriter
  log?: (level: 'info' | 'warn', fields: Record<string, unknown>, message: string) => void
}

/**
 * 策略的**当前已应用状态**（进程内）。host 重启后回到 0 ⇒ 控制面下一拍心跳重推 —— 这正是
 * "host 不持久化 revision"的理由：持久化会让"host 换机 / 清理磁盘"变成"策略永远滞后"。
 */
export interface EgressPolicyManager {
  /** 当前已应用的 revision（注册值 / 管理页回报用；未应用过任何策略 ⇒ `initialRevision`） */
  appliedRevision(): number
  /** 当前策略（`undefined` = 还没下发过；侧车此时按"全拒"跑，见设计稿 §3.3 第 2 步） */
  current(): EgressPolicyFile | undefined
  /** 应用一次下发（形状由调用方过 schema；本函数只做单调守门 + 落盘） */
  apply(policy: HostEgressPolicy): EgressApplyResult
  /** 策略文件路径（诊断 / 侧车挂载点核对用） */
  policyFilePath(): string
}

/**
 * 造一个策略管理器。
 *
 * ⚠️ **首次下发也写文件**（哪怕 revision 相等）：host 重启后 `appliedRevision=0`，控制面可能
 * 用同一个 revision 重推；把它当"重复"跳过会让侧车在 host 重启后一直读旧文件。
 * 判据因此是"**`revision` 严格小于当前**才拒"，相等时覆盖写（幂等）。
 */
export function createEgressPolicyManager(options: EgressPolicyManagerOptions): EgressPolicyManager {
  const write = options.write ?? writeFileAtomically
  let revision = options.initialRevision ?? 0
  let policy: EgressPolicyFile | undefined
  let seeded = false

  return {
    appliedRevision: () => revision,
    current: () => (policy === undefined ? undefined : { allow: [...policy.allow], deny: [...policy.deny], modelHosts: [...policy.modelHosts] }),
    policyFilePath: () => options.policyFile,
    apply(input) {
      const parsed = hostEgressPolicySchema.safeParse(input)
      if (!parsed.success) {
        // 形状不对是**调用方**的错（控制面已过同一份 schema）——不写文件、不动 revision
        return { ok: false, appliedRevision: revision, reason: 'write-failed', detail: 'invalid-shape' }
      }
      const next = parsed.data
      if (seeded && next.revision < revision) {
        options.log?.('warn', { event: 'egress-policy-stale', incoming: next.revision, applied: revision }, '收到更旧的 egress 策略 revision —— 不覆盖')
        return { ok: false, appliedRevision: revision, reason: 'stale-revision' }
      }
      const file: EgressPolicyFile = {
        allow: [...next.allow],
        deny: [...next.deny],
        modelHosts: [...next.modelHosts],
      }
      try {
        write(options.policyFile, `${JSON.stringify(file)}\n`)
      } catch (error) {
        options.log?.('warn', { event: 'egress-policy-write-failed', detail: error instanceof Error ? error.message : String(error) }, 'egress 策略文件写失败')
        return { ok: false, appliedRevision: revision, reason: 'write-failed', detail: error instanceof Error ? error.message : String(error) }
      }
      revision = next.revision
      policy = file
      seeded = true
      options.log?.('info', { event: 'egress-policy-applied', revision, allow: file.allow.length, deny: file.deny.length, modelHosts: file.modelHosts.length }, 'egress 策略已落盘（侧车 ≤5s 热重载）')
      return { ok: true, appliedRevision: revision }
    },
  }
}
