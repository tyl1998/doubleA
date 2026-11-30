#!/usr/bin/env node
/**
 * s3-inventory.mjs —— S3 对象清单备份（P1-25e-2；设计稿 §10.2 第 1 步「备份 S3 清单」）
 *
 * 由 `migrate-v2/migrate.sh backup` 在**新 backend 镜像**里执行（镜像自带 minio SDK），输出：
 *   <out>.ndjson  每行一个对象：{key,size,etag,lastModified}
 *   <out>.summary.json  {bucket,endpoint,objects,bytes,firstKey,lastKey}
 *
 * 不做下载、不改任何对象；只枚举。对象很多时是流式写入（不把全量清单堆在内存）。
 *
 * 用法：node s3-inventory.mjs /opt/migrate-state/backup/s3-inventory.ndjson
 */

import { createWriteStream, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { Client } from 'minio'

const outPath = process.argv[2]
if (outPath === undefined || outPath === '') {
  console.error('用法：node s3-inventory.mjs <out.ndjson>')
  process.exit(2)
}

const endpointRaw = (process.env.S3_ENDPOINT ?? '').trim()
const accessKey = (process.env.S3_KEY ?? '').trim()
const secretKey = (process.env.S3_SECRET ?? '').trim()
const bucket = (process.env.S3_BUCKET ?? '').trim()
if (endpointRaw === '' || bucket === '' || accessKey === '' || secretKey === '') {
  console.error('缺 S3_ENDPOINT / S3_KEY / S3_SECRET / S3_BUCKET')
  process.exit(1)
}

let endpoint
try {
  endpoint = new URL(endpointRaw)
} catch {
  console.error(`S3_ENDPOINT 不是合法 URL：${endpointRaw}`)
  process.exit(1)
}
const port = endpoint.port === '' ? (endpoint.protocol === 'https:' ? 443 : 80) : Number(endpoint.port)
const client = new Client({
  endPoint: endpoint.hostname,
  port,
  useSSL: endpoint.protocol === 'https:',
  accessKey,
  secretKey,
  region: process.env.S3_REGION ?? 'us-east-1',
})

mkdirSync(dirname(outPath), { recursive: true })
if (existsSync(outPath)) {
  // 每次备份用新的时间戳目录；同名文件存在说明上一次没跑完或参数重复，直接覆盖并明说
  console.warn(`覆盖已存在的清单：${outPath}`)
}

let objects = 0
let bytes = 0
let firstKey
let lastKey

const stream = createWriteStream(outPath, { encoding: 'utf8' })
let streamError
stream.on('error', (error) => { streamError = error })
const writeLine = (line) => new Promise((resolve) => {
  if (stream.write(line)) resolve()
  else stream.once('drain', resolve)
})

try {
  const listing = client.listObjectsV2(bucket, '', true)
  for await (const item of listing) {
    const key = item.name ?? ''
    const size = Number(item.size ?? 0)
    objects += 1
    bytes += size
    firstKey ??= key
    lastKey = key
    await writeLine(`${JSON.stringify({ key, size, etag: item.etag ?? null, lastModified: item.lastModified?.toISOString?.() ?? null })}\n`)
  }
} finally {
  await new Promise((resolve) => stream.end(resolve))
}
if (streamError !== undefined) throw streamError

const summary = {
  generatedAt: new Date().toISOString(),
  bucket,
  endpoint: `${endpoint.protocol}//${endpoint.hostname}:${port}`,
  objects,
  bytes,
  firstKey: firstKey ?? null,
  lastKey: lastKey ?? null,
}
const summaryPath = `${outPath.replace(/\.ndjson$/u, '')}.summary.json`
writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`)
console.log(JSON.stringify(summary, null, 2))