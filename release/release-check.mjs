#!/usr/bin/env node
/**
 * release-check.mjs —— `pnpm release:check`（P1-25a-2）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §5.2（manifest 规则）/ §12（发布信任根）/ §13
 *      （「新增 `pnpm release:check`：manifest 签名、manifest list/platform 覆盖、digest（top digest
 *      单一口径）、契约范围、`inputsHash` 增量重建」）。
 *
 * ── 用法 ──────────────────────────────────────────────────────────────
 *   pnpm release:check                          校验 release-dist/ 里的三件套（离线）
 *   pnpm release:check -- --dir <目录>          校验别处的三件套
 *   pnpm release:check -- --public-key k.pem    同时要求签名等于信任根（部署包里那份公钥）
 *   pnpm release:check -- --previous            额外跑增量判据（与 <目录>/previous/release.json 比）
 *   pnpm release:check -- --inputs              额外重算本仓 inputsHash 并比对（发布前自检）
 *   pnpm release:check -- --digests             额外用 `docker buildx imagetools inspect` 读回 digest
 *   pnpm release:check -- --push                同 --digests（= release:build 末尾的"推完再验"）
 *   pnpm release:check -- --no-signature        跳过验签（**只允许本地排障**）
 *   pnpm release:check -- --json                机器可读输出（CI 转发）
 *
 * ── 退出码 ────────────────────────────────────────────────────────────
 *   0 = 全部判据通过（warn 不影响退出码：离线核不到 digest 与 digest 不符是两件事）
 *   1 = 有 error
 *   2 = 参数 / 环境错（找不到 shared 契约、找不到 docker 却要求 --digests）
 *
 * ⚠️ 它**不构建、不推送、不改任何文件**（`--inputs` 只读仓库）。要产出三件套请用 `pnpm release:build`。
 */
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { parseArgs } from './lib/cli.mjs'
import { RELEASE_ARTIFACTS, inspectWithDocker, runReleaseCheck } from './lib/check.mjs'
import { buildxAvailable, dockerAvailable, findDocker } from './lib/docker.mjs'
import { REPO_ROOT } from './lib/inputs.mjs'

const CLI = 'release:check'
const C = { red: '\u001b[31m', yellow: '\u001b[33m', green: '\u001b[32m', dim: '\u001b[2m', reset: '\u001b[0m' }

function print(level, text) {
  const prefix = level === 'error' ? `${C.red}✗${C.reset}` : level === 'warn' ? `${C.yellow}!${C.reset}` : `${C.green}✓${C.reset}`
  process.stdout.write(`${prefix} ${text}\n`)
}

const parsed = parseArgs(process.argv.slice(2), {
  dir: 'string',
  'public-key': 'string',
  'trust-root': 'string',
  previous: 'boolean',
  inputs: 'boolean',
  digests: 'boolean',
  push: 'boolean',
  'no-signature': 'boolean',
  json: 'boolean',
  help: 'boolean',
}, { positional: 0 })

if (parsed.errors.length > 0) {
  for (const error of parsed.errors) print('error', error)
  process.exit(2)
}
if (parsed.values.help === true) {
  const own = readFileSync(new URL(import.meta.url), 'utf8')
  const lines = own.split('\n')
  const start = lines.findIndex((line) => line.startsWith(' * ── 用法'))
  const end = lines.findIndex((line) => line.startsWith(' * ── 退出码'))
  const usage = lines.slice(start, end < 0 ? start + 20 : end).map((line) => line.replace(/^ \* ?/u, ''))
  process.stdout.write(`${usage.join('\n')}\n`)
  process.exit(0)
}

const dir = resolve(parsed.values.dir ?? resolve(REPO_ROOT, 'release-dist'))
const publicKeyPath = parsed.values['public-key'] ?? parsed.values['trust-root'] ?? process.env.RELEASE_TRUSTED_PUBLIC_KEY
let publicKeyPem
if (typeof publicKeyPath === 'string' && publicKeyPath !== '') {
  if (!existsSync(publicKeyPath)) {
    print('error', `找不到信任根公钥：${publicKeyPath}`)
    process.exit(2)
  }
  publicKeyPem = readFileSync(publicKeyPath, 'utf8')
}

const wantDigests = parsed.values.digests === true || parsed.values.push === true
let inspectDigest
if (wantDigests) {
  const docker = findDocker()
  if (docker === undefined) {
    print('error', '要求 --digests / --push，但找不到 docker（可用 DOCKER_BIN 指定）')
    process.exit(2)
  }
  const daemon = dockerAvailable(docker)
  if (!daemon.ok) {
    print('error', `要求 --digests / --push，但 docker daemon 不可达：${daemon.detail}`)
    process.exit(2)
  }
  if (!buildxAvailable(docker).ok) {
    print('error', '要求 --digests / --push，但本机没有 docker buildx（registry 直连读回需要它）')
    process.exit(2)
  }
  inspectDigest = (targets) => inspectWithDocker(docker, targets)
}

const result = await runReleaseCheck({
  dir,
  ...(publicKeyPem === undefined ? {} : { publicKeyPem }),
  signature: parsed.values['no-signature'] === true ? 'skip' : 'auto',
  digests: wantDigests ? 'local' : 'auto',
  previous: parsed.values.previous === true,
  inputs: parsed.values.inputs === true,
  ...(inspectDigest === undefined ? {} : { inspectDigest }),
})

if (parsed.values.json === true) {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
} else {
  process.stdout.write(`${C.dim}${CLI} · ${dir}${C.reset}\n`)
  for (const finding of result.findings) {
    print(finding.level, `[${finding.id}] ${finding.message}`)
    for (const line of finding.detail ?? []) process.stdout.write(`      ${C.dim}${line}${C.reset}\n`)
  }
  const errors = result.findings.filter((finding) => finding.level === 'error').length
  const warns = result.findings.filter((finding) => finding.level === 'warn').length
  process.stdout.write(
    result.ok
      ? `\n${C.green}release:check 通过${C.reset}（${result.summary.release ?? '?'}；warn ${warns}，error 0）\n`
      : `\n${C.red}release:check 失败${C.reset}（error ${errors}，warn ${warns}）—— 修掉上面的 ✗ 再部署；三件套：${RELEASE_ARTIFACTS.manifest} / ${RELEASE_ARTIFACTS.signature} / ${RELEASE_ARTIFACTS.bundle}\n`,
  )
}
process.exit(result.ok ? 0 : 1)
