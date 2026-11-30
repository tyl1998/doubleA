/**
 * egress / relay / docker-cli 侧车的**按 digest 起停**（P1-25b-5）。
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦-实施计划.md` P1-25b-5 与设计稿 §3.3（冷启动第 1~2 步）、
 *      §9（egress 侧车按策略初始化 / 热重载）、§5.1（`infra-egress` / `infra-relay` / `infra-docker-cli`
 *      是**独立制品**，"改它们不重建 host"）、§8.3（"只有 host 显式 drain / 版本不兼容 / 空闲回收才删容器"）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 「按 digest 起停」只对 egress 成立（其余如实上报，不假装做过）
 * ─────────────────────────────────────────────────────────────────────
 *   · **egress**：host 给**自己的沙箱网**拉起一个代理容器（两条腿：默认 bridge 出公网 +
 *     `SANDBOX_HOST_NETWORK` 沙箱腿），策略文件走 `egressPolicy.ts` 的原子落盘，代理 5s 热重载。
 *     启动前**先删同名旧容器**（v1 `egress-up.sh` 同一语义：改 digest / 改端口都要重建），
 *     但**只在 digest 不一致时**才重建 —— 版本没变就不动它（重启 host 不该掐断正在跑的回合）。
 *   · **relay 与 `docker-cli`**：v1 的 relay 由部署模板（`infra/scripts/relay-up.sh`）起，需要"接入沙箱网 +
 *     固定对外端口 + 与 `SANDBOX_CALLBACK_PORT` 对齐"，`docker-cli` 是**挂进 host 容器**的二进制而不是
 *     侧车容器。⇒ 本文件对这两个**只做就绪探测**（`inspectSidecarImages` / URL 探活），把"在不在"
 *     如实写进 `sidecarsRunning`。**不编一个假的 `docker run`**：那会让"看起来拉起了"与"其实没有"
 *     无法区分（同 v1 纪律：`ready=false` 必须带 `detail`）。
 *
 * ★ 与 `bootstrap.ts` 的分工：`bootstrap` 负责**拉镜像**（pull → 验 digest），本文件负责**起容器**。
 *   顺序仍是"先拉后起"（§3.3）：拉不成 ⇒ `sidecarReadiness` 已经给 `ready=false + egress-image-missing`。
 */

import { isContainerDigest } from '@doubulea/shared'

import { spawnRunner, type CommandRunner } from './exec.js'
import { HOST_DETAIL_EGRESS_PLACEHOLDER, inspectSidecarImages, type SidecarArtifact } from './sidecars.js'

/** egress 代理是**两条腿**的：默认 bridge（公网）+ 沙箱网（内部）。只有一条腿在 internal 网上等于没有 */
export const EGRESS_PUBLIC_NETWORK = 'bridge'

/** 侧车操作的结果（给日志与管理页；`detail` 给人看） */
export interface SidecarAction {
  artifact: SidecarArtifact
  action: 'created' | 'reused' | 'recreated' | 'failed' | 'not-managed' | 'skipped'
  detail: string
}

