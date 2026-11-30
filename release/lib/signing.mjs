/**
 * manifest 规范化 + 分离式签名 + `bundle.sha256`（P1-25a-2）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §5.2（三件套 `release.json` / `release.json.sig` /
 *      `bundle.sha256`）/ §12「发布信任根：detached 签名公钥随部署包分发并可轮换；`bundle.sha256`
 *      单独校验；验签失败不启动」。
 *
 * ─────────────────────────────────────────────────────────────────────
 * ★ 为什么是"分离式签名 + 规范化字节"
 * ─────────────────────────────────────────────────────────────────────
 * `release.json` 会被人打开看一眼再保存（编辑器改缩进 / 换行 = 字节变了、语义没变）。若签名覆盖
 * 文件原始字节，这种无害操作会让 check 假失败，最后大家的反应一定是"把验签关掉"。所以：
 *   · 签名对象 = **`sortKeys(manifest)` 的 `JSON.stringify(_, null, 2) + '\n'`**（见 `canonicalManifestJson`）；
 *   · `.sig` 是一个小 JSON（算法 / keyId / 签名），**不写回 manifest** ⇒ 不会形成"签了又要改体"的自指；
 *   · 只依赖 `node:crypto`（`release/**` 是零依赖纯 JS，发布机不需要 `pnpm install`）。
 *
 * ★ 算法按发布机能力**自适应**（显式 `--alg` 时只认那一种）：
 *   `ed25519`（最佳：短签名、无参数坑）→ `ecdsa-p256-sha256` → `rsa-pss-sha256`。
 *   验签**只按 `.sig` 里声明的算法**验，不做"换一种再试"（那会把"算法降级"变成隐形攻击面）。
 *
 * ★ 轮换：manifest 头部带 `signing {keyId, publicKeyPem}`，验签同时要求
 *   `.sig.keyId === manifest.signing.keyId` **且** `.sig.publicKeyPem === manifest.signing.publicKeyPem`，
 *   然后用 `.sig` 里那把公钥验签。于是"换钥 = 新 keyId"，旧 manifest 仍然用旧钥验过；
 *   而把 `.sig` 指向另一把钥也会被 manifest 头挡住。**两次删除**（header ↔ sig 互锁）之后才能
 *   在没有信任根的情况下自洽 —— 部署包里那一份 public key 文件（`release-dist/keys/*.pub.pem`）
 *   是最后的锚：`release:check --public-key <file>`（或 `RELEASE_TRUSTED_PUBLIC_KEY`）要求
 *   manifest 头里的公钥**逐字节等于**信任根。
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'

import { canonicalManifestJson, sortKeys } from './shared-contract.mjs'

/** `.sig` 文件里 `version` 的取值（改 `.sig` 形状时 +1，并让 check 明确报"签名格式不认识"） */
export const SIGNATURE_FORMAT_VERSION = 1

/** 支持的签名算法（**顺序即"没有指针时的偏好"**；越靠前越窄的密钥越好管） */
export const SIGNATURE_ALGORITHMS = Object.freeze(['ed25519', 'ecdsa-p256-sha256', 'rsa-pss-sha256'])

/** 算法 → `node:crypto` 的签名参数 */
const NODE_ALGORITHM = Object.freeze({
  ed25519: { algorithm: null, options: null, keyType: 'ed25519' },
  'ecdsa-p256-sha256': { algorithm: 'sha256', options: { keyFormat: 'der', dsaEncoding: 'der' }, keyType: 'ec' },
  'rsa-pss-sha256': { algorithm: 'sha256', options: { keyFormat: 'der', padding: 6, saltLength: 32 }, keyType: 'rsa' },
})

/**
 * 生成一对新密钥（`release:keygen`）。
 *
 * 只产出**私钥文件与公钥文件**（PEM）。⚠️ 私钥**绝不**进仓库、不进 `release-dist`、不进镜像；
 * 公钥随部署包分发（`release-dist/keys/{keyId}.pub.pem`）。
 */
export function generateKeyPair(algorithm = 'ed25519') {
  const spec = NODE_ALGORITHM[algorithm]
  if (spec === undefined) throw new Error(`不支持的签名算法：${algorithm}（可选：${SIGNATURE_ALGORITHMS.join(' / ')}）`)
  const pair =
    spec.keyType === 'ed25519'
      ? generateKeyPairSync('ed25519')
      : spec.keyType === 'ec'
        ? generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
        : generateKeyPairSync('rsa', { modulusLength: 3072, publicExponent: 0x10001 })
  return {
    algorithm,
    privateKeyPem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }),
  }
}

/** 公钥 PEM → `keyId`（`sha256:<hex>` 前 16 位 hex，便于人读；钥匙换了 id 一定变） */
export function keyIdOf(publicKeyPem) {
  const normalized = normalizePem(publicKeyPem)
  const hex = createHash('sha256').update(normalized, 'utf8').digest('hex')
  return `sha256:${hex.slice(0, 16)}`
}

/**
 * 从 `--alg` 指针或密钥本身推断算法。
 *
 * 顺序：显式指针（**必须与密钥类型一致**，不一致就报错，不静默改算法）→ 密钥类型推断。
 */
