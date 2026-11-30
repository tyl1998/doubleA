/**
 * 沙箱回调中转的路由契约（P1-25b-5；设计稿 §9「回调、工具代理与凭据」）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §9（容器 → host listener → gateway 内部回调入口 →
 *      控制面；确认类回调按 `chat.active.controlPlaneId` 粘性，控制信号**不粘**）、
 *      §四 粘性清单（`chat` / `stream` / `regenerate` / `/open/v1/**` + 确认类回调）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 这条链路有三段，判据只有一份
 * ─────────────────────────────────────────────────────────────────────
 * ```
 * 容器（SANDBOX_BACKEND_URL = host listener）──/api/sandbox/*──▶ host
 *   host：原样转发到 gateway 的内部回调入口（保留 x-sandbox-token，附 host 签名）
 * gateway：按下面的分类表选控制面副本（确认类 ⇒ chat.active 的持有者；其余 ⇒ 任选健康副本）
 * 控制面：/internal/sandbox/* 反代回 v1 的同一条沙箱代理链（token / 归属 / danger 判定都在那里）
 * ```
 *
 * ⚠️ **为什么必须集中在这里**：分类表要是散在 host / gateway / 控制面各写一份，一处漏掉
 *   `/api/sandbox/builtin/call` 的症状就是"多副本下危险工具一律 `NO_CHANNEL` 按未执行拒"，
 *   而**没有任何报错**（设计稿 §十二 风险表头一条）。
 *
 * ★ 本文件**零 IO**：只做路径判定与常量，host（转发白名单）、网关（粘性分类）、控制面（内部入口
 *   白名单）三方共用同一份。
 */

/**
 * 容器回调路径的根（容器里的 `SANDBOX_BACKEND_URL` 指向 host listener，路径与 v1 逐字相同）。
 *
 * ⚠️ 不要让容器改成别的路径：引擎侧扩展与 v1 共用同一批 URL（`/api/sandbox/mcp/tools`、
 *   `/api/sandbox/workspace/read` …），改路径等于两侧同时升级。
 */
export const SANDBOX_CALLBACK_PREFIX = '/api/sandbox'

/**
 * 控制面的**内部**回调入口（只给 host 转发用；不挂用户会话、不走 Cookie）。
 *
 * 为什么是独立前缀而不是复用 `/api/sandbox/*`：控制面的公网 listener 上**故意没有** `/api/sandbox/*`
 * （v1 定案，暴露面收敛），网关也不可能把一个只存在于另一个 listener 的路径转发过去。
 * ⇒ 内部入口 = `/internal/sandbox/*`，由控制面反代回 v1 的同一套 handler（判据只有那一条链）。
 */
export const SANDBOX_CALLBACK_INTERNAL_PREFIX = '/internal/sandbox'

/** 路径 → 内部入口（`/api/sandbox/x` ⇒ `/internal/sandbox/x`；不在前缀下 ⇒ `undefined`） */
export function sandboxInternalCallbackPath(pathname: string): string | undefined {
  const path = pathnameOnly(pathname)
  if (path === SANDBOX_CALLBACK_PREFIX) return SANDBOX_CALLBACK_INTERNAL_PREFIX
  if (!path.startsWith(`${SANDBOX_CALLBACK_PREFIX}/`)) return undefined
  return `${SANDBOX_CALLBACK_INTERNAL_PREFIX}${path.slice(SANDBOX_CALLBACK_PREFIX.length)}`
}

/** 内部入口 → 容器路径（反向，控制面反代时用；不在前缀下 ⇒ `undefined`） */
export function sandboxContainerCallbackPath(pathname: string): string | undefined {
  const path = pathnameOnly(pathname)
  if (path === SANDBOX_CALLBACK_INTERNAL_PREFIX) return SANDBOX_CALLBACK_PREFIX
  if (!path.startsWith(`${SANDBOX_CALLBACK_INTERNAL_PREFIX}/`)) return undefined
  return `${SANDBOX_CALLBACK_PREFIX}${path.slice(SANDBOX_CALLBACK_INTERNAL_PREFIX.length)}`
}

