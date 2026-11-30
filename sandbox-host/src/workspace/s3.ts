/**
 * workspace 冷备的对象存储适配器（P1-25d-2）
 *
 * 依据：设计稿 §8.1（S3 冷备对象归 S3；**host 直接上传 / 恢复**，控制面只记录 key）、
 *      §8.2（上传 / 恢复计划）、§8.3（冷备失败不阻断主路径，但必须可观测、可重试）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么是接口而不是直接在 backup.ts 里 new Client
 * ─────────────────────────────────────────────────────────────────────
 * `workspace:regression` 不连 MinIO：备份去重、失败保留、GC 回执都能用内存实现逐条核对。
 * 生产实现只此一份（`minio` 与 backend 同源），判据在调用方（`backup.ts` / `gc.ts`）。
 */

import { Readable } from 'node:stream'

import { Client } from 'minio'

import type { HostConfig } from '../config.js'

/** 冷备需要的四个对象操作（多一个都不暴露，便于替身实现） */
export interface WorkspaceObjectStore {
  bucket: string
  /** 对象是否存在 */
  stat(key: string): Promise<boolean>
  /** 上传（调用方已按内容寻址去重；这里不做存在性判断） */
  put(key: string, data: Buffer): Promise<void>
  /** 取字节；不存在 ⇒ `null`（其余错误抛出） */
  get(key: string): Promise<Buffer | null>
  /** 列前缀下的全部对象名 */
  list(prefix: string): Promise<string[]>
  /** 批量删；返回成功 / 失败条数 */
  remove(keys: readonly string[]): Promise<{ removed: number; failed: number }>
}

function parseEndpoint(endpoint: string): { endPoint: string; port: number; useSSL: boolean } {
  const url = new URL(endpoint)
  const useSSL = url.protocol === 'https:'
  return {
    endPoint: url.hostname,
    port: url.port === '' ? (useSSL ? 443 : 80) : Number(url.port),
    useSSL,
  }
}

function isNoSuchKey(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  if (code === 'NoSuchKey' || code === 'NotFound' || code === 'NoSuchBucket') return true
  const message = error instanceof Error ? error.message : ''
  return /NoSuchKey|not exist|does not exist/iu.test(message)
}

async function streamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    if (Buffer.isBuffer(chunk)) chunks.push(chunk)
    else if (typeof chunk === 'string') chunks.push(Buffer.from(chunk))
    else if (chunk instanceof Uint8Array) chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

/** 生产实现（MinIO / S3 协议；与 `backend/src/infra/s3.ts` 同一套 path-style 口径） */
export function createMinioWorkspaceStore(input: NonNullable<HostConfig['s3']>): WorkspaceObjectStore {
  const { endPoint, port, useSSL } = parseEndpoint(input.endpoint)
  const client = new Client({
    endPoint,
    port,
    useSSL,
    accessKey: input.key,
    secretKey: input.secret,
    pathStyle: true,
  })
  let bucketReady: Promise<void> | undefined
  const ensureBucket = (): Promise<void> => {
    bucketReady ??= (async () => {
      if (await client.bucketExists(input.bucket)) return
      try {
        await client.makeBucket(input.bucket)
      } catch (error) {
        if (!(await client.bucketExists(input.bucket))) throw error
      }
    })().catch((error: unknown) => {
      bucketReady = undefined
      throw error
    })
    return bucketReady
  }
  return {
    bucket: input.bucket,
    stat: async (key) => {
      try {
        await client.statObject(input.bucket, key)
        return true
      } catch (error) {
        if (isNoSuchKey(error)) return false
        throw error
      }
    },
    put: async (key, data) => {
      await ensureBucket()
      await client.putObject(input.bucket, key, data, data.byteLength, { 'Content-Type': 'application/octet-stream' })
    },
    get: async (key) => {
      try {
        return await streamToBuffer(await client.getObject(input.bucket, key))
      } catch (error) {
        if (isNoSuchKey(error)) return null
        throw error
      }
    },
    list: async (prefix) => {
      const names: string[] = []
      const stream = client.listObjectsV2(input.bucket, prefix, true)
      for await (const item of stream) {
        if (typeof item.name === 'string' && item.name !== '') names.push(item.name)
      }
      return names
    },
    remove: async (keys) => {
      if (keys.length === 0) return { removed: 0, failed: 0 }
      const results = await client.removeObjects(input.bucket, [...keys])
      const failed = results.filter((entry) => entry != null && entry.Error != null).length
      return { removed: keys.length - failed, failed }
    },
  }
}