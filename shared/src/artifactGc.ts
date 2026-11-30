/**
 * 制品 GC 的**纯判据**（P1-25f-1）。
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §5.3（toolbox / agent 按 digest 物化）/
 *       §十二（`registry / 离线`：保留策略）/ 实施计划 P1-25f-1。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么判据必须在 shared，而不是 host 自己写一份
 * ─────────────────────────────────────────────────────────────────────
 * `releaseArtifactPlan` 已经声明：**"哪些目录还有人用"与"控制面算 pull 目标"必须同一份判据**
 * （见 `artifactCatalog.ts` 的同段注释）。GC 比 pull 更危险：少算一个存活 digest，就会把正在被
 * 容器 bind 的 toolbox / agent 目录删掉，症状是下一轮 `git clone` / 模型生成器突然 404。
 *
 * 因此本文件只做三件事：
 *   ① 存活集 = `release.json` 的基线 + 控制面额外给的动态 runtime 桶 + **本机运行中容器的 label**；
 *   ② 候选集 = 物化目录 + 本机镜像里**属于 toolbox / agent / runtime 三个 repo** 的那些；
 *   ③ 差集 ⇒ 待删项。**任何一处拿不准都保留**（保字优先，GC 只收"明确没人引用"的字节）。
 *
 * ⚠️ 本文件零 IO、零 docker、零 DB。host 只负责按计划删目录 / `docker image rm`，控制面只负责
 *    下发动态桶存活集；两边都不重新发明"什么算活着"。
 */

import { digestDirName, releaseArtifactPlan, type ReleaseManifest } from './artifactCatalog.js'
import {
  isContainerDigest,
  parseSandboxAgentLabelValue,
  SANDBOX_SPEC_LABEL,
} from './sandboxSpec.js'

/** 会被 GC 的制品种类（侧车 / base / host 镜像不在此列：它们的生命周期归部署与 registry 保留策略） */
export const ARTIFACT_GC_KINDS = ['runtime', 'toolbox', 'agent'] as const
export type ArtifactGcKind = (typeof ARTIFACT_GC_KINDS)[number]

/** agent 物化的两个段（GC 按段删目录；镜像只在两段都不再被引用时删） */
export const ARTIFACT_GC_AGENT_SEGMENTS = ['seed', 'tools'] as const
export type ArtifactGcAgentSegment = (typeof ARTIFACT_GC_AGENT_SEGMENTS)[number]

/** 额外存活集（控制面下发：动态构建的 runtime 桶；manifest 之外的"有人在用"） */
export interface ArtifactGcKeep {
  runtimes: string[]
  toolbox: string[]
  agent: string[]
}

export const EMPTY_ARTIFACT_GC_KEEP: Readonly<ArtifactGcKeep> = Object.freeze({ runtimes: [], toolbox: [], agent: [] })

/** 从一条容器 label 表里抽出四维制品引用（缺哪维就不算哪维，**不猜**） */
export function artifactRefsFromLabels(labels: Readonly<Record<string, string>> | undefined): {
  imageDigest?: string
  toolboxDigest?: string
  agentSeedDigest?: string
  agentToolsDigest?: string
} {
  if (labels === undefined) return {}
  const image = labels[SANDBOX_SPEC_LABEL.image]
  const toolbox = labels[SANDBOX_SPEC_LABEL.toolbox]
  const agent = parseSandboxAgentLabelValue(labels[SANDBOX_SPEC_LABEL.agent])
  return {
    ...(isContainerDigest(image) ? { imageDigest: image } : {}),
    ...(isContainerDigest(toolbox) ? { toolboxDigest: toolbox } : {}),
    ...(agent !== undefined && isContainerDigest(agent.seed) ? { agentSeedDigest: agent.seed } : {}),
    ...(agent !== undefined && isContainerDigest(agent.tools) ? { agentToolsDigest: agent.tools } : {}),
  }
}

/** 本机候选（host 枚举后喂进来；**只有三个 repo 下的镜像**才该出现在这里） */
export interface ArtifactGcInventory {
  images: readonly { repo: string; digest: string }[]
  /** `{toolboxRoot}/{hex}` 目录（转成 `sha256:` 形态） */
  toolboxDigests: readonly string[]
  /** `{agentRoot}/{hex}` 全部目录（含两段都已被手工删掉、只剩空父目录的） */
  agentDigests: readonly string[]
  /** `{agentRoot}/{hex}/{seed|tools}` 段目录 */
  agentSegments: readonly { digest: string; segment: ArtifactGcAgentSegment }[]
  /** 本机 manifest 对应的 repo；缺省表示该类不做镜像回收（只收物化目录） */
  repos: { toolbox?: string | undefined; agent?: string | undefined; runtime: readonly string[] }
}

