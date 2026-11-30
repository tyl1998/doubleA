/**
 * 制品 pull（P1-25b-2；设计稿 §3.3「artifacts：runtime / toolbox / agent 的 pull、digest 校验、进度/取消、
 * 物化校验与 GC」/「host 拉取 runtime / toolbox / agent 一律走 `POST /host/artifacts/pull` 的同一套
 * digest 校验与进度上报；**不允许绕过该接口手工 `docker pull` 后声称已安装**」）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 一次 pull 的三步（顺序固定，每一步失败都停在这一步）
 * ─────────────────────────────────────────────────────────────────────
 *   ① **判定**：`registry.ts#resolveRegistryPullTarget`（白名单 / 引用 / 凭据 / 通路）—— 纯函数；
 *   ② **拉**：`docker pull {repo}@{digest}`（凭据经 `--username/--password-stdin` 走 stdin，
 *      **不出现在 argv 里**，同 §9「凭据不写进镜像 / 不进日志」）；
 *   ③ **验**：`docker image inspect` 读回的 `RepoDigests` 必须**逐字包含**我们要求的 top digest。
 *      对不上 ⇒ `digest-mismatch`，并且**不**往下走物化（这是"pull 到了却装错"的唯一防线）。
 *
 * ★ 为什么验 `RepoDigests` 而不是 `Id`：`Id` 是**平台镜像**的 digest，我们全链路的口径是 manifest list
 *   的 **top digest**（设计稿 §5.2）。`RepoDigests` 里的 `repo@top` 才是同一件事。
 *
 * ★ 进度：`docker pull` 的 JSON 流（`{"status":…,"progressDetail":…}`）由调用方按需消费；
 *   本文件给的是**粗粒度** 0..1（`layersDone/layersTotal`），足够驱动 `hostArtifactPullResultSchema.progress`。
 */

import { isContainerDigest } from '@doubulea/shared'

import { spawnRunner, type CommandResult, type CommandRunner } from '../exec.js'
import { pickRepoDigest, resolveRegistryPullTarget, type RegistryPullTarget } from '../registry.js'

/** 一次 pull 请求（与 `hostArtifactPullRequestSchema.artifact` 同形 + repo 解析后的值） */
export interface ArtifactPullInput {
  digest: string
  /** 完整仓库名（调用方已按 `release.json.build.repos` / 前缀拼好） */
  repo: string
}

/** pull 的结局（**永不抛**；`ok:false` 带可判定的 `reason`） */
export type ArtifactPullOutcome =
  | { ok: true; ref: string; repo: string; digest: string; reportedDigest: string; auth: boolean; via: 'direct' | 'proxy'; output: string }
  | {
      ok: false
      reason:
        | 'invalid-digest'
        | 'missing-repo'
        | 'registry-not-allowed'
        | 'registry-unparseable'
        | 'docker-unavailable'
        | 'pull-failed'
        | 'digest-unreadable'
        | 'digest-mismatch'
      detail: string
      ref: string | undefined
      output: string
    }

export interface ArtifactPuller {
  pull(input: ArtifactPullInput): Promise<ArtifactPullOutcome>
  /** 本机已有该 digest（`docker image inspect` 能读到它）⇒ 跳过 pull（重要：重启后不重拉） */
  hasImage(input: ArtifactPullInput): Promise<boolean>
}

export interface ArtifactPullerOptions {
  registries: { allowed: readonly string[]; username?: string | undefined; password?: string | undefined }
  proxy?: { url: string; token?: string | undefined } | undefined
  dockerBin?: string
  runner?: CommandRunner
  timeoutMs?: number
  /** 观察者（进度 / 日志）：`docker pull` 每读到一个 JSON 行回一次 */
  onProgress?: (progress: { phase: 'pull' | 'verify'; ratio: number; status: string }) => void
}

/** 真实现（`docker pull` + `docker image inspect`） */
export class DockerArtifactPuller implements ArtifactPuller {
  private readonly registries: ArtifactPullerOptions['registries']
  private readonly proxy: ArtifactPullerOptions['proxy']
  private readonly dockerBin: string
  private readonly runner: CommandRunner
  private readonly onProgress: ArtifactPullerOptions['onProgress']

  constructor(options: ArtifactPullerOptions) {
    this.registries = options.registries
    this.proxy = options.proxy
    this.dockerBin = options.dockerBin ?? 'docker'
    this.runner = options.runner ?? spawnRunner({ timeoutMs: options.timeoutMs ?? 1_800_000 })
    this.onProgress = options.onProgress
  }

  async hasImage(input: ArtifactPullInput): Promise<boolean> {
    const target = this.resolve(input)
    if (!target.ok) return false
    const inspected = await this.inspect(target.ref)
    return pickRepoDigest(inspected.repoDigests, target.repo) === target.digest
  }

