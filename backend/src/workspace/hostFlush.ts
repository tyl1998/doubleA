/**
 * workspace 冷备 flush 的统一入口（P1-25d-2）
 *
 * 依据：设计稿 §8.2「flush：**turn 结束、容器停止、host drain / 优雅停机时必须 flush 冷备完成**再结束」、
 *      §8.3（计划内停机 RPO = 0）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么只有 host
 * ─────────────────────────────────────────────────────────────────────
 * P1-25e-4 起字节与冷备都在 host（控制面不再挂工作区目录）。调用方（轮末 / 停容器 / drain）
 * 统一走这里，向持有该会话的 host 发一次 flush。
 * ⚠️ host 调用失败**不抛**：flush 是收尾的尽力步骤，不能把一轮正常结束 / 一次 stop 变成失败。
 */

import { getLogger } from '../infra/logger.js'
import { getPrisma } from '../infra/prisma.js'
import { flushWorkspaceOnHost, resolveHostTarget } from '../sandbox/hostClient.js'
import { readWorkspaceOwner } from '../sandbox/owner.js'
import { workspaceIdOfConversation } from './service.js'

/** 轮末 / 停容器：把一个工作区的去抖队列排空（host） */
export async function flushWorkspaceBackupsForConversation(conversationId: string): Promise<void> {
  try {
    const workspaceId = await workspaceIdOfConversation(conversationId)
    const owner = await readWorkspaceOwner(workspaceId).catch(() => undefined)
    if (owner === undefined) return
    const host = await resolveHostTarget(owner)
    if (host === undefined) return
    await flushWorkspaceOnHost({ host, workspaceId, timeoutMs: 5 * 60_000 })
  } catch (error) {
    getLogger().warn({ err: error, conversationId }, 'host 工作区冷备 flush 失败（已忽略；host 退出前还会再 flush）')
  }
}

/** drain / 优雅停机：把一台 host 上所有活会话的冷备排空（尽力，逐会话） */
export async function flushHostWorkspaceBackups(hostId: string): Promise<{ conversations: number; failed: number }> {
  const host = await resolveHostTarget(hostId).catch(() => undefined)
  if (host === undefined) return { conversations: 0, failed: 0 }
  const rows = await getPrisma().sandbox.findMany({
    where: { instanceId: hostId, status: { in: ['CREATING', 'RUNNING'] } },
    select: { conversationId: true },
    distinct: ['conversationId'],
  })
  const conversations = await getPrisma().conversation.findMany({
    where: { id: { in: rows.map((row) => row.conversationId) } },
    select: { id: true, workspaceId: true },
  })
  const workspaceIds = new Map<string, string>()
  for (const conversation of conversations) {
    workspaceIds.set(conversation.id, conversation.workspaceId ?? conversation.id)
  }
  let failed = 0
  for (const row of rows) {
    const workspaceId = workspaceIds.get(row.conversationId) ?? row.conversationId
    try {
      await flushWorkspaceOnHost({ host, workspaceId, timeoutMs: 5 * 60_000 })
    } catch (error) {
      failed += 1
      getLogger().warn({ err: error, hostId, conversationId: row.conversationId, workspaceId }, 'drain 前 flush 工作区冷备失败（继续其余会话）')
    }
  }
  return { conversations: rows.length, failed }
}
