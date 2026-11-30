#!/usr/bin/env node
/**
 * release-keygen.mjs —— `pnpm release:keygen`（P1-25a-2）生成**发布签名密钥对**
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §12「发布信任根：detached 签名公钥随部署包分发并可轮换」。
 *
 * ── 用法 ──────────────────────────────────────────────────────────────
 *   pnpm release:keygen -- --out release/keys               默认 ed25519，文件名 = keyId
 *   pnpm release:keygen -- --out release/keys --id 2026-q4  指定 keyId（轮换时便于人认）
 *   pnpm release:keygen -- --out release/keys --alg rsa-pss-sha256
 *   pnpm release:keygen -- --out release/keys --force       覆盖同名文件（**默认拒绝**）
 *
 * ── 产物与分发（**公钥私钥的去向不同**）───────────────────────────────
 *   · `{out}/{keyId}.pem`     —— 私钥（PKCS#8 PEM）。**只在发布机的密钥库里**；绝不进仓库、
 *                                不进 `release-dist`、不进镜像、不进日志。仓库的
 *                                `.gitignore` 已排除 `release/keys/`。
 *   · `{out}/{keyId}.pub.pem` —— 公钥（SPKI PEM）。随**部署包**分发；`release:check --public-key`
 *                                用它做信任根，要求 manifest 头里的公钥**逐字节等于**它。
 *
 * ── 轮换（顺序不能反）─────────────────────────────────────────────────
 *   1. 生成新钥（新 keyId）→ 2. 新钥签一份新 manifest（`signing.keyId` 随之变化）→
 *   3. 把新的 `.pub.pem` 放进部署包（旧的在回滚窗口内**保留**）→ 4. `release:check --public-key 新公钥` 通过后
 *   才删旧公钥。因为 `.sig.keyId` 与 manifest 头的 `signing.keyId` **互锁**，所以"只换 `.sig` 不换 manifest"
 *   （或反之）会在 check 里明确报出来，而不是静静换掉信任根。
 *
 * ⚠️ 本命令**不做**任何验证/签名：它只生成密钥。把它和 `release:build` 分开，是为了让"私钥在不在
 *    这台机器上"这件事一眼可见（CI 里通常只有私钥文件，没有 keygen 的权限）。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { parseArgs } from './lib/cli.mjs'
import { REPO_ROOT } from './lib/inputs.mjs'
import { SIGNATURE_ALGORITHMS, generateKeyPair, keyIdOf } from './lib/signing.mjs'

const C = { red: '\u001b[31m', yellow: '\u001b[33m', green: '\u001b[32m', dim: '\u001b[2m', reset: '\u001b[0m' }

const parsed = parseArgs(process.argv.slice(2), {
  out: 'string',
  id: 'string',
  alg: 'string',
  force: 'boolean',
  help: 'boolean',
}, { positional: 0 })

if (parsed.values.help === true) {
  const own = readFileSync(new URL(import.meta.url), 'utf8').split('\n')
  const start = own.findIndex((line) => line.startsWith(' * ── 用法'))
  const end = own.findIndex((line) => line.startsWith(' * ── 产物与分发'))
  process.stdout.write(`${own.slice(start, end < 0 ? start + 16 : end).map((line) => line.replace(/^ \* ?/u, '')).join('\n')}\n`)
  process.exit(0)
}
if (parsed.errors.length > 0) {
  for (const error of parsed.errors) process.stderr.write(`${C.red}✗${C.reset} ${error}\n`)
  process.exit(2)
}

const algorithm = parsed.values.alg ?? 'ed25519'
if (!SIGNATURE_ALGORITHMS.includes(algorithm)) {
  process.stderr.write(`${C.red}✗${C.reset} 不支持的算法：${algorithm}（可选：${SIGNATURE_ALGORITHMS.join(' / ')}）\n`)
  process.exit(2)
}

const outDir = resolve(parsed.values.out ?? join(REPO_ROOT, 'release/keys'))
const forcedId = parsed.values.id
const pair = generateKeyPair(algorithm)
const keyId = forcedId !== undefined && forcedId.trim() !== '' ? forcedId.trim() : keyIdOf(pair.publicKeyPem)
if (keyId.includes('/') || keyId.includes('\\') || keyId.startsWith('.')) {
  process.stderr.write(`${C.red}✗${C.reset} --id 不能含路径分隔符或以 . 开头：${keyId}\n`)
  process.exit(2)
}

mkdirSync(outDir, { recursive: true })
const privatePath = join(outDir, `${keyId}.pem`)
const publicPath = join(outDir, `${keyId}.pub.pem`)
if (!parsed.values.force && (existsSync(privatePath) || existsSync(publicPath))) {
  process.stderr.write(
    [
      `${C.red}✗${C.reset} ${privatePath} 或 ${publicPath} 已存在 —— 覆盖一把**在用**的发布密钥会让所有已签清单失效。`,
      '  确认要换钥请加 --force（并先读完 release-keygen.mjs 头部"轮换"的四步顺序）。',
    ].join('\n') + '\n',
  )
  process.exit(1)
}

writeFileSync(privatePath, pair.privateKeyPem, { encoding: 'utf8', mode: 0o600 })
chmodSync(privatePath, 0o600)
writeFileSync(publicPath, pair.publicKeyPem, 'utf8')

process.stdout.write(`${C.green}✓${C.reset} 已生成 ${algorithm} 密钥对\n`)
process.stdout.write(`  私钥（**绝不提交 / 绝不进镜像**）：${privatePath}\n`)
process.stdout.write(`  公钥（随部署包分发）：${publicPath}\n`)
// ⚠️ keyId 恒为公钥摘要（`keyIdOf`）：`--id` 只改**文件名**，不改 manifest 头里的 keyId ——
//    manifest 的 keyId 必须由公钥算出来，否则 `.sig` 与 manifest 头的互锁就失去锚点。
process.stdout.write(`  manifest.signing.keyId = ${keyIdOf(pair.publicKeyPem)}\n`)
if (keyId !== keyIdOf(pair.publicKeyPem)) {
  process.stdout.write(`  ${C.dim}文件名用于人认（--id=${keyId}）；manifest 头里的 keyId 恒为公钥摘要${C.reset}\n`)
}
process.stdout.write(`${C.dim}下一步：pnpm release:build -- --release <标识> --signing-key ${privatePath}${C.reset}\n`)
