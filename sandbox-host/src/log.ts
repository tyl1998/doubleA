/**
 * 日志（P1-25b-2）：pino，字段与 backend 保持同一套（`component` / `hostId` / `event`）。
 *
 * ⚠️ **不打印任何秘密**：`config.ts#describeHostConfig` 已经把签名密钥 / registry 密码 / 代理 token
 * 收敛成"已设置"，这里只消费它。设计稿 §9「SandboxSpec 只带容器当次必需的短期材料；host 不落盘、
 * 不写日志」是**同一批纪律**的延续（env 里的 LLM Key / git token 不得进 host 日志）。
 */

import { pino, type Logger } from 'pino'

import type { HostConfig } from './config.js'

/**
 * 造 logger。
 *
 * ⚠️ **刻意不用 `pino-pretty` 的 transport**：host 镜像里不装它（`logPretty` 这类可选依赖会让
 *   "生产镜像少一个包 ⇒ 启动即崩"，与 `backend/src/logger` 的取舍一致）。本机想看彩色就用
 *   `pnpm --filter @doubulea/sandbox-host dev | pino-pretty`。
 */
export function createHostLogger(config: Pick<HostConfig, 'logLevel' | 'hostId'>): Logger {
  return pino({
    level: config.logLevel,
    base: { component: 'sandbox-host', hostId: config.hostId },
  })
}
