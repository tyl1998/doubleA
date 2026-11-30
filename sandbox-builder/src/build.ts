/**
 * runtime 构建的真实 runner（P1-25c-1；设计稿 §7.2 第 3 步 / §7.3）。
 *
 * 它把"一条已核对的请求"翻译成**一次** `docker buildx build --push`：
 *   · `FROM` 的目标由 `{baseRepo}@{baseDigest}` 固定（runtime 不继承 toolbox）；
 *   · `COMPONENTS` 直接来自 `shared#builderComponentsArg`（builder 不自己拼）；
 *   · 源配置来自 `BuilderProfile`（它与 `capabilities.profileDigest` 是同一份数据）；
 *   · 自检在 `runtime/Dockerfile` 的末步（`RUN /opt/sandbox-runtime-selfcheck.sh`）里跑 ——
 *     buildx 退出 0 即代表镜像内自检已过；builder 不再额外起容器（那会在 QEMU 平台重复一遍）。
 *
 * ⚠️ 这里**不重算**幂等键 / 上下文摘要：那是 server 的 `builderRequestVerdict`。
 */

import { builderComponentsArg, type BuilderBuildPhase } from '@doubulea/shared'

import { runBuildx } from './docker.js'
import type { BuildRunner } from './queue.js'
import { builderProfileDigest, type BuilderConfig } from './config.js'

/** 推 tag：只给人和 registry 用，**不参与 catalog 判据**（catalog 只认 digest） */
export function runtimeBuildTag(input: { config: BuilderConfig; variant: string; baseDigest: string; buildContextDigest: string }): string {
  const short = (digest: string): string => digest.replace(/^sha256:/u, '').slice(0, 8)
  // Docker tag ≤128 字符：variant 理论可到 200（契约上限），这里截断并只留合法字符；
  // tag 只给人看 / 给 registry 临时定位，**catalog 只认 digest**。
  const variant = input.variant.replace(/[^A-Za-z0-9_.-]/gu, '').slice(0, 80) || 'none'
  return `${input.config.profile.runtimeRepo}:${variant}-${short(input.baseDigest)}-${short(input.buildContextDigest)}-${builderProfileDigest(input.config.profile).replace(/^sha256:/u, '').slice(0, 8)}`
}

export interface RuntimeBuildRunnerOptions {
  /** 回归脚本可替换（不需要 docker） */
  buildx?: typeof runBuildx
}

export function createRuntimeBuildRunner(config: BuilderConfig, options: RuntimeBuildRunnerOptions = {}): BuildRunner {
  const buildx = options.buildx ?? runBuildx
  return async (input) => {
    const components = builderComponentsArg(input.request)
    const buildArgs = [
      `BASE_IMAGE=${config.profile.baseRepo}@${input.request.baseDigest}`,
      'REQUIRE_BASE_DIGEST=1',
      `COMPONENTS=${components}`,
      `APT_MIRROR=${config.profile.aptMirror}`,
      `APT_MIN_BPS=${config.profile.aptMinBps}`,
      `NODE_DIST_MIRROR=${config.profile.nodeDistMirror}`,
      `RUST_DIST_MIRROR=${config.profile.rustDistMirror}`,
      `PIP_INDEX_URL=${config.profile.pypiIndexUrl}`,
      `UV_INDEX_URL=${config.profile.uvIndexUrl}`,
    ]

    input.log(`buildx context=${config.runtimeContext} tag=${input.tag}`)
    input.log(`base=${config.profile.baseRepo}@${input.request.baseDigest} components=${components === '' ? '(none)' : components}`)
    progress(input, 'preparing', 0.05)
    progress(input, 'apt', 0.1, '构建期从源安装（失败会回显在日志尾）')
    progress(input, 'language', 0.2)
    progress(input, 'verifying', 0.8, '镜像末步运行 runtime selfcheck')

    const result = await buildx({
      dockerBin: config.dockerBin,
      contextDir: config.runtimeContext,
      tag: input.tag,
      platforms: input.coveredPlatforms,
      buildArgs,
      ...(config.dockerConfigDir === undefined ? {} : { dockerConfigDir: config.dockerConfigDir }),
      signal: input.signal,
      onLine: (line) => input.log(line),
    })

    progress(input, 'push', 0.95, `manifest list 已 push：${result.digest}`)
    progress(input, 'done', 1)
    return { digest: result.digest, platforms: [...input.coveredPlatforms], partial: input.partial }
  }
}

function progress(
  input: { phase: (phase: BuilderBuildPhase, fraction: number, detail?: string) => void },
  phase: BuilderBuildPhase,
  fraction: number,
  detail?: string,
): void {
  if (detail === undefined) input.phase(phase, fraction)
  else input.phase(phase, fraction, detail)
}