export interface SidecarManagerOptions {
  dockerBin?: string
  /** 沙箱网（internal bridge）；egress 的沙箱腿要接进去 */
  network: string
  /** 侧车 digest（`manifest.infra.*`） */
  infra: Record<SidecarArtifact, string>
  /**
   * 每个侧车制品的显式 repo（`build.repos['infra.*']`，由 `ArtifactManager#repoFor` 解析）。
   * `docker create` / `docker image inspect` 只认 `{repo}@{digest}` —— **不能**把 top digest 单独当镜像名
   *（2026-11-26 实测：`docker create sha256:<top digest>` 报 `No such image`，inspect 同样失败）。
   */
  repos?: Partial<Record<SidecarArtifact, string | undefined>>
  /**
   * P1-25b-8 过渡守卫用的 `manifest.sandbox.host` digest：`infra.egress` 仍等于它 ⇒
   * `ensureEgress` 直接 `not-managed` / `egress-placeholder`，**绝不**用 host 镜像建 `doubulea-egress`。
   */
  hostDigest?: string | undefined
  egress: {
    containerName: string
    /** 宿主机上的策略**目录**（挂给容器的是它 —— 目录级挂载才能看到 rename 后的新文件） */
    policyDir: string
    /** 容器内策略**目录**挂载点 */
    containerPolicyDir: string
    /** 容器内策略**文件**路径（`EGRESS_POLICY_FILE` 的值） */
    containerPolicyPath: string
    port: number
    modelIdleTimeoutMs: number
  }
  /** relay 的期望地址（空 = 不起、也不探测） */
  relayUrl: string | undefined
  /** relay 探活（注入点：`main.ts` 传 `fetch`；回归脚本传桩）*/
  probeRelay?: (url: string) => Promise<boolean>
  /** 命令执行器（回归注入内存实现） */
  runner?: CommandRunner
  /** 就绪探测的图片检查（回归注入） */
  inspectImages?: typeof inspectSidecarImages
  log?: (level: 'info' | 'warn', fields: Record<string, unknown>, message: string) => void
}

/** egress 容器的**身份判据**：label 里的 digest 与期望不一致 ⇒ 重建（"按 digest 起停"的落点） */
export const EGRESS_DIGEST_LABEL = 'doubulea.role.egressDigest'

/** `probeUnmanaged` 的结果：逐项动作 + 三项镜像是否全在（health 用后者） */
export interface SidecarProbe {
  actions: SidecarAction[]
  imagesPresent: boolean
}

export interface SidecarManager {
  /**
   * 保证 egress 侧车按期望 digest 在跑（幂等：**digest 一致 ⇒ 直接复用，不动容器**）。
   *
   * @param strategy `recreate` = 即使 digest 一致也重建（诊断用；生产只在 digest 变化时重建）
   */
  ensureEgress(input?: { force?: boolean }): Promise<SidecarAction>
  /**
   * relay / docker-cli 等的就绪（如实上报，不假装拉起）。
   *
   * 同时返回**三项镜像**是否齐（`imagesPresent`）：health 的 `ready` 需要它，且必须与
   * {@link sidecars.ts#inspectSidecarImages} 用**同一套** `repos`（`{repo}@{digest}`）。
   */
  probeUnmanaged(): Promise<SidecarProbe>
  /** 侧车是否**真的在跑**（进注册值的 `sidecarsRunning`；egress 由 label 判、relay 由 URL 判） */
  running(): Promise<{ sidecarsRunning: boolean; detail: string | undefined }>
}

/**
 * `docker create` 的 argv（**纯函数**，便于逐条核对）。
 *
 * 与 v1 `egress-up.sh` 的 `docker run` 参数逐条对齐（除 `--restart`：host 自己在重启后会重新 `ensure`，
 * 让 docker 也做一遍重启只会让"容器在、但策略文件是旧的"更难发现）：
 *   · `--network bridge`：公网腿；
 *   · `-v {policyDir}:{containerPolicyDir}:ro`：策略**目录**只读挂载（代理 5s 轮询热重载）。
 *     ⚠️ 挂目录而不是挂文件：host 用「临时文件 + rename」原子落盘（{@link writeFileAtomically}），
 *     rename 会换 inode；文件级 bind mount 在 Docker Desktop / OrbStack 上仍指着旧 inode（已 unlink），
 *     容器里表现为 `policy.json` 变成 `-?????????`、每次轮询都 `ENOENT`（2026-11-27 实测）。
 *     目录级挂载能看到 rename 后的新文件。
 *   · `-e EGRESS_PORT` / `EGRESS_POLICY_FILE` / `EGRESS_MODEL_IDLE_TIMEOUT_MS`：与代理的启动参数一致；
 *   · `--label doubulea.role=sidecar` + `{EGRESS_DIGEST_LABEL}={digest}`：身份判据（见 {@link EGRESS_DIGEST_LABEL}）。
 *
 * 容器名固定（`SANDBOX_HOST_EGRESS_CONTAINER`）—— 与 v1 同名，便于"两代之间切换"时先删后建。
 */
