/**
 * builder 的 docker CLI 封装（P1-25c-1；**唯一**碰 docker 的地方）。
 *
 * 与 `release/lib/docker.mjs` 的三条纪律一致：
 *   ① `--push` 而不是 `--load`：只有 push manifest list 才有 top digest；
 *   ② digest 从 `--metadata-file` 的 `containerimage.digest` 读，**不从 `docker images` 反推**；
 *   ③ 平台是**一次** `--platform a,b`（同一份 manifest list），不是逐平台 push 再手拼。
 *
 * ★ 异步 spawn（不是 `spawnSync`）：取消 / 超时必须真的终止构建；同步调用会让整个 builder
 *   在一条 `docker buildx` 上失去响应（连 `/builder/capabilities` 都探不了）。
 */

import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { isContainerDigest } from '@doubulea/shared'

import { BuildCanceledError, BuildTimeoutError } from './queue.js'

export interface BuildxRunInput {
  dockerBin: string
  /** runtime 构建上下文（含 Dockerfile / install-*.sh / selfcheck.sh） */
  contextDir: string
  dockerfile?: string
  tag: string
  platforms: readonly string[]
  buildArgs: readonly string[]
  /** docker 凭据目录（`DOCKER_CONFIG`） */
  dockerConfigDir?: string
  signal: AbortSignal
  onLine?: (line: string) => void
  /** 额外的 docker 环境（回归脚本不用） */
  env?: Record<string, string>
}

export interface BuildxRunResult {
  /** manifest list 的 top digest */
  digest: string
  /** 汇总日志（失败时排障用；成功时队列已经逐行收过） */
  log: string
}

export async function runBuildx(input: BuildxRunInput): Promise<BuildxRunResult> {
  const metaDir = mkdtempSync(join(tmpdir(), 'doubulea-builder-'))
  const metaFile = join(metaDir, 'metadata.json')
  const args = ['buildx', 'build', '--file', input.dockerfile ?? 'Dockerfile', '--tag', input.tag]
  for (const platform of input.platforms) args.push('--platform', platform)
  for (const buildArg of input.buildArgs) args.push('--build-arg', buildArg)
  args.push('--metadata-file', metaFile, '--push', '.')

  const lines: string[] = []
  let spawnedError: Error | undefined

  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(input.dockerBin, args, {
        cwd: input.contextDir,
        env: {
          ...process.env,
          ...(input.dockerConfigDir === undefined ? {} : { DOCKER_CONFIG: input.dockerConfigDir }),
          ...(input.env ?? {}),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })

      const emit = (chunk: Buffer): void => {
        for (const line of chunk.toString('utf8').split(/\r?\n/u)) {
          if (line.trim() === '') continue
          lines.push(line)
          input.onLine?.(line)
        }
      }
      const stdout = lineChunker(emit)
      const stderr = lineChunker(emit)
      child.stdout.on('data', stdout)
      child.stderr.on('data', stderr)

      const onAbort = (): void => {
        // `docker buildx` 会拉起子进程；先 SIGTERM 让它自己收尾，2s 后再 SIGKILL（同 host attach 的取舍）。
        child.kill('SIGTERM')
        const killTimer = setTimeout(() => child.kill('SIGKILL'), 2_000)
        killTimer.unref?.()
      }
      if (input.signal.aborted) onAbort()
      else input.signal.addEventListener('abort', onAbort, { once: true })

      child.once('error', (error) => {
        spawnedError = error
        reject(error)
      })
      child.once('close', (code, signal) => {
        input.signal.removeEventListener('abort', onAbort)
        stdout.flush()
        stderr.flush()
        if (input.signal.aborted) {
          reject(abortError(input.signal))
          return
        }
        if (code === 0) {
          resolve()
          return
        }
        reject(new Error(`docker buildx 退出 ${String(code)}${signal === null ? '' : `（signal ${signal}）`}`))
      })
    })

    const digest = readDigest(metaFile)
    if (digest === undefined) {
      throw new Error(`buildx 成功但 --metadata-file 里没有 manifest list 的 top digest：${metaFile}`)
    }
    return { digest, log: lines.join('\n') }
  } catch (error) {
    if (spawnedError !== undefined) throw spawnedError
    const detail = lines.slice(-15).join('\n')
    if (error instanceof BuildCanceledError || error instanceof BuildTimeoutError) throw error
    throw new Error(`${error instanceof Error ? error.message : String(error)}${detail === '' ? '' : `\n${detail}`}`, { cause: error })
  } finally {
    rmSync(metaDir, { recursive: true, force: true })
  }
}

/** 从 `--metadata-file` 读 top digest（`containerimage.digest`；老 buildx 只有 config digest） */
export function readDigest(metadataFile: string): string | undefined {
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(readFileSync(metadataFile, 'utf8')) as Record<string, unknown>
  } catch {
    return undefined
  }
  const digest = raw['containerimage.digest'] ?? raw['containerimage.config.digest']
  return typeof digest === 'string' && isContainerDigest(digest) ? digest : undefined
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof BuildTimeoutError) return signal.reason
  if (signal.reason instanceof BuildCanceledError) return signal.reason
  return new BuildCanceledError()
}

/** 按行切块（跨 chunk 的半行也拼起来） */
function lineChunker(emit: (chunk: Buffer) => void): ((chunk: Buffer) => void) & { flush: () => void } {
  let pending = ''
  const onData = (chunk: Buffer): void => {
    pending += chunk.toString('utf8')
    const parts = pending.split(/\r?\n/u)
    pending = parts.pop() ?? ''
    for (const part of parts) if (part.trim() !== '') emit(Buffer.from(part, 'utf8'))
  }
  const flush = (): void => {
    if (pending.trim() !== '') emit(Buffer.from(pending, 'utf8'))
    pending = ''
  }
  return Object.assign(onData, { flush })
}