export function resolveAlgorithm(privateKeyPem, requested) {
  const key = createPrivateKey(privateKeyPem)
  const inferred = key.asymmetricKeyType === 'ed25519' ? 'ed25519' : key.asymmetricKeyType === 'ec' ? 'ecdsa-p256-sha256' : key.asymmetricKeyType === 'rsa' ? 'rsa-pss-sha256' : undefined
  if (inferred === undefined) throw new Error(`私钥类型不支持：${String(key.asymmetricKeyType)}`)
  if (requested !== undefined && requested !== '') {
    if (!SIGNATURE_ALGORITHMS.includes(requested)) throw new Error(`不支持的签名算法：${requested}`)
    if (requested !== inferred) throw new Error(`--alg=${requested} 与私钥类型（${inferred}）不一致`)
    return inferred
  }
  return inferred
}

/** PEM 规范化：去 BOM、CRLF → LF、去掉末尾多余空白（验签前两边都过一遍，避免"只差一个换行"） */
export function normalizePem(pem) {
  return `${pem.replace(/^\uFEFF/u, '').replace(/\r\n/gu, '\n').trim()}\n`
}

/**
 * 对 manifest 签名。
 *
 * @param {{manifest: object, privateKeyPem: string, algorithm?: string}} input
 * @returns {{version: number, algorithm: string, keyId: string, publicKeyPem: string, payload: string, signature: string}}
 */
export function signManifest(input) {
  // ⚠️ 先补齐 `signing` 头**再**算规范化字节：manifest 头里的公钥是签名对象的一部分
  //    （`signing` 与 `.sig` 互锁），若签名后才补头，"签的字节"与"落盘的字节"就不同 ⇒ 永远验不过。
  //    补头必须原地发生，调用方随后落盘的那一份才是被签过的那一份。
  if (input.manifest.signing === undefined && input.algorithm !== 'no-header') {
    input.manifest.signing = {
      keyId: keyIdOf(normalizePem(createPublicKey(createPrivateKey(input.privateKeyPem)).export({ type: 'spki', format: 'pem' }))),
      publicKeyPem: normalizePem(createPublicKey(createPrivateKey(input.privateKeyPem)).export({ type: 'spki', format: 'pem' })),
    }
  }
  const algorithm = resolveAlgorithm(input.privateKeyPem, input.algorithm)
  const spec = NODE_ALGORITHM[algorithm]
  const payload = canonicalManifestJson(input.manifest)
  const privateKey = createPrivateKey(input.privateKeyPem)
  const publicKeyPem = normalizePem(createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }))
  const signature =
    spec.algorithm === null
      ? sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64')
      : sign(spec.algorithm, Buffer.from(payload, 'utf8'), { key: privateKey, ...spec.options }).toString('base64')
  return {
    version: SIGNATURE_FORMAT_VERSION,
    algorithm,
    keyId: keyIdOf(publicKeyPem),
    publicKeyPem,
    /** 签名覆盖的规范化字节的 digest（人看 / 排障；验签不用它 —— 以真正签的字节为准） */
    payload: `sha256:${createHash('sha256').update(payload, 'utf8').digest('hex')}`,
    signature,
  }
}

/**
 * 验签（**只按 `.sig` 声明的算法**）。
 *
 * 判据顺序（**每一条都是一个可以单独红/绿的结论**）：
 *   ① 形状：`version` / `algorithm` / `keyId` / `publicKeyPem` / `signature` 齐全且合法；
 *   ② 互锁：`.sig.keyId` 与 `.sig.publicKeyPem` 都必须等于 manifest 头部 `signing`（换钥必须同时改头）；
 *   ③ 信任根（可选）：给了 `trustedPublicKeyPem` ⇒ manifest 头里的公钥必须逐字节等于它；
 *   ④ 密码学：用 `.sig.publicKeyPem` 验 `canonicalManifestJson(manifest)`。
 */
