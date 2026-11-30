/**
 * 制品 GC 的**执行面**（P1-25f-1）—— 按 `shared#planArtifactGc` 的计划删物化目录与镜像。
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §5.3（toolbox / agent 按 digest 物化）/
 *       §十二（registry / 离线：保留策略）；实施计划 P1-25f-1。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 三条安全纪律
 * ─────────────────────────────────────────────────────────────────────
 *   ① **没有 docker / 容器清单读不到 ⇒ 不删任何东西**：GC 的存活判据包含"运行中容器的 label"，
 *      读不到清单就无法证明"没人用"；此时宁可整轮失败，也不能凭 manifest 猜着删。
 *   ② **目录删失败 ⇒ 不删镜像**：目录删不掉通常意味着有人在 bind（或权限不对）；镜像先留着，
 *      下一轮再试。镜像被其它容器引用时 docker 会拒删，同样保留。
 *   ③ **只动三个 repo / 两个根**：runtime / toolbox / agent。base、侧车、host 镜像的生命周期归部署与
 *      registry 保留策略，不在本模块的删除面里。
 *
 * ⚠️ host 不重新计算"该不该删"：计划来自 `shared`；这里只回答"这一项执行结果是什么"。
 */

import { rm, rmdir, stat } from 'node:fs/promises'

import {
  HOST_API_CONTRACT_VERSION,
  digestOfMaterializedDir,
  planArtifactGc,
  type ArtifactGcPlanItem,
  type HostArtifactGcItem,
  type HostArtifactGcResult,
  type HostArtifactGcRequest,
  type ReleaseManifest,
} from '@doubulea/shared'

import { AgentBundle, listAgentDigests, listAgentSegments } from '../bundles/agentBundle.js'
import { ToolboxBundle, listMaterializedDigests, makeTreeWritableForRemoval } from '../bundles/toolboxBundle.js'
import { DockerClient } from '../docker/client.js'
import { readLocalImages } from './localImages.js'
import type { ArtifactManager } from './manager.js'
import type { CommandRunner } from '../exec.js'

export interface ArtifactGcOptions {
  manifest: Pick<ReleaseManifest, 'runtimes' | 'sandbox'>
  manager: Pick<ArtifactManager, 'repoFor' | 'runtimeRepos'>
  toolbox: ToolboxBundle
  agent: AgentBundle
  dockerBin?: string
  runner: CommandRunner
  /** 本机沙箱容器 label（`lifecycle.listContainers` 的投影）；读不到 ⇒ GC 失败（见纪律 ①） */
  containers: () => Promise<readonly Readonly<Record<string, string>>[]>
  log?: { warn?: (fields: Record<string, unknown>, message: string) => void }
}

/** GC 失败（server 映射成 5xx；`reason` 进信封，**不扩** `shared#ERROR_CODES`） */
export class ArtifactGcError extends Error {
  readonly status: number
  readonly reason: string

  constructor(status: number, reason: string, message: string) {
    super(message)
    this.name = 'ArtifactGcError'
    this.status = status
    this.reason = reason
  }
}

export class ArtifactGc {
  private readonly options: ArtifactGcOptions

  constructor(options: ArtifactGcOptions) {
    this.options = options
  }

  /** 执行一轮（`dryRun` 只算计划；幂等：重复调用不会因为"目标已不在"而失败） */
  async collect(request: Omit<HostArtifactGcRequest, 'contractVersion'> = {}): Promise<HostArtifactGcResult> {
    const dryRun = request.dryRun === true
    const containers = await this.options.containers().catch((error: unknown) => {
      throw new ArtifactGcError(502, 'container-list-failed', `读不到本机容器清单：${errorMessage(error)}`)
    })

    const images = await readLocalImages({ dockerBin: this.options.dockerBin, runner: this.options.runner })
    if (images.error !== undefined) {
      throw new ArtifactGcError(502, 'docker-unavailable', `读不到本机镜像清单：${images.error}`)
    }

    const toolboxRootDigests = (await listMaterializedDigests(this.toolboxRoot())).map(digestOfMaterializedDir)
    const agentRoot = this.agentRoot()
    const agentDigests = (await listAgentDigests(agentRoot)).map((name) => `sha256:${name}`)
    const agentSegments = await listAgentSegments(agentRoot)

    const plan = planArtifactGc({
      manifest: this.options.manifest,
      ...(request.keep === undefined ? {} : { extraKeep: request.keep }),
      containers,
      inventory: {
        images: images.images,
        toolboxDigests: toolboxRootDigests.filter((digest): digest is string => digest !== undefined),
        agentDigests,
        agentSegments,
        repos: {
          toolbox: this.options.manager.repoFor('toolbox'),
          agent: this.options.manager.repoFor('agent'),
          runtime: this.options.manager.runtimeRepos(),
        },
      },
    })

    const items: HostArtifactGcItem[] = []
    let removed = 0
    let failed = 0
    for (const item of plan.items) {
      const receipt = await this.apply(item, dryRun)
      if (receipt.failed) failed += 1
      if (!dryRun && (receipt.imageRemoved || receipt.materializedRemoved)) removed += 1
      items.push(receipt)
    }

    return {
      contractVersion: HOST_API_CONTRACT_VERSION,
      dryRun,
      keep: plan.keep,
      items,
      planned: plan.items.length,
      removed,
      failed,
    }
  }