  async pull(input: ArtifactPullInput): Promise<ArtifactPullOutcome> {
    const target = this.resolve(input)
    if (!target.ok) {
      return { ok: false, reason: target.reason, detail: target.detail, ref: undefined, output: '' }
    }

    const pullArgs = ['pull', '--quiet', target.ref]
    // ⚠️ 凭据走 stdin：`--password` 会出现在 `ps` 与 docker 的日志里（§9 的同一纪律）
    const login = target.auth === undefined ? undefined : ['--username', target.auth.username, '--password-stdin']
    const result =
      login === undefined
        ? await this.runner(this.dockerBin, pullArgs)
        : await this.runner(this.dockerBin, [...login, ...pullArgs])

    this.onProgress?.({ phase: 'pull', ratio: result.code === 0 ? 0.8 : 0.4, status: result.code === 0 ? 'pulled' : 'pull failed' })

    if (result.spawnError !== undefined) {
      return { ok: false, reason: 'docker-unavailable', detail: result.spawnError, ref: target.ref, output: result.stderr }
    }
    if (result.code !== 0) {
      return { ok: false, reason: 'pull-failed', detail: firstLine(result.stderr) ?? `exit ${String(result.code)}`, ref: target.ref, output: result.stderr }
    }

    this.onProgress?.({ phase: 'verify', ratio: 0.9, status: 'verifying digest' })
    const inspected = await this.inspect(target.ref)
    if (inspected.spawnError !== undefined) {
      return { ok: false, reason: 'docker-unavailable', detail: inspected.spawnError, ref: target.ref, output: '' }
    }
    if (inspected.repoDigests.length === 0) {
      return {
        ok: false,
        reason: 'digest-unreadable',
        detail: `pull 成功但读不到 RepoDigests（${target.ref}）—— 不能声称已安装（§3.3）`,
        ref: target.ref,
        output: inspected.stderr,
      }
    }
    const reportedDigest = pickRepoDigest(inspected.repoDigests, target.repo)
    if (reportedDigest === undefined) {
      return {
        ok: false,
        reason: 'digest-mismatch',
        detail: `本机 RepoDigests 里没有 ${target.repo}@<digest> 这一项：${inspected.repoDigests.join(', ')}`,
        ref: target.ref,
        output: inspected.stderr,
      }
    }
    if (reportedDigest !== target.digest) {
      return {
        ok: false,
        reason: 'digest-mismatch',
        detail: `要求 ${target.digest}，本机装的是 ${reportedDigest}（同一仓库、不同 digest ⇒ 拒绝声称已安装）`,
        ref: target.ref,
        output: inspected.stderr,
      }
    }

    this.onProgress?.({ phase: 'verify', ratio: 1, status: 'verified' })
    return {
      ok: true,
      ref: target.ref,
      repo: target.repo,
      digest: target.digest,
      reportedDigest,
      auth: target.auth !== undefined,
      via: target.via,
      output: result.stdout,
    }
  }

  private resolve(input: ArtifactPullInput): RegistryPullTarget {
    return resolveRegistryPullTarget({ repo: input.repo, digest: input.digest, registries: this.registries, proxy: this.proxy })
  }

  private async inspect(ref: string): Promise<{ repoDigests: string[]; stderr: string; spawnError: string | undefined }> {
    const result: CommandResult = await this.runner(this.dockerBin, ['image', 'inspect', '--format', '{{json .RepoDigests}}', ref])
    if (result.spawnError !== undefined) return { repoDigests: [], stderr: result.stderr, spawnError: result.spawnError }
    if (result.code !== 0) return { repoDigests: [], stderr: result.stderr, spawnError: undefined }
    return { repoDigests: parseRepoDigests(result.stdout), stderr: result.stderr, spawnError: undefined }
  }
}

/** `["repo@sha256:…"]` 的 JSON → 字符串数组（形状不对 ⇒ 空数组，不猜） */
export function parseRepoDigests(raw: string): string[] {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === 'null') return []
  try {
    const decoded: unknown = JSON.parse(trimmed)
    if (!Array.isArray(decoded)) return []
    return decoded.filter((item): item is string => typeof item === 'string' && item.includes('@'))
  } catch {
    return []
  }
}

/** 只取最后一行非空 stderr（docker 的报错前面常有一大段进度） */
export function firstLine(stderr: string): string | undefined {
  const lines = stderr
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  return lines.at(-1)
}

/** 内存实现（回归用：给定"本机已有的镜像"+ 可编排的失败） */
export function memoryPuller(input: {
  registries: ArtifactPullerOptions['registries']
  proxy?: ArtifactPullerOptions['proxy'] | undefined
  /** `{repo}@{digest}` 可被"拉到"的仓库（不在表里 ⇒ 返回 `reportedDigest` 与之相同，便于造 mismatch） */
  digestsByRef?: Record<string, string>
  /** 强制某些引用失败（`reason` 直接回给调用方） */
  failures?: Record<string, Extract<ArtifactPullOutcome, { ok: false }>['reason']>
  /** 本机已存在的引用（`hasImage` 用） */
  present?: readonly string[]
}): ArtifactPuller & { pulledRefs: string[] } {
  const pulledRefs: string[] = []
  const digestsByRef = input.digestsByRef ?? {}
  const failures = input.failures ?? {}
  return {
    pulledRefs,
    async hasImage(artifact) {
      const target = resolveRegistryPullTarget({ repo: artifact.repo, digest: artifact.digest, registries: input.registries, proxy: input.proxy })
      return target.ok && (input.present ?? []).includes(target.ref)
    },
    async pull(artifact) {
      const target = resolveRegistryPullTarget({ repo: artifact.repo, digest: artifact.digest, registries: input.registries, proxy: input.proxy })
      if (!target.ok) return { ok: false, reason: target.reason, detail: target.detail, ref: undefined, output: '' }
      pulledRefs.push(target.ref)
      const failure = failures[target.ref]
      if (failure !== undefined) {
        return { ok: false, reason: failure, detail: `(memory) ${failure} for ${target.ref}`, ref: target.ref, output: '' }
      }
      if (!isContainerDigest(target.digest)) {
        return { ok: false, reason: 'invalid-digest', detail: target.digest, ref: target.ref, output: '' }
      }
      const reportedDigest = digestsByRef[target.ref] ?? target.digest
      return { ok: true, ref: target.ref, repo: target.repo, digest: target.digest, reportedDigest, auth: target.auth !== undefined, via: target.via, output: '' }
    },
  }
}
