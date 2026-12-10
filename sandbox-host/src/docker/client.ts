/**
 * Docker CLI 的唯一出口（P1-25b-3；设计稿 §3.2「执行面独占 Docker 生命周期」/ §六「`sandbox-host/src/docker/**`」）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么是 CLI，不是 `dockerode` 的 socket 客户端
 * ─────────────────────────────────────────────────────────────────────
 *   · b-2 已经用 CLI 做 `docker pull` / `docker image inspect` / `docker create|cp|rm`（`artifacts/**`），
 *     host 镜像里本来就装着 docker CLI、也本来就挂着 `docker.sock`；再引一个 HTTP-over-socket 的客户端
 *     只是把同一件事做两遍，而且多出一套版本协商与错误映射。
 *   · **可测**：`CommandRunner` 是注入的（`exec.ts`），回归能在没有 docker 的机器上逐条断言
 *     `create` 的 argv 形状、`start` 对"已经跑着"的容忍、`rm` 的 `--force` …… 不用起真容器。
 *
 * ★ **状态码就是判据**，但"`rm` 一个不存在的容器"与"`rm` 一个存在的容器"必须能分开：
 *   `docker rm` 对前者回非 0 并带 `No such container`。**只有这一条**被当作幂等成功（见 {@link isNoSuchContainer}），
 *   其余非 0 一律上报 —— "把失败当成功"会让控制面以为容器已经没了，然后在下一轮再建一套。
 *
 * ⚠️ 本文件**不做任何业务判断**（该不该建、label 合不合）—— 那些在 `lifecycle.ts` 与 `capacity.ts`。
 *   这里只回答"这条命令成没成、输出是什么"。
 */

import { isContainerDigest, readSandboxSpecLabels, SANDBOX_SPEC_LABEL, SANDBOX_SPEC_ROLE_VALUE, type HostContainerStates } from '@doubulea/shared'

import type { CommandRunner } from '../exec.js'

/** 一条 docker 命令的结局（`ok:false` 带原因；**永不抛**） */
export type DockerOutcome<T> = { ok: true; value: T } | { ok: false; reason: DockerFailureReason; detail: string; stderr: string }

export type DockerFailureReason =
  /** 起不来 docker（`ENOENT` / 权限） */
  | 'docker-unavailable'
  /** 命令回非 0（`NameConflict` / `No such container` 之外的都归这里） */
  | 'command-failed'
  /** 输出不是我们认得的形状（`docker ps --format` 的 JSON 坏掉 / `inspect` 读不出 label） */
  | 'unexpected-output'

export interface DockerClientOptions {
  runner: CommandRunner
  dockerBin?: string
}

/** `docker inspect` 里我们关心的那一小段（`docker inspect --format {{json .}}` 的产物） */
export interface ContainerInspect {
  id: string
  name: string
  running: boolean
  /** `created` / `running` / `exited` / `dead` / …（docker 自己的字符串，不映射） */
  status: string
  exitCode: number | null
  createdAt: string | null
  labels: Record<string, string>
  /** `RepoDigests`（`docker inspect` 的顶层字段；读不到就是空数组） */
  repoDigests: string[]
  /**
   * `Config.StdinOnce`：`true` ⇒ 本容器的 attach 一断开就关容器 stdin（引擎读到 EOF 就退）。
   * 旧版本 `docker create -i` 建出的容器是 `true`（坑），新 `docker run -d` 建的是 `false`。
   * 复用前据此自愈（见 `lifecycle#createUnlocked`）。
   */
  stdinOnce: boolean
}

