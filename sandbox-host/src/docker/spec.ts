/**
 * `SandboxSpec` → `docker create` 的 argv（P1-25b-3；设计稿 §3.2「host 自己翻译，控制面只给规格」）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么是"纯函数 → argv"，而不是 `ContainerCreateOptions`
 * ─────────────────────────────────────────────────────────────────────
 *   · **可测**：`capacity:regression` 要在没有 docker 的机器上逐条断言 `/work` 挂了几条、`--label` 打了几个、
 *     `--tmpfs` 的 `uid=` 在不在 —— 一个 `string[]` 比一个嵌套对象好读也好断言。
 *   · **不引 dockerode**：host 的 docker 通路是 CLI（`docker/client.ts` 的头注）；CLI 的 argv 就是
 *     唯一的"类型"，多一层对象只会让两边的字段名漂移。
 *
 * ★ 安全加固项**逐条对齐 v1 `backend/src/sandbox/spec.ts#buildSandboxContainerSpec`**（那里每一条都有实测
 *   记录，理由不再重抄）：只读 rootfs、`--cap-drop ALL`、`no-new-privileges`、内存/交换相等、`--cpus`、
 *   `--pids-limit`、`/tmp` 与 `$HOME` 两个 tmpfs（`$HOME` **必须带 uid/gid**，否则 agent 写不动自己的家目录）。
 *   ⚠️ 刻意**没有** `--storage-opt size=`：本机守护进程直接拒绝（overlay 非 xfs+pquota），理由同 v1。
 *
 * ★ 挂载只有两条来源，**顺序固定**：
 *     ① 工作区（`spec.workspacePath`，或调用方把 target=`/work` 的那条塞进了 `spec.mounts`）；
 *     ② `spec.mounts` 里其余的只读材料（skill 副本 / toolbox / agent 物化目录都在这里）。
 *   重复挂同一个 target 会让 docker 报 `Duplicate mount point` —— 那时容器**建不出来**，而控制面只会看到
 *   `command-failed`。⇒ {@link sandboxSpecMounts} 先按 target 去重（工作区优先），再拼 argv。
 *
 * ★ **不写 env 到日志**：`spec.env` 里有 LLM Key / git token（设计稿 §九）⇒ 这里只把它们交给 docker，
 *   本文件不产出任何可打印的副本；`lifecycle` 的日志只记 key 的**数量**。
 */

import {
  SANDBOX_SPEC_AGENT_HOME,
  SANDBOX_SPEC_AGENT_TOOLS_DIR,
  SANDBOX_SPEC_AGENT_UID,
  SANDBOX_SPEC_LABEL,
  SANDBOX_SPEC_ROLE_VALUE,
  SANDBOX_SPEC_TOOLBOX_DIR,
  SANDBOX_SPEC_USER_HOME,
  SANDBOX_SPEC_WORK_DIR,
  sandboxSpecToLabels,
  type SandboxMount,
  type SandboxSpec,
} from '@doubulea/shared'

/** 容器命名前缀（`doubulea-sandbox-{conversationId}`）—— 与 v1 的容器名习惯一致，便于 `docker ps` 里认 */
export const SANDBOX_CONTAINER_NAME_PREFIX = 'doubulea-sandbox-'

/**
 * 容器名（**确定性**：同一会话永远同名）。
 *
 * ★ 为什么必须有名字：`create` 的幂等最后一道闸是"**容器名冲突**"（`docker/client.ts#isNameConflict`）。
 *   只靠 label 去重时，两个控制面副本在"各自查完没找到"与"各自 create"之间是**没有锁**的窗口（host 是
 *   单进程、但 HTTP 请求是并发的，`lifecycle` 里的 in-flight 表只覆盖同一个 host 进程内的并发）。
 *   名字让 docker 守护进程成为最终仲裁者：第二个 `docker create` 会失败，调用方改走"复用"。
 */