/** 一条待删 / 已删项（host 执行后把 `imageRemoved` / `materializedRemoved` 填成真实结果） */
export interface ArtifactGcPlanItem {
  kind: ArtifactGcKind
  digest: string
  /** runtime 变体（manifest 能对上时给；老镜像只有 digest，不猜变体） */
  variant?: string
  /** agent 段目录（`kind=agent` 时；同 digest 可能同时有 seed / tools 两段） */
  segments: ArtifactGcAgentSegment[]
  /** 镜像引用（`{repo}@{digest}`；本机没有该镜像时为 undefined） */
  imageRef?: string
  /** 物化目录（toolbox 一套 / agent 按段多套；host 负责拼绝对路径） */
  materializedSegments: ArtifactGcAgentSegment[]
  removeImage: boolean
  removeMaterialized: boolean
}

export interface ArtifactGcPlan {
  keep: ArtifactGcKeep
  items: ArtifactGcPlanItem[]
}

/**
 * 存活集 + 候选集 → 待删计划。
 *
 * @param input.manifest  `release.json`（已经过 shape / 契约校验）
 * @param input.extraKeep 控制面下发的动态 runtime 桶等；非法 digest 直接忽略（不因为一条脏数据扩大保留）
 * @param input.containers 本机沙箱容器的 label（`docker ps` / `lifecycle.listContainers` 的投影）
 */
