/**
 * cold start 的**侧车镜像预拉**（P1-25b-2；设计稿 §3.3「冷启动顺序固定，因为 egress / relay 自身也是镜像」）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 第 1 步为什么必须单独成一段，而且失败就降级
 * ─────────────────────────────────────────────────────────────────────
 *   1. 用 host 容器自带的 docker CLI 直连 registry 拉 `infra-egress` / `infra-relay` / `infra-docker-cli`
 *      （此时**还没有** egress 侧车 ⇒ 只能靠 registry 直连或控制面代理）；
 *   2. 拉起 egress 侧车并按控制面下发的策略初始化，host 以 `ready=false` 注册；
 *   3. 再拉 toolbox / agent / runtime。
 *
 * 「第 1 步失败必须**显式降级**：host 注册上报 `ready=false` + `detail: 'egress-image-missing'`，
 * 控制面不把会话派给它；退避重试，**不在本机构建任何镜像**（v2 禁止 host 本地构建）」。
 *
 * ★ 所以本文件**只**做两件事：判定"缺不缺"（{@link inspectSidecarImages}）+ 产出注册值里的降级原因
 *   （{@link sidecarReadiness}）。真拉取由 `artifacts/puller.ts` 走同一套 digest 校验（design §3.3 第 1 步
 *   也"按 digest 拉"）。**本文件没有任何构建分支**，回归可以断言这一点（见 `host-bootstrap:regression`）。
 */

import { isContainerDigest } from '@doubulea/shared'

import { spawnRunner, type CommandRunner } from './exec.js'
import { pickRepoDigest } from './registry.js'

/** 侧车制品（`release.json.infra.*` 的三个键与 `HOST_ARTIFACT_KINDS` 的同一段词汇） */
export const SIDECAR_ARTIFACTS = ['egress', 'relay', 'dockerCli'] as const
export type SidecarArtifact = (typeof SIDECAR_ARTIFACTS)[number]

/** 降级原因（进 `sandbox:host` 注册值的 `detail`；200 字符上限由 shared 的 schema 保证） */
export const HOST_DETAIL_EGRESS_IMAGE_MISSING = 'egress-image-missing'

/** P1-25b-8 过渡守卫：manifest 的 `infra.egress` 仍等于 `sandbox.host`（阶段 a 的占位） */
export const HOST_DETAIL_EGRESS_PLACEHOLDER = 'egress-placeholder'

export interface SidecarStatus {
  artifact: SidecarArtifact
  digest: string
  present: boolean
  error: string | undefined
}

/**
 * 逐个查"本机有没有这个 digest 的镜像"（判据 = `docker image inspect` 的 `RepoDigests` 含 `repo@digest`）。
 *
 * ⚠️ **必须**用 `{repo}@{digest}` 引用镜像：Docker / OrbStack 都不把裸 top digest 当镜像名
 *   （2026-11-26 实测：`docker image inspect sha256:<top digest>` 失败，`.../repo@sha256:<top>` 成功）。
 *   所以 `repos` 是必填输入；缺项时 `present=false` + 明确 error，**不**拼一个裸 digest。
 *
 * ⚠️ 不抛：没有 docker / 权限不足 ⇒ 每一项 `present:false` + `error`，整体结论仍是"未就绪"。
 *   这与"镜像缺失"是**不同**的诊断信息（`error` 会打到日志，`detail` 只填 `egress-image-missing`）。
 */
