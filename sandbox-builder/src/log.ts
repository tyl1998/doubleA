/**
 * 日志（P1-25c-1）：pino，与 host 同一套字段（`component` / `builderId` / `event`）。
 *
 * ⚠️ builder 的日志会被贴到构建任务的日志流里 ⇒ 这里只记"自己发生了什么"，**不**把 registry
 *   凭据 / 签名密钥写进去（`describeBuilderConfig` 已把它们收敛成"已设置"）。
 */

import { pino, type Logger } from 'pino'

import type { BuilderConfig } from './config.js'

export function createBuilderLogger(config: Pick<BuilderConfig, 'logLevel' | 'builderId'>): Logger {
  return pino({
    level: config.logLevel,
    base: { component: 'sandbox-builder', builderId: config.builderId },
  })
}