export function verifyManifestSignature(input) {
  const problems = []
  const { manifest, signature, trustedPublicKeyPem } = input
  const sig = signature
  if (sig === null || typeof sig !== 'object') {
    return { ok: false, problems: ['release.json.sig 不是 JSON 对象'] }
  }
  if (sig.version !== SIGNATURE_FORMAT_VERSION) problems.push(`.sig.version = ${String(sig.version)}，本工具只认 ${SIGNATURE_FORMAT_VERSION}`)
  if (!SIGNATURE_ALGORITHMS.includes(sig.algorithm)) problems.push(`.sig.algorithm 不支持：${String(sig.algorithm)}`)
  if (typeof sig.signature !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/u.test(sig.signature)) problems.push('.sig.signature 不是 base64')
  if (typeof sig.publicKeyPem !== 'string' || !sig.publicKeyPem.includes('BEGIN PUBLIC KEY')) problems.push('.sig.publicKeyPem 不是 SPKI PEM 公钥')
  const signing = manifest?.signing
  if (signing === null || typeof signing !== 'object') {
    problems.push('manifest 缺 signing{keyId, publicKeyPem} 头')
  } else {
    if (signing.keyId !== sig.keyId) problems.push(`manifest.signing.keyId（${String(signing.keyId)}）与 .sig.keyId（${String(sig.keyId)}）不一致 —— 换钥必须同批改 manifest 头`)
    if (normalizePem(String(signing.publicKeyPem ?? '')) !== normalizePem(String(sig.publicKeyPem ?? ''))) {
      problems.push('manifest.signing.publicKeyPem 与 .sig.publicKeyPem 不一致 —— 公钥被单独换过')
    }
  }
  if (trustedPublicKeyPem !== undefined && trustedPublicKeyPem !== null) {
    const trusted = normalizePem(trustedPublicKeyPem)
    if (normalizePem(String(signing?.publicKeyPem ?? '')) !== trusted) {
      problems.push(`manifest 头里的公钥不等于信任根（${keyIdOf(trusted)}）—— 这份 manifest 不是用受信钥签的`)
    }
    if (normalizePem(String(sig.publicKeyPem ?? '')) !== trusted) problems.push('.sig 里的公钥不等于信任根')
  }
  if (problems.length > 0) return { ok: false, problems, keyId: sig.keyId, algorithm: sig.algorithm }
  try {
    const spec = NODE_ALGORITHM[sig.algorithm]
    const key = createPublicKey(sig.publicKeyPem)
    const payload = Buffer.from(canonicalManifestJson(sortKeys(manifest)), 'utf8')
    const signatureBytes = Buffer.from(sig.signature, 'base64')
    const ok =
      spec.algorithm === null
        ? verify(null, payload, key, signatureBytes)
        : verify(spec.algorithm, payload, { key, ...spec.options }, signatureBytes)
    if (!ok) return { ok: false, problems: ['签名不匹配（manifest 内容与 .sig 不一致）'], keyId: sig.keyId, algorithm: sig.algorithm }
    if (sig.payload !== undefined && sig.payload !== `sha256:${createHash('sha256').update(payload, 'utf8').digest('hex')}`) {
      return { ok: false, problems: ['.sig.payload 指向的字节与本次规范化结果不同（manifest 被改过）'], keyId: sig.keyId, algorithm: sig.algorithm }
    }
    return { ok: true, keyId: sig.keyId, algorithm: sig.algorithm }
  } catch (error) {
    return { ok: false, problems: [`验签失败：${error instanceof Error ? error.message : String(error)}`], keyId: sig.keyId, algorithm: sig.algorithm }
  }
}

/**
 * `bundle.sha256` 的内容：**只覆盖 `release.json` 与 `release.json.sig` 两个文件**（各自的 `sha256`），
 * 以及（可选）镜像 bundle 的 `name + sha256`。
 *
 * 为什么不含 manifest 自己：`bundle.sha256` 要被写进 manifest 才能"自校验"，那就自指了。
 * 设计稿 §5.2 的口径是：manifest 与 `.sig` 在 bundle **外**分发，bundle 自身完整性用 `bundle.sha256`。
 * 这里落成"三件套内部互相校验"：
 *   · `bundle.sha256` 覆盖 manifest 与 sig（**文件原始字节**：它们就是被分发的对象）；
 *   · manifest 的 `signing` 头覆盖签名与公钥；
 *   · `.sig` 覆盖 manifest 的**规范化字节**。
 * 三者缺一都不能自洽地替换其中任何一份。
 */
export function bundleChecksums(files) {
  const lines = []
  for (const file of files) {
    const digest = createHash('sha256').update(file.bytes).digest('hex')
    lines.push(`${digest}  ${file.name}`)
  }
  return `${lines.sort().join('\n')}\n`
}

/** 解析 `bundle.sha256`（`<hex>  <name>` 每行一条；忽略空行与 `#` 注释） */
export function parseBundleChecksums(text) {
  const files = []
  for (const rawLine of text.replace(/\r\n/gu, '\n').split('\n')) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/u.exec(line)
    if (match === null) return { ok: false, error: `无法解析的校验和行：${line}` }
    files.push({ name: match[2], sha256: match[1] })
  }
  if (files.length === 0) return { ok: false, error: 'bundle.sha256 为空' }
  return { ok: true, files }
}

/**
 * 校验一组文件的字节与 `bundle.sha256` 一致。
 *
 * @param {{expected: {name: string, sha256: string}[], present: Record<string, Buffer>}} input
 */
export function checkBundleChecksums(input) {
  const problems = []
  const names = new Set(input.expected.map((file) => file.name))
  for (const file of input.expected) {
    const bytes = input.present[file.name]
    if (bytes === undefined) {
      problems.push(`bundle.sha256 列了 ${file.name}，但目录里没有它`)
      continue
    }
    const actual = createHash('sha256').update(bytes).digest('hex')
    if (actual !== file.sha256) problems.push(`${file.name} 的 sha256 不匹配（期望 ${file.sha256}，实际 ${actual}）`)
  }
  for (const name of Object.keys(input.present)) {
    if (!names.has(name)) problems.push(`${name} 不在 bundle.sha256 里（多出来的文件不做完整性校验）`)
  }
  return { ok: problems.length === 0, problems }
}