/**
 * **会向用户提问**的调用路径（设计稿 §9：`/api/sandbox/mcp/call` 与 `/api/sandbox/builtin/call`
 * 里"代理代问确认"的那两支）。
 *
 * ⚠️ 粒度是**路径**而不是"这次调用到底危不危险"：网关不读 body（按流透传）、更不可能知道
 *   MCP 工具的风险等级 —— 而"粘错"的代价只有"确认请求落到别的那台、拿 `NO_CHANNEL`"，
 *   "粘对"的代价是零（同一台控制面处理它自己的会话）。所以**整条路径**一律粘性。
 */
export const SANDBOX_CONFIRMATION_CALLBACK_PATHS: readonly string[] = Object.freeze([
  '/api/sandbox/mcp/call',
  '/api/sandbox/builtin/call',
])

/**
 * **控制信号**（`stop` / `steer` / `confirm` / `auto-approve`）的路径。
 *
 * 它们**不粘**（设计稿 §四）：信号写在 Redis，任一控制面副本都能处理；把它们塞进粘性清单
 * 只会让"持有流的那台刚死"变成"确认也点不动"。
 *
 * ⚠️ 这些路径目前由容器经 host 直接打到后端（v1 形态）或由扩展走 `/chat` 链路的停止信号；
 *   这里列出来是为了**显式声明不粘** —— 粘性判定是"白名单命中才粘"，所以清单本身不参与判断，
 *   只作为回归与文档的单一出处（`identity:regression` 钉住"它们不在粘性集合里"）。
 */
export const SANDBOX_CONTROL_SIGNAL_PATHS: readonly string[] = Object.freeze([
  '/api/sandbox/stop',
  '/api/sandbox/steer',
  '/api/sandbox/confirm',
  '/api/sandbox/auto-approve',
])

/**
 * 一条容器回调请求的路由分类结论。
 *
 *   · `sticky` —— 必须落在持有该会话流的控制面（确认类回调；`conversationId` 取自
 *     `x-sandbox-token` 对应的 `chat.active` 键，由网关查目录）；
 *   · `round-robin` —— 任选健康副本（工具清单、工作区读写、git 凭据、控制信号……）；
 *   · `reject` —— 不是容器回调路径（host 不该把其它路径转进来）。
 */
export type SandboxCallbackDispatch =
  | { kind: 'sticky'; reason: 'confirmation' }
  | { kind: 'round-robin'; reason: 'stateless' | 'control-signal' }
  | { kind: 'reject'; reason: 'not-a-sandbox-callback' }

/**
 * 容器回调的分类（**纯函数**；host 转发白名单、网关粘性表共用）。
 *
 * @param method   HTTP 方法（大写小写都收；目前所有回调都是 POST）
 * @param pathname 请求路径（可带 query；函数自己剥）
 */
export function classifySandboxCallback(method: string, pathname: string): SandboxCallbackDispatch {
  const path = pathnameOnly(pathname)
  if (path !== SANDBOX_CALLBACK_PREFIX && !path.startsWith(`${SANDBOX_CALLBACK_PREFIX}/`)) {
    return { kind: 'reject', reason: 'not-a-sandbox-callback' }
  }
  if (method.toUpperCase() !== 'POST') return { kind: 'round-robin', reason: 'stateless' }
  if (SANDBOX_CONFIRMATION_CALLBACK_PATHS.includes(path)) return { kind: 'sticky', reason: 'confirmation' }
  if (SANDBOX_CONTROL_SIGNAL_PATHS.includes(path)) return { kind: 'round-robin', reason: 'control-signal' }
  return { kind: 'round-robin', reason: 'stateless' }
}

/** 该请求是否**必须**落在持有会话流的控制面（网关粘性判据） */
export function isStickySandboxCallback(method: string, pathname: string): boolean {
  return classifySandboxCallback(method, pathname).kind === 'sticky'
}

/** 从路径里剥掉 query/hash，并容忍绝对 URL（与 `shared/src/router.ts#pathnameOnly` 同口径） */
function pathnameOnly(pathname: string): string {
  let path = pathname
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/iu.exec(path)
  if (scheme !== null) path = path.slice(scheme[0].length)
  const cut = Math.min(...[path.indexOf('?'), path.indexOf('#')].filter((index) => index >= 0), path.length)
  return cut > 0 ? path.slice(0, cut) : path
}
