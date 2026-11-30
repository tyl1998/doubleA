/**
 * `sandbox-builder` 入口（P1-25c-1）。
 *
 * 启动顺序（失败策略与 host 一致：配置 / 构建上下文错误**拒启**，其余都是降级 + 日志）：
 *   1. `loadBuilderConfig`：env 不合法 ⇒ 非 0 退出；
 *   2. 计算 runtime 构建上下文摘要（请求里的 `buildContextDigest` 必须逐字相等；算不出来就拒启）；
 *   3. 起签名 Build API（不连 PG / Redis / docker —— docker 只在该 job 真正跑起来时才碰）；
 *   4. `SIGTERM` / `SIGINT`：取消在跑的构建 → 关服务。
 *
 * ★ 本文件**唯一**允许 `process.exit` 的是配置 / 上下文 fatal 分支。
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { builderProfileDigest, computeBuildContextDigest, describeBuilderConfig, loadBuilderConfig } from './config.js'
import { createRuntimeBuildRunner, runtimeBuildTag } from './build.js'
import { createBuilderLogger } from './log.js'
import { BuilderQueue } from './queue.js'
import { createBuilderServer } from './server.js'

function builderVersion(): string {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8')
    const parsed = JSON.parse(raw) as { version?: unknown }
    return typeof parsed.version === 'string' ? parsed.version : '0.1.0'
  } catch {
    return '0.1.0'
  }
}

function describeIssues(issues: readonly { field: string; message: string }[]): string {
  return issues.map((issue) => `${issue.field}: ${issue.message}`).join('\n  ')
}

async function main(): Promise<void> {
  const checkOnly = process.argv.includes('--check-config')
  const loaded = loadBuilderConfig()
  if (!loaded.ok) {
    process.stderr.write(`sandbox-builder 配置不合法：\n  ${describeIssues(loaded.issues)}\n`)
    process.exit(2)
    return
  }
  const config = loaded.config
  const logger = createBuilderLogger(config)
  const description = describeBuilderConfig(config)

  const context = (() => {
    try {
      return computeBuildContextDigest(resolve(config.runtimeContext))
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error))
    }
  })()

  if (checkOnly || config.mode === 'check') {
    process.stdout.write('sandbox-builder 配置（--check-config）：\n')
    for (const [key, value] of Object.entries(description)) process.stdout.write(`  ${key}: ${value}\n`)
    if (context instanceof Error) {
      process.stderr.write(`  ✗ runtime 构建上下文不可用：${context.message}\n`)
      process.exit(2)
      return
    }
    process.stdout.write(`  buildContextDigest: ${context.digest}（${String(context.files)} 个文件 / ${String(context.bytes)} 字节）\n`)
    for (const warning of loaded.warnings) process.stderr.write(`  ⚠️ ${warning.field}: ${warning.message}\n`)
    return
  }

  if (context instanceof Error) {
    logger.fatal({ event: 'build-context-unavailable', detail: context.message, root: config.runtimeContext }, 'runtime 构建上下文不可用 —— 拒绝启动（无法核对 buildContextDigest）')
    process.exit(3)
    return
  }

  logger.info({ event: 'config', ...description, buildContextDigest: context.digest, buildContextFiles: context.files }, 'sandbox-builder 启动')

  const queue = new BuilderQueue({
    builderId: config.builderId,
    maxConcurrency: config.maxConcurrency,
    logMaxLines: config.logMaxLines,
    supportedPlatforms: config.platforms,
    runner: createRuntimeBuildRunner(config),
    timeoutMs: config.buildTimeoutMs,
    tagFor: ({ request, coveredPlatforms: _covered }) => runtimeBuildTag({
      config,
      variant: request.variant,
      baseDigest: request.baseDigest,
      buildContextDigest: request.buildContextDigest,
    }),
  })

  const version = builderVersion()
  const server = createBuilderServer({
    config,
    queue,
    version,
    buildContext: context,
    log: (level, fields, message) => logger[level](fields, message),
  })
  const listening = await server.listen()
  logger.info(
    {
      event: 'listening',
      host: listening.host,
      port: listening.port,
      profileDigest: builderProfileDigest(config.profile),
      buildContextDigest: context.digest,
    },
    'Build API 就绪',
  )

  let stopping = false
  const stop = async (signal: string): Promise<void> => {
    if (stopping) return
    stopping = true
    logger.info({ event: 'shutdown', signal }, '收到停止信号')
    await queue.close()
    await server.close()
  }
  process.once('SIGTERM', () => {
    void stop('SIGTERM').then(() => process.exit(0))
  })
  process.once('SIGINT', () => {
    void stop('SIGINT').then(() => process.exit(0))
  })
}

main().catch((error: unknown) => {
  process.stderr.write(`sandbox-builder 启动失败：${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`)
  process.exit(1)
})