export function planArtifactGc(input: {
  manifest: Pick<ReleaseManifest, 'runtimes' | 'sandbox'>
  extraKeep?: Partial<ArtifactGcKeep> | undefined
  containers?: readonly (Readonly<Record<string, string>> | ReturnType<typeof artifactRefsFromLabels>)[]
  inventory: ArtifactGcInventory
}): ArtifactGcPlan {
  const release = releaseArtifactPlan(input.manifest)
  const extra = input.extraKeep ?? {}

  const keepRuntimes = new Set<string>(release.runtimes.map((item) => item.digest))
  const keepToolbox = new Set<string>(release.toolbox.map((item) => item.digest))
  const keepAgent = new Set<string>(release.agent.flatMap((item) => [item.seed, item.tools]))

  for (const digest of validDigests(extra.runtimes)) keepRuntimes.add(digest)
  for (const digest of validDigests(extra.toolbox)) keepToolbox.add(digest)
  for (const digest of validDigests(extra.agent)) keepAgent.add(digest)

  for (const entry of input.containers ?? []) {
    const refs = isLabelRecord(entry) ? artifactRefsFromLabels(entry) : entry
    if (refs.imageDigest !== undefined) keepRuntimes.add(refs.imageDigest)
    if (refs.toolboxDigest !== undefined) keepToolbox.add(refs.toolboxDigest)
    if (refs.agentSeedDigest !== undefined) keepAgent.add(refs.agentSeedDigest)
    if (refs.agentToolsDigest !== undefined) keepAgent.add(refs.agentToolsDigest)
  }

  // ⚠️ "任一角色还在用 ⇒ 不删这个 digest"：seed / tools 通常是同一个镜像 digest，只在 agent 段里
  //    分两个目录。若只按单类存活集判断，会出现"删了镜像、另一个段的容器拉不起来"的窗口。
  const keptAnywhere = new Set<string>([...keepRuntimes, ...keepToolbox, ...keepAgent])

  const runtimeVariant = new Map<string, string>()
  for (const item of release.runtimes) runtimeVariant.set(item.digest, item.variant)

  const items = new Map<string, ArtifactGcPlanItem>()
  const upsert = (input: {
    kind: ArtifactGcKind
    digest: string
    variant?: string | undefined
    segment?: ArtifactGcAgentSegment | undefined
    imageRef?: string | undefined
    materialized?: boolean
  }): void => {
    const key = `${input.kind}|${input.digest}`
    const existing = items.get(key)
    const item: ArtifactGcPlanItem =
      existing ?? {
        kind: input.kind,
        digest: input.digest,
        ...(input.variant === undefined ? {} : { variant: input.variant }),
        segments: [],
        ...(input.imageRef === undefined ? {} : { imageRef: input.imageRef }),
        materializedSegments: [],
        removeImage: input.imageRef !== undefined,
        removeMaterialized: false,
      }
    if (input.imageRef !== undefined) {
      item.imageRef = input.imageRef
      item.removeImage = true
    }
    if (input.materialized === true) {
      item.removeMaterialized = true
      if (input.segment !== undefined && !item.materializedSegments.includes(input.segment)) {
        item.materializedSegments.push(input.segment)
      }
    }
    if (input.kind === 'agent' && input.segment !== undefined && !item.segments.includes(input.segment)) {
      item.segments.push(input.segment)
    }
    items.set(key, item)
  }

  const runtimeRepos = new Set(input.inventory.repos.runtime.filter((repo) => repo.trim() !== ''))

  for (const image of input.inventory.images) {
    if (!runtimeRepos.has(image.repo)) continue
    if (keepRuntimes.has(image.digest) || keptAnywhere.has(image.digest)) continue
    upsert({
      kind: 'runtime',
      digest: image.digest,
      ...(runtimeVariant.get(image.digest) === undefined ? {} : { variant: runtimeVariant.get(image.digest) }),
      imageRef: `${image.repo}@${image.digest}`,
    })
  }

  const toolboxRepo = input.inventory.repos.toolbox
  for (const image of input.inventory.images) {
    if (toolboxRepo === undefined || image.repo !== toolboxRepo) continue
    if (keepToolbox.has(image.digest) || keptAnywhere.has(image.digest)) continue
    upsert({ kind: 'toolbox', digest: image.digest, imageRef: `${image.repo}@${image.digest}` })
  }
  for (const digest of validDigests(input.inventory.toolboxDigests)) {
    if (keepToolbox.has(digest) || keptAnywhere.has(digest)) continue
    upsert({ kind: 'toolbox', digest, materialized: true })
  }

  const agentRepo = input.inventory.repos.agent
  for (const image of input.inventory.images) {
    if (agentRepo === undefined || image.repo !== agentRepo) continue
    if (keepAgent.has(image.digest) || keptAnywhere.has(image.digest)) continue
    upsert({ kind: 'agent', digest: image.digest, imageRef: `${image.repo}@${image.digest}` })
  }
  for (const digest of validDigests(input.inventory.agentDigests)) {
    if (keepAgent.has(digest) || keptAnywhere.has(digest)) continue
    // 空父目录 / 只剩一截的物化目录也要收：不列出来就永远不会被删
    upsert({ kind: 'agent', digest, materialized: true })
  }
  for (const entry of input.inventory.agentSegments) {
    if (!isContainerDigest(entry.digest)) continue
    if (keepAgent.has(entry.digest) || keptAnywhere.has(entry.digest)) continue
    upsert({ kind: 'agent', digest: entry.digest, segment: entry.segment, materialized: true })
  }

  return {
    keep: {
      runtimes: [...keepRuntimes].sort(),
      toolbox: [...keepToolbox].sort(),
      agent: [...keepAgent].sort(),
    },
    items: [...items.values()]
      .map((item) => ({
        ...item,
        segments: [...item.segments].sort(compareSegment),
        materializedSegments: [...item.materializedSegments].sort(compareSegment),
      }))
      .sort((left, right) => (left.kind === right.kind ? (left.digest < right.digest ? -1 : left.digest > right.digest ? 1 : 0) : left.kind < right.kind ? -1 : 1)),
  }
}

/** 目录名 → `sha256:` digest（给 host 枚举物化根用；形状不对 ⇒ `undefined`，不猜） */
export function digestOfMaterializedDir(name: string): string | undefined {
  if (!/^[0-9a-f]{64}$/u.test(name)) return undefined
  return `sha256:${name}`
}

/** digest → `{toolboxRoot}/{hex}` 的 hex（GC 日志 / 计划回执里给人看） */
export function materializedDirNameOf(digest: string): string {
  return digestDirName(digest)
}

function validDigests(values: readonly string[] | undefined): string[] {
  return (values ?? []).filter((value) => isContainerDigest(value))
}

function isLabelRecord(
  value: Readonly<Record<string, string>> | ReturnType<typeof artifactRefsFromLabels>,
): value is Readonly<Record<string, string>> {
  return SANDBOX_SPEC_LABEL.image in value || SANDBOX_SPEC_LABEL.toolbox in value || SANDBOX_SPEC_LABEL.agent in value
}

function compareSegment(left: ArtifactGcAgentSegment, right: ArtifactGcAgentSegment): number {
  return left === right ? 0 : left < right ? -1 : 1
}