  private async apply(item: ArtifactGcPlanItem, dryRun: boolean): Promise<HostArtifactGcItem> {
    const materializedPath = this.materializedPathOf(item)
    const receipt: HostArtifactGcItem = {
      kind: item.kind,
      digest: item.digest,
      variant: item.variant ?? null,
      segments: item.segments,
      imageRef: item.imageRef ?? null,
      materializedPath: materializedPath ?? null,
      imageRemoved: false,
      materializedRemoved: false,
      failed: false,
      message: null,
    }
    if (dryRun) return receipt

    if (item.removeMaterialized && materializedPath !== undefined) {
      try {
        if (item.kind === 'agent') {
          for (const segment of item.materializedSegments) {
            const segmentPath = this.options.agent.pathFor(item.digest, segment)
            await makeTreeWritableForRemoval(segmentPath)
            await rm(segmentPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
          }
          // 两段都删完才收父目录；`rmdir` 对非空目录会 ENOTEMPTY（说明还有别的段 / 半成品目录在用）。
          await rmdir(this.options.agent.parentPathFor(item.digest)).catch(() => undefined)
          // 只认"计划里要删的段真的都不在了"；父目录留下半成品目录不算删成功（下一轮再来）。
          const remainingSegments = await Promise.all(
            item.materializedSegments.map(async (segment) => pathExists(this.options.agent.pathFor(item.digest, segment))),
          )
          if (remainingSegments.some(Boolean)) throw new Error('段目录仍存在（权限 / 占用）')
        } else {
          // toolbox 物化树是只读的（目录 0555）；host 是 owner 但 rm 仍需要目录写位。
          await makeTreeWritableForRemoval(materializedPath)
          await rm(materializedPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
          if (await pathExists(materializedPath)) throw new Error('目录仍存在（权限 / 占用）')
        }
        receipt.materializedRemoved = true
      } catch (error) {
        receipt.failed = true
        receipt.message = `物化目录删除失败：${errorMessage(error)}`
        this.options.log?.warn?.({ kind: item.kind, digest: item.digest, materializedPath }, receipt.message)
        // 纪律 ②：目录删不掉 ⇒ 镜像先留着（可能正被 bind / 权限不对）
        return receipt
      }
    }

    if (item.removeImage && item.imageRef !== undefined) {
      const client = new DockerClient({ runner: this.options.runner, dockerBin: this.options.dockerBin })
      const result = await client.removeImage(item.imageRef)
      if (result.ok) {
        receipt.imageRemoved = true
      } else {
        receipt.failed = true
        receipt.message = `镜像删除失败：${result.detail}`
        this.options.log?.warn?.({ kind: item.kind, digest: item.digest, imageRef: item.imageRef }, receipt.message)
      }
    }
    return receipt
  }

  private materializedPathOf(item: ArtifactGcPlanItem): string | undefined {
    if (!item.removeMaterialized) return undefined
    if (item.kind === 'toolbox') return this.options.toolbox.pathFor(item.digest)
    if (item.kind === 'agent') {
      if (item.materializedSegments.length === 1) return this.options.agent.pathFor(item.digest, item.materializedSegments[0] as 'seed' | 'tools')
      return this.options.agent.parentPathFor(item.digest)
    }
    return undefined
  }

  private toolboxRoot(): string {
    // `ToolboxBundle` 只暴露 `pathFor`；根目录从任一 digest 路径反推（GC 只需要枚举）。
    return dirnameOf(this.options.toolbox.pathFor('sha256:' + '0'.repeat(64)))
  }

  private agentRoot(): string {
    return dirnameOf(this.options.agent.parentPathFor('sha256:' + '0'.repeat(64)))
  }
}

function dirnameOf(path: string): string {
  const index = path.lastIndexOf('/')
  return index < 0 ? path : path.slice(0, index)
}

async function pathExists(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => undefined)
  return info !== undefined
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}