/** `docker image inspect --format '{{json .RepoDigests}}'` 的输出 → 字符串数组（坏 JSON / 空 ⇒ 空数组） */
export function parseRepoDigests(stdout: string): string[] {
  const text = stdout.trim()
  if (text === '') return []
  try {
    const parsed: unknown = JSON.parse(text)
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

export async function inspectSidecarImages(input: {
  infra: Record<SidecarArtifact, string>
  /** 每个侧车制品的显式 repo（`build.repos['infra.*']`；由 `ArtifactManager#repoFor` 解析） */
  repos: Partial<Record<SidecarArtifact, string | undefined>>
  dockerBin?: string
  runner?: CommandRunner
}): Promise<SidecarStatus[]> {
  const runner = input.runner ?? spawnRunner({ timeoutMs: 60_000 })
  const out: SidecarStatus[] = []
  for (const artifact of SIDECAR_ARTIFACTS) {
    const digest = input.infra[artifact]
    if (!isContainerDigest(digest)) {
      out.push({ artifact, digest, present: false, error: `not a top digest: ${digest}` })
      continue
    }
    const repo = input.repos[artifact]?.trim()
    if (repo === undefined || repo === '') {
      out.push({
        artifact,
        digest,
        present: false,
        error: `manifest.build.repos["infra.${artifact}"] 缺失（检查镜像需要 repo@digest）`,
      })
      continue
    }
    const result = await runner(input.dockerBin ?? 'docker', ['image', 'inspect', '--format', '{{json .RepoDigests}}', `${repo}@${digest}`])
    // ⚠️ 判据必须是 `RepoDigests` 里**逐字**包含 `repo@topDigest`（与 `puller.hasImage` 同一口径）。
    //   只判 `inspect` 退出码不够：本机存在同名 repo 的**另一份**构建（不同 digest）时，
    //   `repo@expected` 会因 repo 命中而 rc=0 —— 于是 health 说"镜像都在"、`docker create repo@expected`
    //   却 `No such image`（2026-11-26 实测：bootstrap 说 egress-image-missing、心跳说齐了）。
    const repoDigests = parseRepoDigests(result.stdout)
    const present = result.code === 0 && result.spawnError === undefined && pickRepoDigest(repoDigests, repo) === digest
    out.push({
      artifact,
      digest,
      present,
      error:
        result.spawnError ??
        (present ? undefined : result.code === 0 ? `本机没有 ${repo}@${digest}（RepoDigests 不含该 digest）` : result.stderr.trim().split('\n').at(-1)),
    })
  }
  return out
}

/**
 * 注册值的 `ready` / `detail`（**单一推导**：`bootstrap` 与 `heartbeat` 都调它，免得两处判断漂移）。
 *
 * 判据（顺序即优先级）：
 *   ① 任一侧车镜像缺失 ⇒ `ready=false` + `egress-image-missing`（§3.3 第 1 步的显式降级）；
 *   ② 手动 sink（b-5 之前侧车还没被拉起；本批的 `sidecars.ts` 归 b-5）⇒ 不参与调度，但不报 detail；
 *   ③ 其余 ⇒ `ready=true`。
 *
 * ⚠️ **不因 toolbox / agent 缺失而 `ready=false`**：它们是按需 pull 的（设计稿 §5.2 最后一条：
 *    host 没有该 digest 时控制面先请求 host pull，再创建容器）⇒ 缺它们不是"这台 host 坏了"。
 */
export function sidecarReadiness(input: {
  sidecars: readonly SidecarStatus[]
  /** 侧车进程是否已经由 host 拉起（b-5 之前恒 `false`） */
  sidecarsRunning: boolean
  /** P1-25b-8：`manifest.infra.egress === manifest.sandbox.host` ⇒ 特指"占位清单"，不是"镜像没拉到" */
  egressPlaceholder?: boolean
}): { ready: boolean; detail: string | undefined } {
  if (input.egressPlaceholder === true) return { ready: false, detail: HOST_DETAIL_EGRESS_PLACEHOLDER }
  const missing = input.sidecars.filter((item) => !item.present)
  if (missing.length > 0) return { ready: false, detail: HOST_DETAIL_EGRESS_IMAGE_MISSING }
  if (!input.sidecarsRunning) return { ready: false, detail: 'sidecars-not-started' }
  return { ready: true, detail: undefined }
}

/**
 * **实时**就绪（health / 注册值）。与 {@link sidecarReadiness} 的分工：
 *   · `sidecarReadiness` 是 bootstrap 的**当次结局**（一次性）；
 *   · 本函数把「核心制品」与「侧车实时状态」分开，heartbeat 每拍重算，
 *     所以**首次侧车失败、后续恢复后不用重启**就能 `ready=true`（P1-25b-5 遗留缺陷）。
 *
 * 判据顺序：占位清单 → 核心制品（toolbox/agent/catalog）→ 侧车镜像 → 侧车进程。
 */
export function liveHostReadiness(input: {
  coreReady: boolean
  coreDetail?: string | undefined
  sidecarImagesPresent: boolean
  sidecarsRunning: boolean
  sidecarDetail?: string | undefined
  egressPlaceholder?: boolean
}): { ready: boolean; detail: string | undefined } {
  if (input.egressPlaceholder === true) return { ready: false, detail: HOST_DETAIL_EGRESS_PLACEHOLDER }
  if (!input.coreReady) return { ready: false, detail: input.coreDetail ?? 'core-not-ready' }
  if (!input.sidecarImagesPresent) return { ready: false, detail: HOST_DETAIL_EGRESS_IMAGE_MISSING }
  if (!input.sidecarsRunning) return { ready: false, detail: input.sidecarDetail ?? 'sidecars-not-started' }
  return { ready: true, detail: undefined }
}

/**
 * 退避重试的时长序列（**纯函数**；`capMs` 是上限）。
 *
 * 设计稿 §3.3：「退避重试」，没给具体曲线 ⇒ 取"指数 + 封顶 + 抖动范围固定"：
 * `min(cap, 1s * 2^n)`。抖动由调用方加（回归要能逐值断言，所以这里不含随机）。
 */
export function bootstrapBackoffMs(attempt: number, capMs: number): number {
  const base = 1_000 * 2 ** Math.max(0, attempt)
  return Math.min(capMs <= 0 ? 0 : capMs, base)
}