/**
 * `run` 的输出（`docker run -d` 把 container id 打在 stdout）。
 *
 * ★ 为什么是 `docker run -d` 而不是 `docker create` + `docker start`：
 *   `docker create -i` **无法**产出 `StdinOnce=false`（CLI 没有对应开关，daemon 直接默认 `true`；
 *   2026-12-09 实测）。而 `StdinOnce=true` 意味着**我们这条 attach 一断开，容器 stdin 就被关掉** ⇒
 *   引擎（pi，容器主进程）读到 EOF 就 `exit 0` —— 这正是"停止会话即杀容器、下一条消息必 engine-exited"
 *   的根因。只有 `docker run -d`（`--detach`）会让 docker CLI 显式把 `StdinOnce` 置 `false`
 *   （实测：`docker create -i` ⇒ true，`docker run -d -i` ⇒ false）。设计稿一直是 `StdinOnce:false`
 *   （"断开不关容器 stdin，pi 原地等下一次 attach"是复用容器的前提），CLI 化的 v2 在这里踩了坑。
 */
export interface CreatedContainer {
  id: string
  /** docker 在名字冲突时回 `Conflict. The container name …`；调用方据此改走"复用" */
  nameConflict: boolean
}

/** 容器名冲突的判据（**唯一一处**：`create` 与 `lifecycle` 都看它） */
export function isNameConflict(stderr: string): boolean {
  return /Conflict\.\s*The container name/i.test(stderr) || /container name .* is already in use/i.test(stderr)
}

/** "容器不存在"的判据（**唯一一处**：`rm` / `start` / `inspect` 的容忍边界） */
export function isNoSuchContainer(stderr: string): boolean {
  return /No such container/i.test(stderr) || /No such object/i.test(stderr)
}

/** "镜像不存在"的判据（制品 GC 的幂等边界：已经删掉的目标不算失败） */
export function isNoSuchImage(stderr: string): boolean {
  return /No such image/i.test(stderr) || /No such object/i.test(stderr)
}

/** docker 的状态串 → 契约里的状态（映射**只此一处**：控制面据此决定"要不要 attach / 要不要重建"） */
export function mapContainerState(input: { running: boolean; status: string; exitCode: number | null; paused?: boolean }): HostContainerStates {
  if (input.paused === true) return 'unknown'
  if (input.running) return 'running'
  const status = input.status.trim().toLowerCase()
  if (status === 'created') return 'created'
  if (status === 'removing') return 'removing'
  if (status === 'exited' || status === 'dead') return 'exited'
  if (status === '') return input.exitCode === null ? 'unknown' : 'stopped'
  return 'unknown'
}

/**
 * `docker ps -a --format '{{json .}}'` 的一行 → 容器摘要。
 *
 * ⚠️ 这一行**只有 label 的平铺字符串**（`"a=b,c=d"`），没有 `RepoDigests` ⇒ `imageDigest` 先填 `null`，
 *    由 `lifecycle.reconcile` 对"需要上报"的那几条再 `inspect` 补上。反过来，若拿 `Image`（镜像 id）
 *    当 digest 填进去，控制面会把它和 manifest 的 top digest 比对——**永远不相等**，于是每轮都判定"不匹配"。
 */
export function parsePsLine(line: string): { containerId: string; state: HostContainerStates; labels: Record<string, string>; createdAt: number | null } | undefined {
  let decoded: unknown
  try {
    decoded = JSON.parse(line)
  } catch {
    return undefined
  }
  if (typeof decoded !== 'object' || decoded === null) return undefined
  const row = decoded as Partial<Record<'ID' | 'State' | 'Status' | 'Labels' | 'CreatedAt' | 'Names', unknown>>
  const id = typeof row.ID === 'string' ? row.ID.trim() : ''
  if (id === '') return undefined
  const labels = typeof row.Labels === 'string' ? parseLabelList(row.Labels) : {}
  const stateText = typeof row.State === 'string' ? row.State : typeof row.Status === 'string' ? row.Status : ''
  const created = typeof row.CreatedAt === 'string' ? Date.parse(row.CreatedAt) : Number.NaN
  return {
    containerId: id,
    state: mapContainerState({ running: stateText.toLowerCase() === 'running', status: stateText, exitCode: null }),
    labels,
    createdAt: Number.isFinite(created) ? created : null,
  }
}