export function containerNameFor(conversationId: string): string {
  // docker 名字只允许 `[a-zA-Z0-9][a-zA-Z0-9_.-]*`；会话 id 是 uuid（含 `-`）⇒ 直接拼即可，
  // 但仍做一次清洗：万一有人把别的形状的 id 传进来，宁可名字变丑也别让 create 因为非法字符失败。
  const safe = conversationId.replace(/[^a-zA-Z0-9_.-]/gu, '-').replace(/^[^a-zA-Z0-9]+/u, '')
  return `${SANDBOX_CONTAINER_NAME_PREFIX}${safe === '' ? 'unknown' : safe.slice(0, 120)}`
}

/** 一条最终的挂载（`source` / `target` 都是绝对路径） */
export interface ResolvedMount {
  source: string
  target: string
  readOnly: boolean
}

/**
 * 规格 → 挂载表（**唯一推导**：argv 与回归断言都用它）。
 *
 * @returns 按"工作区优先、其余保持 `spec.mounts` 原顺序"排列；同一 target 只出现一次
 */
export function sandboxSpecMounts(spec: Pick<SandboxSpec, 'mounts' | 'workspacePath'>): ResolvedMount[] {
  const mounts: ResolvedMount[] = []
  const seen = new Set<string>()
  const push = (mount: SandboxMount): void => {
    if (seen.has(mount.target)) return
    seen.add(mount.target)
    mounts.push({ source: mount.source, target: mount.target, readOnly: mount.readOnly })
  }
  if (spec.workspacePath !== undefined) push({ source: spec.workspacePath, target: SANDBOX_SPEC_WORK_DIR, readOnly: false })
  for (const mount of spec.mounts) {
    // 老形态：调用方把工作区塞进了 `mounts`（b-3 之前没有 `workspacePath`）⇒ 仍然当工作区处理
    push(mount)
  }
  return mounts
}

/** 容器 env（`KEY=VALUE` 数组；**顺序 = `spec.env` 的键序**，便于回归逐条比对） */
export function sandboxSpecEnv(spec: Pick<SandboxSpec, 'env'>): string[] {
  return Object.entries(spec.env).map(([key, value]) => `${key}=${value}`)
}

export interface CreateArgvInput {
  spec: SandboxSpec
  /**
   * `docker create` 的镜像引用 —— **必须**是 `{repo}@{digest}`。
   *
   * ⚠️ 2026-11-27 实测：裸 top digest（`sha256:…`）在 Docker / OrbStack 下恒
   * `No such image`（top digest 是 manifest list 的摘要，不是本地镜像 ID）。
   * repo 只能由 host 从 manifest 的 `build.repos['runtime:<variant>']` 解析
   * （`ArtifactManager#repoFor`），控制面给的 `SandboxSpec` 是 digest-only。
   */
  image: string
  /** 容器名（缺省 {@link containerNameFor}） */
  name?: string
  /**
   * toolbox / agent 的物化目录（host 侧绝对路径）。
   * ⚠️ **只有 kernel 侧真的需要它**：toolbox 是只读 bind（git helper 的路径由 `spec.env.PATH` 指过去）；
   *   agent 的 seed/tools 目录名是 digest 派生的（`{agentRoot}/{hex}`），host 才知道 —— 控制面给的
   *   `spec.mounts` 里没有它们（那些目录在**宿主**上，不在控制面的视野里）。
   */
  toolboxPath?: string
  agentSeedPath?: string
  agentToolsPath?: string
}

/**
 * 建容器的完整 argv（`docker create <这些参数>`）。
 *
 * ⚠️ 返回值**含 env 里的秘密**（LLM Key / git token）⇒ **不许**进日志、不许进错误响应体：
 *   `lifecycle` 在失败时只回 `command-failed` + 清洗后的 stderr（docker 的报错不会回显 `-e` 的值）。
 */