export function egressCreateArgv(input: {
  containerName: string
  /** 镜像引用 `{repo}@{digest}`（**不是**裸 digest；docker create 不认 top digest） */
  image: string
  digest: string
  /** 宿主机上的策略**目录**（`{policyDir}`；挂给容器的是它，不是单个文件） */
  policyDir: string
  /** 容器内的策略**目录**挂载点（`{containerPolicyDir}`） */
  containerPolicyDir: string
  /** 容器内策略**文件**路径（`EGRESS_POLICY_FILE` 的值；通常是 `{containerPolicyDir}/policy.json`） */
  containerPolicyPath: string
  port: number
  modelIdleTimeoutMs: number
  /** `docker create` 之后要 `network connect` 的两条腿之一（公网腿已在 create 里指定） */
}): string[] {
  return [
    'create',
    '--name',
    input.containerName,
    '--network',
    EGRESS_PUBLIC_NETWORK,
    '-e',
    `EGRESS_PORT=${String(input.port)}`,
    '-e',
    `EGRESS_POLICY_FILE=${input.containerPolicyPath}`,
    '-e',
    `EGRESS_MODEL_IDLE_TIMEOUT_MS=${String(input.modelIdleTimeoutMs)}`,
    '-v',
    `${input.policyDir}:${input.containerPolicyDir}:ro`,
    '--label',
    'doubulea.role=sidecar',
    '--label',
    `${EGRESS_DIGEST_LABEL}=${input.digest}`,
    input.image,
  ]
}

/**
 * 从 `docker inspect` 的输出里读**当前容器的 egress digest**（label 缺失 ⇒ `undefined`）。
 *
 * 用 `{{index .Config.Labels "<key>"}}` 取值：容器不存在时该表达式输出 `<no value>`，
 * 交给调用方当作"没有"处理（**不**用退出码判存在性 —— 那会把"docker 不熟"与"容器不存在"混在一起）。
 */
export function egressDigestInspectFormat(): string {
  return `{{index .Config.Labels "${EGRESS_DIGEST_LABEL}"}}`
}

/** 解析上面那个格式的输出（`<no value>` / 空 ⇒ `undefined`） */
export function parseEgressDigestLabel(raw: string): string | undefined {
  const text = raw.trim()
  if (text === '' || text === '<no value>') return undefined
  return text
}