/** `"a=b,c=d"` → `{a:'b', c:'d'}`（值里允许再有 `=`：只按**第一个**切） */
export function parseLabelList(raw: string): Record<string, string> {
  const labels: Record<string, string> = {}
  for (const item of raw.split(',')) {
    const trimmed = item.trim()
    if (trimmed === '') continue
    const index = trimmed.indexOf('=')
    if (index <= 0) continue
    labels[trimmed.slice(0, index)] = trimmed.slice(index + 1)
  }
  return labels
}

/** 带 `doubulea.role=sandbox` 的容器（**唯一判据**：清道夫 / 对账 / 孤儿上报都只看它） */
export function isSandboxContainer(labels: Readonly<Record<string, string>>): boolean {
  return labels[SANDBOX_SPEC_LABEL.role] === SANDBOX_SPEC_ROLE_VALUE
}

/**
 * 从 `docker inspect` 的 JSON 里读出一份 {@link ContainerInspect}。
 *
 * ⚠️ 用 **`RepoDigests` 里与本容器 `Image` 匹配的那一条**：多平台 manifest 的 `RepoDigests` 在某些
 *    docker 版本里会带**每条 tag 一条**（甚至带 `@sha256:` 的老 digest）。取第一条会把"另一个 tag 的
 *   digest"当成本容器的 —— 那是 `pickRepoDigest` 在 pull 侧已经踩过的坑，这里沿用"优先同 repo"的语义，
 *   但没有 repo 上下文 ⇒ 取**第一条**（`lifecycle` 把它当"排障参考"，不参与复用判据）。
 */