export function sandboxCreateArgv(input: CreateArgvInput): string[] {
  const { spec } = input
  const args: string[] = []

  args.push('--name', input.name ?? containerNameFor(spec.conversationId))

  // ── label（四维 + role + conversation；**单一构造函数**在 shared，不在这里拼）───────────
  const labels = sandboxSpecToLabels(spec)
  for (const [key, value] of Object.entries(labels)) args.push('--label', `${key}=${value}`)

  // ── 工作目录 / env / cmd ────────────────────────────────────────────────────────────
  args.push('--workdir', SANDBOX_SPEC_WORK_DIR)
  for (const entry of sandboxSpecEnv(spec)) args.push('--env', entry)
  // 引擎桥要往 stdin 写 JSONL（与 v1 同口径）：`-i` 保持打开。
  // ⚠️ `-i` 只保证 OpenStdin=true；**StdinOnce=false 得靠 `docker run --detach`**（`docker create -i`
  //    恒为 true，无开关可改 —— 2026-12-09 实测）。CLI 分派见 `client.ts#create`。
  args.push('--interactive')

  // ── 网络（专用 internal bridge；host 保证它存在 —— 见 `docker/network.ts`）─────────────
  args.push('--network', spec.network.name)

  // ── 加固（逐条对齐 v1；理由见文件头）──────────────────────────────────────────────────
  args.push('--read-only')
  args.push('--cap-drop', 'ALL')
  args.push('--security-opt', 'no-new-privileges')
  const memBytes = spec.limits.memMb * 1024 * 1024
  args.push('--memory', String(memBytes))
  // ⚠️ `--memory-swap` 必须等于 `--memory`：不等时容器能用 swap 越过内存上限
  args.push('--memory-swap', String(memBytes))
  args.push('--cpus', String(spec.limits.cpu))
  args.push('--pids-limit', String(spec.limits.pids))
  args.push('--tmpfs', `/tmp:rw,nosuid,nodev,noexec,size=${String(spec.limits.tmpfsMb)}m`)
  args.push(
    '--tmpfs',
    `${SANDBOX_SPEC_USER_HOME}:rw,nosuid,nodev,size=${String(spec.limits.tmpfsMb)}m,uid=${String(SANDBOX_SPEC_AGENT_UID)},gid=${String(SANDBOX_SPEC_AGENT_UID)},mode=0755`,
  )

  // ── 挂载（`--mount` 语义，不用 `-v`：不会在宿主上"顺手"建目录）─────────────────────────
  const mounts = sandboxSpecMounts(spec)
  for (const mount of mounts) args.push('--mount', mountFlag(mount))
  // host 知道、控制面不知道的两条（物化目录在宿主上，按 digest 命名）
  if (input.toolboxPath !== undefined) args.push('--mount', mountFlag({ source: input.toolboxPath, target: SANDBOX_SPEC_TOOLBOX_DIR, readOnly: true }))
  if (input.agentSeedPath !== undefined) args.push('--mount', mountFlag({ source: input.agentSeedPath, target: SANDBOX_SPEC_AGENT_HOME, readOnly: true }))
  if (input.agentToolsPath !== undefined) args.push('--mount', mountFlag({ source: input.agentToolsPath, target: SANDBOX_SPEC_AGENT_TOOLS_DIR, readOnly: true }))

  // ── 镜像 + CMD（`--` 之后全是 CMD；`docker create` 用 `--` 分隔镜像与 CMD 是官方写法）─────
  args.push(input.image)
  if (spec.cmd !== undefined && spec.cmd.length > 0) args.push(...spec.cmd)
  return args
}

/** `{repo}@{digest}`（`docker create` 唯一可用的引用形状；缺 repo ⇒ `undefined`，调用方必须明确失败） */
export function sandboxImageRef(repo: string | undefined, digest: string): string | undefined {
  const trimmed = (repo ?? '').trim()
  return trimmed === '' ? undefined : `${trimmed}@${digest}`
}

/** `--mount` 的取值（`type=bind,src=…,dst=…[,readonly]` —— **不含空格**，避免 shell 拼接歧义） */
export function mountFlag(mount: ResolvedMount): string {
  return `type=bind,src=${mount.source},dst=${mount.target}${mount.readOnly ? ',readonly' : ''}`
}

/** label 表（给清道夫 / 对账用；与 `sandboxCreateArgv` 同一份来源，方便断言"没漏维"） */
export function specLabels(spec: SandboxSpec): Record<string, string> {
  return { ...sandboxSpecToLabels(spec), [SANDBOX_SPEC_LABEL.role]: SANDBOX_SPEC_ROLE_VALUE }
}
