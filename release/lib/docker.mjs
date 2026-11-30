/**
 * docker / buildx 的薄封装（P1-25a-2；**唯一**碰 docker CLI 的地方）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §5.2（buildx 一次 push manifest list + 只认 top digest）/
 *      §10.1（所有镜像按 digest 引用、registry 凭据走 credential helper）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * ★ 三个刻意的约束
 * ─────────────────────────────────────────────────────────────────────
 *   ① **`--push` 而不是 `--load`**：`--load` 只落单平台镜像，拿不到 manifest list 的 top digest
 *      （设计稿 §5.2："全链路只有一个口径"）。`release:build` 必须能连 registry。
 *   ② **digest 从 buildx 的输出里读**（`--metadata-file`），**不**从 `docker images` / `RepoTags`
 *      反推 —— 后者在不同节点上会给出不同的值（§12「制品发现」那条风险）。
 *   ③ `docker` 可能不在非交互 shell 的 PATH 里（OrbStack 托管；`sandbox-build.mjs` 记过这笔账），
 *      这里用同一套找法，并把凭据助手目录补进子进程 PATH。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { REPO_ROOT } from './inputs.mjs'

/** 找 docker（`DOCKER_BIN` 优先；与 `infra/scripts/*-image.mjs` 同一套候选） */
export function findDocker() {
  const candidates = [
    process.env.DOCKER_BIN,
    '/usr/local/bin/docker',
    '/opt/homebrew/bin/docker',
    join(homedir(), '.orbstack/bin/docker'),
  ].filter((value) => typeof value === 'string' && value !== '')
  for (const candidate of candidates) if (existsSync(candidate)) return candidate
  const which = spawnSync('docker', ['--version'], { encoding: 'utf8' })
  return which.status === 0 ? 'docker' : undefined
}

/** 子进程环境：把 docker 所在目录与常见凭据助手目录补进 PATH */
export function dockerEnv(docker) {
  const extra = [dirname(docker), join(homedir(), '.orbstack/bin'), '/usr/local/bin', '/opt/homebrew/bin']
  return { ...process.env, PATH: [...extra, process.env.PATH ?? ''].join(':') }
}

/** docker daemon 是否可达（不可达 ⇒ 只能做"离线检查"，不能构建） */
export function dockerAvailable(docker) {
  const result = spawnSync(docker, ['version', '--format', '{{.Server.Version}}'], {
    encoding: 'utf8',
    env: dockerEnv(docker),
  })
  return { ok: result.status === 0, detail: (result.stdout ?? '').trim() || (result.stderr ?? '').trim() }
}

/** buildx 是否可用（`docker buildx version`） */
export function buildxAvailable(docker) {
  const result = spawnSync(docker, ['buildx', 'version'], { encoding: 'utf8', env: dockerEnv(docker) })
  return { ok: result.status === 0, detail: `${(result.stdout ?? '').trim()} ${(result.stderr ?? '').trim()}`.trim() }
}

/**
 * 跑一次 `docker buildx build`，返回 top digest。
 *
 * @param {object} input
 * @param {string} input.docker
 * @param {string} input.dockerfile       相对仓库根
 * @param {string} input.context          相对仓库根（`.` = 仓库根：所有 Dockerfile 都 `COPY shared/`）
 * @param {string} input.tag              `{repo}:{tag}`（**仅人看**；manifest 只记 digest）
 * @param {string[]} input.platforms
 * @param {string[]} [input.buildArgs]    `--build-arg k=v`
 * @param {string[]} [input.setValues]    `--set target.args.k=v`（bake 模式）
 * @param {string} [input.bakeTarget]
 * @param {boolean} [input.noCache]
 * @param {boolean} [input.dryRun]
 * @param {(line: string) => void} [input.onLine]
 * @returns {{ok: true, digest: string, tag: string} | {ok: false, error: string, log: string}}
 */
export function buildxBuild(input) {
  // ⚠️ 不使用 `docker buildx bake`：每个制品**单独**构建，bake 只增加了一层 target/context/
  //    dockerfile 拼接语义（2026-11-25 实测 bake 会卡在解析阶段、metadata 形状也不同）。
  //    `release/bake.hcl` 仅作为制品形状的说明保留；真构建走经典 CLI。
  const args = ['buildx', 'build', '--file', input.dockerfile, '--tag', input.tag, input.context]
  for (const platform of input.platforms) args.push('--platform', platform)
  for (const buildArg of input.buildArgs ?? []) args.push('--build-arg', buildArg)
  if (input.noCache === true) args.push('--no-cache')
  args.push('--push')

  if (input.dryRun === true) return { ok: true, digest: '<dry-run>', tag: input.tag }

  const metaDir = mkdtempSync(join(tmpdir(), 'doubulea-release-'))
  const metaFile = join(metaDir, 'metadata.json')
  args.push('--metadata-file', metaFile)
  try {
    const result = spawnSync(input.docker, args, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      // ⚠️ 只透传 docker 自身需要的 PATH；**不**接收任何“构建期 env”：
      //    buildx 不会把宿主 env 转发进 RUN 层（2026-11-27 实测），源配置只能走 `--build-arg`。
      env: dockerEnv(input.docker),
      maxBuffer: 64 * 1024 * 1024,
    })
    const log = `${result.stdout ?? ''}${result.stderr ?? ''}`
    for (const line of log.split('\n')) if (line.trim() !== '') input.onLine?.(line)
    if (result.status !== 0) return { ok: false, error: `docker buildx 退出 ${String(result.status)}`, log }
    const digest = readDigestFromMetadata(metaFile)
    if (digest === undefined) {
      return { ok: false, error: `buildx 成功但 --metadata-file 里没有 manifest list 的 digest：${metaFile}`, log }
    }
    return { ok: true, digest, tag: input.tag, log }
  } finally {
    rmSync(metaDir, { recursive: true, force: true })
  }
}

/**
 * 从 `--metadata-file` 读 top digest（`containerimage.digest`），并校验形状。
 *
 * ⚠️ 两种形状：
 *   · `buildx build`（经典模式）→ 顶层就是 `containerimage.digest`；
 *   · `buildx bake` → 顶层按 target 分组（`{"base":{"containerimage.digest":…}}`）。
 *   以前只认第一种 ⇒ 真 bake 构建后回 "metadata 里没有 digest"（2026-11-25 实测）。
 * ⚠️ **不**回退到 `containerimage.config.digest`：那是镜像 config 的 digest，不是 manifest list
 *   的 top digest；拿错会让全链路（label / 缓存目录 / 复用判据）对不上。
 */
export function readDigestFromMetadata(path) {
  let raw
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
  let metadata = raw
  if (typeof raw['containerimage.digest'] !== 'string') {
    for (const value of Object.values(raw)) {
      if (value !== null && typeof value === 'object' && typeof value['containerimage.digest'] === 'string') {
        metadata = value
        break
      }
    }
  }
  const digest = metadata['containerimage.digest']
  return typeof digest === 'string' && /^sha256:[0-9a-f]{64}$/u.test(digest) ? digest : undefined
}
