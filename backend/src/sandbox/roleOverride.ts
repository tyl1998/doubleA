/**
 * 沙箱角色：路由网关 / 业务后端（P1-14 · R1 部署编排）
 *
 * 依据：`docs/子方案/沙箱多机部署.md` §八 1（后端容器硬约束）/ §八 2（每台机器上跑什么）/ §八 3（拓扑）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么需要它
 * ─────────────────────────────────────────────────────────────────────
 * R1 的部署形态是：**每台机器一个后端实例** + **一个（或 ≥2 副本的）路由网关**，两者用**同一个镜像**、
 * 只换启动命令（`router/main.ts` 文件头早已这么定）。可是"换启动命令"并不足以区分它们：
 *
 *   · `infra/.env` 是**三台共用**的（`shared.env`）⇒ 网关容器也会读到 `SANDBOX_IMAGE` /
 *     `SANDBOX_EGRESS_PROXY_URL` / `WORKSPACE_ROOT` 这些**只对后端有意义**的键；
 *   · 网关若照着配置跑沙箱，就会写 `sandbox:host` / 调 Docker、
 *     起 reaper（跨机误杀）、起 listener —— 全是**错**的，而且错得很安静（网关"看起来很健康"）。
 *
 * 所以网关进程必须能**显式声明"我不是沙箱宿主"**，把"本进程要不要碰沙箱"的判据收敛到一处。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 判据（刻意的两条，按优先级）
 * ─────────────────────────────────────────────────────────────────────
 *   ① `DOUBULEA_SANDBOX_ROLE=router|backend` 显式声明（compose 里给网关写 `router`）；
 *   ② 未声明时默认 `backend`（v2 控制面不需要 Docker；网关必须显式声明 `router`）。
 *
 * ★ P1-25e-4：删除了 v1 的"本机 Docker 可达 + SANDBOX_IMAGE"推断 —— 控制面不再碰 docker.sock，
 *   再拿 socket 当角色判据会把没有 socket 的正常控制面误判成网关。
 *
 * ⚠️ 覆盖是**就地改写配置单例**（`config.sandbox.enabled`），由进程入口在**第一次有人读它之前**调用，
 *    而不是让每个消费方各自再判一次"角色"；消费方仍只按既有的 `enabled` / `image` 口径判断。
 */

/** `DOUBULEA_SANDBOX_ROLE` 的合法值 */
export const SANDBOX_ROLES = ['backend', 'router'] as const
export type SandboxRole = (typeof SANDBOX_ROLES)[number]

/** 本进程的沙箱角色（`backend` = 沙箱宿主；`router` = 纯转发进程，不碰本机沙箱） */
export interface SandboxRoleDecision {
  role: SandboxRole
  /** 为什么这么判（写日志用；`explicit` = 显式声明，`inferred` = 推断） */
  source: 'explicit' | 'inferred'
  reason: string
}

/**
 * 判"本进程是不是网关"：只看显式声明。
 *
 * v2 的控制面**没有 Docker**，所以不能再拿 docker.sock 推断角色：
 *   · 显式 `DOUBULEA_SANDBOX_ROLE=router` ⇒ 网关；
 *   · 显式 `backend` 或未声明 ⇒ 业务后端（默认）。
 * 取值无法识别时按**网关**处理（宁可少做，不抢实例名 / 不登记 host / 不起 listener）。
 */
export function detectSandboxRole(env: NodeJS.ProcessEnv = process.env): SandboxRoleDecision {
  const declared = (env.DOUBULEA_SANDBOX_ROLE ?? '').trim().toLowerCase()
  if (declared === 'backend' || declared === 'router') {
    return { role: declared, source: 'explicit', reason: `DOUBULEA_SANDBOX_ROLE=${declared}` }
  }
  if (declared !== '') {
    return {
      role: 'router',
      source: 'inferred',
      reason: `DOUBULEA_SANDBOX_ROLE 取值无法识别（${declared}）⇒ 按非宿主运行（只允许 backend / router）`,
    }
  }
  return { role: 'backend', source: 'inferred', reason: '未声明角色 ⇒ v2 默认业务后端（网关必须显式声明 router）' }
}

/** 沙箱角色的**覆盖结果**（`enabled` = 覆盖后是否启用沙箱） */
export interface SandboxRoleOverride {
  decision: SandboxRoleDecision
  /** 覆盖前 `config.sandbox.enabled` 的值（写日志：区分"本来就是关的"与"被本模块关掉"） */
  wasEnabled: boolean
  enabled: boolean
}

/**
 * 把角色判据**写进配置对象**（唯一落点）。
 *
 * ⚠️ 只改 `enabled`，不动其它字段：`manager.ts` / `reaper.ts` / `listener.ts` 都先看 `enabled`
 *    （"未配置镜像即跳过沙箱"的既有口径），所以这一次改写就足以让网关进程**不抢实例名、不起
 *    reaper、不起 listener**，而不需要它们各自知道"角色"这个概念。
 *
 * @param sandbox  `config.sandbox`（就地改写 —— 配置对象是单例，与各消费方共享同一个引用）
 */
export function applySandboxRoleOverride(
  sandbox: { enabled: boolean },
  env: NodeJS.ProcessEnv = process.env,
): SandboxRoleOverride {
  const decision = detectSandboxRole(env)
  const wasEnabled = sandbox.enabled
  // 网关恒不碰沙箱（业务后端的沙箱能力由部署形态决定，不再有 chatbot / taskAgent 档位）。
  if (decision.role === 'router') sandbox.enabled = false
  return { decision, wasEnabled, enabled: sandbox.enabled }
}
