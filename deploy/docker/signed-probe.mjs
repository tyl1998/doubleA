#!/usr/bin/env node
/**
 * signed-probe.mjs —— 在 **sandbox-host / sandbox-builder 容器内**签发一条 GET
 * （P1-25e-1：rollout 的 `GET /host/sidecars` 与 builder capabilities 判据）。
 *
 * 为什么在容器里跑：签名串只有一份（`shared#canonicalHostRequest` + `hostEnvelopeHeaders`），
 * 部署包不复制一份规范化实现；容器镜像里已经带着 `/app/shared/dist` 与密钥。
 *
 * 用法（由 deploy/scripts/roles.sh 通过 `docker exec -i … node --input-type=module -` 喂进来）：
 *   PROBE_KIND=host     PROBE_BASE=http://127.0.0.1:7300 PROBE_PATH=/host/sidecars PROBE_ID=<hostId>
 *   PROBE_KIND=builder  PROBE_BASE=http://127.0.0.1:7400 PROBE_PATH=/builder/capabilities PROBE_ID=<builderId>
 *
 * 输出：响应体原文（stdout）。HTTP 非 2xx / 网络错 ⇒ 非零退出（调用方按原文打印）。
 */

import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

const shared = await import('/app/shared/dist/index.js')

const kind = process.env.PROBE_KIND ?? 'host'
const base = (process.env.PROBE_BASE ?? '').replace(/\/+$/u, '')
const path = process.env.PROBE_PATH ?? (kind === 'builder' ? '/builder/capabilities' : '/host/sidecars')
const id = process.env.PROBE_ID ?? ''
const keyEnv = kind === 'builder' ? 'SANDBOX_BUILDER_SIGNING_KEY' : 'SANDBOX_HOST_SIGNING_KEY'
const keyFileEnv = kind === 'builder' ? 'SANDBOX_BUILDER_SIGNING_KEY_FILE' : 'SANDBOX_HOST_SIGNING_KEY_FILE'
const check = process.env.PROBE_CHECK ?? ''

function resolveKey() {
  const file = process.env[keyFileEnv]
  if (file !== undefined && file.trim() !== '') return readFileSync(file, 'utf8')
  return process.env[keyEnv] ?? ''
}

const secret = resolveKey()
if (base === '' || id === '' || secret.trim() === '') {
  process.stderr.write(`signed-probe: 缺 PROBE_BASE / PROBE_ID / 签名密钥（kind=${kind}）\n`)
  process.exit(2)
}

const timestamp = String(Date.now())
const nonce = randomBytes(16).toString('hex')
const requestId = randomUUID()
const body = ''
const signature = createHmac('sha256', secret)
  .update(shared.canonicalHostRequest({ method: 'GET', path, timestamp, nonce, requestId, body }), 'utf8')
  .digest('hex')
const headers = {
  ...shared.hostEnvelopeHeaders({ hostId: id, timestamp: Number(timestamp), nonce, requestId, signature }),
}

/**
 * 可选的判据（**在容器内**做，部署机不需要 jq/node）：
 *   · `sidecars`     —— `data.sidecars` 里 egress / relay / dockerCli 三项都 `status=running`；
 *   · `builder-idle` —— `data.running + data.queued === 0`。
 */
function verdict(text) {
  if (check === '') return 0
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return 1
  }
  const data = parsed?.data
  if (check === 'sidecars') {
    const items = Array.isArray(data?.sidecars) ? data.sidecars : []
    const ok = ['egress', 'relay', 'dockerCli'].every((artifact) =>
      items.some((item) => item?.artifact === artifact && item?.status === 'running'),
    )
    return ok ? 0 : 1
  }
  if (check === 'builder-idle') {
    return Number(data?.running ?? 0) + Number(data?.queued ?? 0) === 0 ? 0 : 1
  }
  return 1
}

try {
  const response = await fetch(`${base}${path}`, { method: 'GET', headers })
  const text = await response.text()
  process.stdout.write(text)
  process.exit(response.ok ? verdict(text) : 3)
} catch (error) {
  process.stderr.write(`signed-probe: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
}