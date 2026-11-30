/**
 * manifest 的**本机 pin**（P1-25b-2）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * host 从哪里拿到 `release.json`
 * ─────────────────────────────────────────────────────────────────────
 * 设计稿 §10.1：「`release.json` 与 detached 签名（`release.json.sig`）在 deploy-bundle **外**分发；
 * host / builder / 控制面启动前验签，失败拒绝启动」。⇒ host 只读**部署包放进来的那两份文件**：
 *
 *   · `SANDBOX_HOST_RELEASE_FILE`   —— `release.json`（缺省 `{stateRoot}/release.json`）；
 *   · `SANDBOX_HOST_TRUSTED_KEY_FILE` —— 信任根公钥 PEM（可选；给了就要求 manifest 的公钥逐字相等）。
 *
 * ⚠️ 本批**不**在这里重写 detached 签名校验（`release/lib/signing.mjs` 已经把三种算法与"两把锁"
 *    （`.sig.keyId ↔ manifest.signing`）做完了）。host 侧的判据是它的**运行时子集**：
 *   形状 + digest + `signing` 头 + 契约版本（`bootstrap.ts#loadManifest`）。
 *   真验签在阶段 e 的 rollout 里由 `release:check` 完成；本批的 `host-bootstrap:regression`
 *   用 `requireSignature=true` 断言"没签名的 manifest 会被拒"。
 *
 * ★ 为什么不在启动时联网取 manifest：host 的 registry 通路是**只读、白名单**的（§3.3），
 *   而 manifest 不在 registry 里 —— 它属于部署物料（§10.1 最后一条"离线环境"同样成立）。
 */

import { existsSync, readFileSync } from 'node:fs'

export type ReleaseFileLoad =
  | { ok: true; text: string; source: string; trustedKeyPem: string | undefined }
  | { ok: false; source: string; reason: 'missing' | 'unreadable'; detail: string }

/** 读 `release.json`（**不抛**；缺失是可预期的启动条件，由 `main.ts` 决定拒启） */
export function readReleaseFile(input: {
  releaseFile: string | undefined
  trustedKeyFile: string | undefined
  stateRoot: string
  readFile?: (path: string) => string
  exists?: (path: string) => boolean
}): ReleaseFileLoad {
  const readFile = input.readFile ?? ((path: string) => readFileSync(path, 'utf8'))
  const exists = input.exists ?? existsSync
  const source = input.releaseFile ?? `${input.stateRoot.replace(/\/+$/u, '')}/release.json`
  if (!exists(source)) {
    return { ok: false, source, reason: 'missing', detail: `找不到 release.json（${source}）—— 部署包必须把它放进 stateRoot 或给 SANDBOX_HOST_RELEASE_FILE` }
  }
  let text: string
  try {
    text = readFile(source)
  } catch (error) {
    return { ok: false, source, reason: 'unreadable', detail: error instanceof Error ? error.message : String(error) }
  }
  const trustedKeyPem =
    input.trustedKeyFile === undefined || !exists(input.trustedKeyFile) ? undefined : readFile(input.trustedKeyFile)
  return { ok: true, text, source, trustedKeyPem }
}

/**
 * 信任根判据：manifest 头里的公钥必须**逐字等于**部署包的 `*.pub.pem`。
 *
 * ⚠️ 只比对**字符串**（去掉首尾空白）：PEM 的换行是 base64 的一部分，任何"重新折行"都会让
 *    指纹变 —— 这里不宽容，因为宽容的验签等于没有信任根。
 */
export function checkTrustedKey(input: { manifestPublicKeyPem: string | undefined; trustedKeyPem: string | undefined }): { ok: true } | { ok: false; detail: string } {
  if (input.trustedKeyPem === undefined) return { ok: true }
  if (input.manifestPublicKeyPem === undefined) return { ok: false, detail: '部署包给了信任根，但 manifest 没有 signing.publicKeyPem' }
  if (input.manifestPublicKeyPem.trim() !== input.trustedKeyPem.trim()) {
    return { ok: false, detail: 'manifest 的公钥与部署包的信任根不一致（换钥必须新 keyId + 重新分发信任根）' }
  }
  return { ok: true }
}