export function parseInspect(raw: string): ContainerInspect | undefined {
  let decoded: unknown
  try {
    decoded = JSON.parse(raw)
  } catch {
    return undefined
  }
  const row = Array.isArray(decoded) ? (decoded[0] as unknown) : decoded
  if (typeof row !== 'object' || row === null) return undefined
  const data = row as {
    Id?: unknown
    Name?: unknown
    Created?: unknown
    State?: { Running?: unknown; Status?: unknown; ExitCode?: unknown; Paused?: unknown }
    Config?: { Labels?: unknown; Image?: unknown; StdinOnce?: unknown }
    RepoDigests?: unknown
  }
  const id = typeof data.Id === 'string' ? data.Id : ''
  if (id === '') return undefined
  const labels: Record<string, string> = {}
  if (typeof data.Config?.Labels === 'object' && data.Config.Labels !== null) {
    for (const [key, value] of Object.entries(data.Config.Labels as Record<string, unknown>)) {
      if (typeof value === 'string') labels[key] = value
    }
  }
  const repoDigests = Array.isArray(data.RepoDigests) ? data.RepoDigests.filter((item): item is string => typeof item === 'string') : []
  return {
    id,
    name: typeof data.Name === 'string' ? data.Name.replace(/^\//u, '') : '',
    running: data.State?.Running === true,
    status: typeof data.State?.Status === 'string' ? data.State.Status : '',
    exitCode: typeof data.State?.ExitCode === 'number' ? data.State.ExitCode : null,
    createdAt: typeof data.Created === 'string' ? data.Created : null,
    labels,
    repoDigests,
    stdinOnce: data.Config?.StdinOnce === true,
  }
}

/** `RepoDigests` 里第一条**合法**的 top digest（读不到 ⇒ `null`；LABEL 上游 schema 允许 `null`） */
export function firstDigest(repoDigests: readonly string[]): string | null {
  for (const item of repoDigests) {
    const at = item.lastIndexOf('@')
    const digest = at < 0 ? '' : item.slice(at + 1)
    if (isContainerDigest(digest)) return digest
  }
  return null
}

/**
 * Docker CLI 客户端（**只包 docker 命令**；业务判据在调用方）。
 *
 * 每个方法都返回 {@link DockerOutcome}：调用方必须显式处理失败（没有"静默成功"的重载）。
 */
export class DockerClient {
  private readonly runner: CommandRunner
  private readonly dockerBin: string

  constructor(options: DockerClientOptions) {
    this.runner = options.runner
    this.dockerBin = options.dockerBin ?? 'docker'
  }

  /**
   * 建并启动沙箱容器：`docker run --detach`（`args` 由 `spec.ts` 拼，本类不碰 `SandboxSpec`）。
   *
   * ★ **必须是 `run -d` 而不是 `create` + `start`**：只有 `--detach` 能让 docker CLI 把
   *   `StdinOnce` 置 `false`（`docker create -i` 恒为 `true`，无开关可改 —— 见 {@link CreatedContainer}）。
   *   `StdinOnce=false` 是"attach 断开不关容器 stdin、引擎原地等下一轮"的前提。
   *
   * 原子性/幂等：
   *   · 进程启动失败（`run -d` 非 0）⇒ docker 可能留下一个 `created` 容器 ⇒ **按名字兜底删掉**再报失败
   *     （与旧 `create`→`start` 失败回滚同一条纪律：不留半成品）。
   *   · 名字冲突 ⇒ 不删（那不是我们的容器），交调用方走"按名复用"。
   */
  async create(args: readonly string[]): Promise<DockerOutcome<CreatedContainer>> {
    const result = await this.runner(this.dockerBin, ['run', '--detach', ...args])
    if (result.spawnError !== undefined) return failure('docker-unavailable', result.spawnError, result.stderr)
    const id = firstLine(result.stdout) ?? ''
    if (result.code !== 0) {
      if (isNameConflict(result.stderr)) return { ok: true, value: { id, nameConflict: true } }
      // `run -d` 起不来时 daemon 通常**已经建出容器**（`created` 状态）⇒ 按名字兜底删掉，避免留下占名/占盘的半成品
      const name = nameFlagOf(args)
      if (name !== undefined) await this.runner(this.dockerBin, ['rm', '--force', name]).catch(() => undefined)
      return failure('command-failed', firstLine(result.stderr) ?? `exit ${String(result.code)}`, result.stderr)
    }
    if (id === '') return failure('unexpected-output', 'docker run -d 没有输出容器 id', result.stderr)
    return { ok: true, value: { id, nameConflict: false } }
  }

  /** `docker start`（已经 running ⇒ 也算成功：这就是幂等） */
  async start(containerId: string): Promise<DockerOutcome<{ alreadyRunning: boolean }>> {
    const result = await this.runner(this.dockerBin, ['start', containerId])
    if (result.spawnError !== undefined) return failure('docker-unavailable', result.spawnError, result.stderr)
    if (result.code === 0) return { ok: true, value: { alreadyRunning: false } }
    if (isNoSuchContainer(result.stderr)) return failure('command-failed', `No such container: ${containerId}`, result.stderr)
    return failure('command-failed', firstLine(result.stderr) ?? `exit ${String(result.code)}`, result.stderr)
  }

  /** `docker stop`（不在 running ⇒ 也算成功；`No such container` 交由调用方判"目标已消失"） */
  async stop(containerId: string, timeoutSec?: number): Promise<DockerOutcome<{ noSuchContainer: boolean }>> {
    const args = ['stop', ...(timeoutSec === undefined ? [] : ['--time', String(Math.max(0, Math.floor(timeoutSec)))]), containerId]
    const result = await this.runner(this.dockerBin, args)
    if (result.spawnError !== undefined) return failure('docker-unavailable', result.spawnError, result.stderr)
    if (result.code === 0) return { ok: true, value: { noSuchContainer: false } }
    if (isNoSuchContainer(result.stderr)) return { ok: true, value: { noSuchContainer: true } }
    return failure('command-failed', firstLine(result.stderr) ?? `exit ${String(result.code)}`, result.stderr)
  }

  /**
   * `docker rm`（`--force` 可选）。
   *
   * ★ 容器不存在 ⇒ **成功**（幂等：控制面重试 `remove` 不该收到错误；§3.3「create/start/stop/remove 幂等」）。
   */
  async remove(containerId: string, options: { force?: boolean } = {}): Promise<DockerOutcome<{ alreadyGone: boolean }>> {
    const args = ['rm', ...(options.force === true ? ['--force'] : []), containerId]
    const result = await this.runner(this.dockerBin, args)
    if (result.spawnError !== undefined) return failure('docker-unavailable', result.spawnError, result.stderr)
    if (result.code === 0) return { ok: true, value: { alreadyGone: false } }
    if (isNoSuchContainer(result.stderr)) return { ok: true, value: { alreadyGone: true } }
    return failure('command-failed', firstLine(result.stderr) ?? `exit ${String(result.code)}`, result.stderr)
  }

  /**
   * `docker image rm {repo}@{digest}`（P1-25f-1 的制品 GC）。
   *
   * ⚠️ **不用 `--force`**：被其它容器引用时 docker 会拒删 —— 这正是我们要的"有人在用 ⇒ 保留"。
   *    已不存在 ⇒ 成功（GC 幂等；下一轮重试不该一直报同一个错）。
   *
   * ⚠️ **同 digest 的本机 tag 一并删**：`docker image rm repo@digest` 只摘掉 digest 这一条引用，
   *    如果镜像还有 tag，字节不会回收（2026-11-27 真机实测：`rm exit=0` 但 `docker images` 仍有该 tag，
   *    且摘掉 digest 后 `image ls --digests` 给 `<none>` ⇒ 下一轮连候选都看不到，永久漏删）。
   *    GC 的语义是"没人引用就回收字节"，本地 tag 只是别名，不是引用 ⇒ 一起删。
   */
  async removeImage(ref: string): Promise<DockerOutcome<{ alreadyGone: boolean }>> {
    const tags = await this.imageTags(ref)
    const result = await this.runner(this.dockerBin, ['image', 'rm', ref, ...tags])
    if (result.spawnError !== undefined) return failure('docker-unavailable', result.spawnError, result.stderr)
    if (result.code === 0) return { ok: true, value: { alreadyGone: false } }
    if (isNoSuchImage(result.stderr)) return { ok: true, value: { alreadyGone: true } }
    return failure('command-failed', firstLine(result.stderr) ?? `exit ${String(result.code)}`, result.stderr)
  }

  /** 读同 digest 的本机 tag（`RepoTags`；读不到 ⇒ 空数组，退回"只删 digest 引用"的老行为） */
  private async imageTags(ref: string): Promise<string[]> {
    const inspected = await this.runner(this.dockerBin, ['image', 'inspect', ref, '--format', '{{json .RepoTags}}'])
    if (inspected.code !== 0) return []
    try {
      const parsed: unknown = JSON.parse(inspected.stdout)
      if (!Array.isArray(parsed)) return []
      return parsed.filter((tag): tag is string => typeof tag === 'string' && tag !== '' && !tag.startsWith('<none>'))
    } catch {
      return []
    }
  }

  /** `docker ps -a --filter label=… --format '{{json .}}'`（只列沙箱容器：**过滤在 docker 侧**，不在本机内存里筛） */
  async listSandboxContainers(): Promise<DockerOutcome<{ containerId: string; state: HostContainerStates; labels: Record<string, string>; createdAt: number | null }[]>> {
    const result = await this.runner(this.dockerBin, [
      'ps',
      '-a',
      '--no-trunc',
      '--filter',
      `label=${SANDBOX_SPEC_LABEL.role}=${SANDBOX_SPEC_ROLE_VALUE}`,
      '--format',
      '{{json .}}',
    ])
    if (result.spawnError !== undefined) return failure('docker-unavailable', result.spawnError, result.stderr)
    if (result.code !== 0) return failure('command-failed', firstLine(result.stderr) ?? `exit ${String(result.code)}`, result.stderr)
    const containers = result.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .map(parsePsLine)
      .filter((row): row is NonNullable<typeof row> => row !== undefined)
    return { ok: true, value: containers }
  }

  /** `docker inspect --format '{{json .}}' <id>`（读 label / 状态 / RepoDigests） */
  async inspect(containerId: string): Promise<DockerOutcome<ContainerInspect>> {
    const result = await this.runner(this.dockerBin, ['inspect', '--type', 'container', '--format', '{{json .}}', containerId])
    if (result.spawnError !== undefined) return failure('docker-unavailable', result.spawnError, result.stderr)
    if (result.code !== 0) {
      const reason = isNoSuchContainer(result.stderr) ? 'unexpected-output' : 'command-failed'
      return failure(reason, `No such container: ${containerId}`, result.stderr)
    }
    const parsed = parseInspect(result.stdout)
    if (parsed === undefined) return failure('unexpected-output', 'docker inspect 的输出不是 JSON', result.stderr)
    return { ok: true, value: parsed }
  }

  /** `docker inspect` 的**存在性**（不做解析：只要 exit 0 就算在） */
  async exists(containerId: string): Promise<DockerOutcome<boolean>> {
    const result = await this.runner(this.dockerBin, ['inspect', '--type', 'container', '--format', '{{.Id}}', containerId])
    if (result.spawnError !== undefined) return failure('docker-unavailable', result.spawnError, result.stderr)
    if (result.code === 0) return { ok: true, value: true }
    if (isNoSuchContainer(result.stderr)) return { ok: true, value: false }
    return failure('command-failed', firstLine(result.stderr) ?? `exit ${String(result.code)}`, result.stderr)
  }
}

/**
 * 契约里的容器摘要（`hostContainerSummarySchema`）—— lifecycle 组装、server 原样返回。
 *
 * `imageDigest` 取 `RepoDigests` 里第一条合法 digest；`createdAt` 用 `docker inspect` 的 `Created`
 * （它是镜像构建时刻，不是容器创建时刻 —— 这里如实上报，控制面只用它排"老容器优先回收"）。
 */
export function summaryFromInspect(input: { id: string; inspect: ContainerInspect | undefined; labels: Record<string, string>; state: HostContainerStates; createdAt: number | null }): {
  containerId: string
  conversationId: string | null
  state: HostContainerStates
  labels: Record<string, string>
  imageDigest: string | null
  createdAt: number | null
} {
  const labels = input.inspect?.labels ?? input.labels
  const parsed = readSandboxSpecLabels(labels)
  const created = input.inspect?.createdAt === undefined || input.inspect.createdAt === null ? input.createdAt : Date.parse(input.inspect.createdAt)
  return {
    containerId: input.id,
    conversationId: parsed?.conversationId ?? null,
    state: input.state,
    labels,
    imageDigest: input.inspect === undefined ? null : firstDigest(input.inspect.repoDigests),
    createdAt: Number.isFinite(created) ? created : null,
  }
}

function failure(reason: DockerFailureReason, detail: string, stderr: string): { ok: false; reason: DockerFailureReason; detail: string; stderr: string } {
  return { ok: false, reason, detail, stderr }
}

function firstLine(text: string): string | undefined {
  const line = text
    .split('\n')
    .map((item) => item.trim())
    .find((item) => item !== '')
  return line === '' ? undefined : line
}

/** 从 create 的 argv 里取 `--name`（`run -d` 失败后按名字兜底删除半成品用） */
function nameFlagOf(args: readonly string[]): string | undefined {
  const index = args.indexOf('--name')
  if (index < 0) return undefined
  const value = args[index + 1]
  return value === undefined || value === '' ? undefined : value
}