/** 真实现 */
export function createSidecarManager(options: SidecarManagerOptions): SidecarManager {
  const run = options.runner ?? spawnRunner({ timeoutMs: 60_000 })
  const inspectImages = options.inspectImages ?? inspectSidecarImages
  const probeRelay = options.probeRelay ?? defaultRelayProbe
  const docker = options.dockerBin ?? 'docker'

  async function currentEgressDigest(): Promise<string | undefined> {
    const result = await run(docker, ['inspect', '--format', egressDigestInspectFormat(), options.egress.containerName])
    if (result.spawnError !== undefined || result.code !== 0) return undefined
    return parseEgressDigestLabel(result.stdout)
  }

  /** egress 容器在不在（`inspect` 的退出码）。**只在"label 读不到"时用于区分"容器在但 label 丢了"** */
  async function egressContainerExists(): Promise<boolean> {
    const result = await run(docker, ['inspect', '--format', '{{.Id}}', options.egress.containerName])
    return result.spawnError === undefined && result.code === 0
  }

  /** 删 egress 容器（`No such container` 视为成功 —— 并发 / 已被人删掉都要幂等） */
  async function removeEgressContainer(): Promise<{ ok: true } | { ok: false; detail: string }> {
    const removed = await run(docker, ['rm', '--force', options.egress.containerName])
    if (removed.spawnError !== undefined) return { ok: false, detail: `删旧容器失败：${removed.spawnError}` }
    if (removed.code !== 0 && !isNoSuchContainer(removed.stderr)) return { ok: false, detail: `删旧容器失败：${lastLine(removed.stderr)}` }
    return { ok: true }
  }

  async function ensureEgressOnce(input?: { force?: boolean }): Promise<SidecarAction> {
    const digest = options.infra.egress
    if (!isContainerDigest(digest)) {
      return { artifact: 'egress', action: 'failed', detail: `manifest 里 infra.egress 不是 top digest：${digest}` }
    }
    // P1-25b-8 过渡守卫（可独立回滚）：占位清单里 egress 与 host 同 digest ⇒ 不起、不删。
    if (options.hostDigest !== undefined && digest === options.hostDigest) {
      return { artifact: 'egress', action: 'not-managed', detail: HOST_DETAIL_EGRESS_PLACEHOLDER }
    }
    // `docker create` 只认 `{repo}@{digest}`：缺显式 repo 时**明确失败**，不拼一个 `sha256:` 名字。
    const egressRepo = options.repos?.egress?.trim()
    if (egressRepo === undefined || egressRepo === '') {
      return { artifact: 'egress', action: 'failed', detail: 'manifest.build.repos["infra.egress"] 缺失（docker create 需要 repo@digest）' }
    }
    const image = `${egressRepo}@${digest}`
    const existing = await currentEgressDigest()
    if (input?.force !== true && existing === digest) {
      // 幂等：digest 一致 ⇒ **不动容器**（重启 host 不该掐断正在跑的回合）。沙箱腿在不在由下面的 connect 兜底。
      const connected = await ensureSandboxLeg()
      return { artifact: 'egress', action: connected ? 'reused' : 'failed', detail: connected ? `digest 一致（${digest.slice(0, 19)}…）` : '沙箱腿接不上' }
    }
    // `existing === undefined` 有两种：容器不存在 / 容器在但**没有 digest label**（v1 手工起的同名容器、
    // 上次 create 失败留下的残骸）。后者直接 create 会撞 `Conflict. The container name ... already in use`，
    // 所以先探存在性，存在就按"先删后建"处理（P1-25b-5 遗留缺陷）。
    const hadContainer = existing !== undefined || (await egressContainerExists())
    if (hadContainer) {
      const removed = await removeEgressContainer()
      if (!removed.ok) return { artifact: 'egress', action: 'failed', detail: removed.detail }
    }
    const create = await run(
      docker,
      egressCreateArgv({
        containerName: options.egress.containerName,
        image,
        digest,
        policyDir: options.egress.policyDir,
        containerPolicyDir: options.egress.containerPolicyDir,
        containerPolicyPath: options.egress.containerPolicyPath,
        port: options.egress.port,
        modelIdleTimeoutMs: options.egress.modelIdleTimeoutMs,
      }),
    )
    if (create.spawnError !== undefined || create.code !== 0) {
      return { artifact: 'egress', action: 'failed', detail: `docker create 失败：${create.spawnError ?? lastLine(create.stderr)}` }
    }
    const start = await run(docker, ['start', options.egress.containerName])
    if (start.spawnError !== undefined || start.code !== 0) {
      return { artifact: 'egress', action: 'failed', detail: `docker start 失败：${start.spawnError ?? lastLine(start.stderr)}` }
    }
    if (!(await ensureSandboxLeg())) {
      return { artifact: 'egress', action: 'failed', detail: `起不来沙箱腿（${options.network}）` }
    }
    options.log?.('info', { event: 'sidecar-egress', digest, recreated: hadContainer }, hadContainer ? 'egress 侧车已按新 digest 重建' : 'egress 侧车已创建')
    return { artifact: 'egress', action: hadContainer ? 'recreated' : 'created', detail: `digest=${digest}` }
  }

  /**
   * single-flight：heartbeat 与 bootstrap 会**并发**调 `ensureEgress`（冷启动必撞同名容器）。
   * 同一时刻只允许一个 promise；完成后清空 ⇒ digest 后续变化仍可重建。
   */
  let egressFlight: Promise<SidecarAction> | undefined

  return {
    async ensureEgress(input) {
      if (egressFlight !== undefined) return egressFlight
      const flight = ensureEgressOnce(input)
      egressFlight = flight
      try {
        return await flight
      } finally {
        if (egressFlight === flight) egressFlight = undefined
      }
    },

    async probeUnmanaged() {
      const statuses = await inspectImages({ infra: options.infra, repos: options.repos ?? {}, dockerBin: docker, ...(options.runner === undefined ? {} : { runner: options.runner }) })
      const actions: SidecarAction[] = []
      for (const item of statuses) {
        if (item.artifact === 'egress') continue
        // 只认**镜像在不在**：容器由部署模板起，host 不假装自己起了它（见文件头）
        actions.push({
          artifact: item.artifact,
          action: 'not-managed',
          detail: item.present ? '镜像就绪（容器由部署模板起）' : `镜像缺失（${item.error ?? 'not present'}）`,
        })
      }
      return { actions, imagesPresent: statuses.every((item) => item.present) }
    },

    async running() {
      if (options.hostDigest !== undefined && options.infra.egress === options.hostDigest) {
        return { sidecarsRunning: false, detail: HOST_DETAIL_EGRESS_PLACEHOLDER }
      }
      const egress = await currentEgressDigest()
      if (egress === undefined) {
        // 容器在但 label 读不到 ⇒ 不是本进程起的（v1 手工起的同名容器 / label 被抹）
        const exists = await egressContainerExists()
        return { sidecarsRunning: false, detail: exists ? 'egress-sidecar-unlabeled' : 'egress-sidecar-not-running' }
      }
      if (egress !== options.infra.egress) {
        // 侧车跑的是**旧 digest**：不假装就绪（调度会把新会话派过来、然后拉一个不存在的代理）
        return { sidecarsRunning: false, detail: 'egress-sidecar-stale' }
      }
      if (options.relayUrl !== undefined && !(await probeRelay(options.relayUrl))) {
        return { sidecarsRunning: false, detail: 'relay-unreachable' }
      }
      return { sidecarsRunning: true, detail: undefined }
    },
  }

  /** 沙箱腿：已接入 ⇒ `true`；否则 `network connect` 一次（已接入时 connect 会报错，按名字复核） */
  async function ensureSandboxLeg(): Promise<boolean> {
    const inspect = await run(docker, ['network', 'inspect', options.network, '--format', '{{range .Containers}}{{.Name}} {{end}}'])
    if (inspect.spawnError === undefined && inspect.code === 0) {
      const members = inspect.stdout.split(/\s+/u).filter((item) => item !== '')
      if (members.includes(options.egress.containerName)) return true
    }
    const connect = await run(docker, ['network', 'connect', options.network, options.egress.containerName])
    if (connect.spawnError === undefined && connect.code === 0) return true
    // 幂等：并发 ensure / 已经接入 ⇒ connect 报 "already exists"，按名字复核一次
    const again = await run(docker, ['network', 'inspect', options.network, '--format', '{{range .Containers}}{{.Name}} {{end}}'])
    return again.spawnError === undefined && again.code === 0 && again.stdout.split(/\s+/u).includes(options.egress.containerName)
  }
}

/**
 * relay 探活（默认真实现）：只探 `hostApiUrl` 形态的 URL 能否连上（2xx/4xx 都算在跑 —— 401 说明服务活着）。
 *
 * ⚠️ 不读 relay 的 body、不要求它回 JSON：host 对 relay 的职责只有"在不在"（文件头）。
 */
export async function defaultRelayProbe(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(2_000) })
    return response.status < 500
  } catch {
    return false
  }
}

function isNoSuchContainer(stderr: string): boolean {
  return /No such container|no such container/iu.test(stderr)
}

function lastLine(text: string): string {
  const lines = text.trim().split('\n')
  return lines[lines.length - 1] ?? ''
}
