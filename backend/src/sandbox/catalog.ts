/**
 * 控制面的**制品目录**（P1-25b-6）—— `release.json` 的运行时 / toolbox / agent 身份来源。
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §五（制品与版本）/ §5.2（`release.json`、digest-only、
 *       分桶 / base 升级失效 / release 桶优先）；实施计划 P1-25b-6。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么控制面要自己读 manifest
 * ─────────────────────────────────────────────────────────────────────
 * host 注册值只回答"我装了什么"（`runtimes` / `toolbox` / `agent`），它**不携带** base digest 与
 * runtime 的 baseDigest 分桶信息 —— 而 `SandboxSpec` 必须带 `base`（label 与建容器规格的一部分）。
 * 于是控制面读同一份 `release.json`：两边按**同一个 digest** 说话，才是设计稿 §5.2 的 "digest-only"。
 *
 * ★ **不验签**：发布清单的签名由 host / builder / 部署机在**启动前**验（§十二）；控制面读它只用于
 *   "要哪个 digest"，不据此执行任何 host 指令。验签失败的 host 根本不会注册，控制面自然调度不到它。
 *   这里仍做**形状 + 契约范围**校验，避免"manifest 少一个 variant ⇒ 所有会话都判未就绪"这种静默。
 *
 * ⚠️ 本文件只在 host 模式使用；`legacy` 模式不读它（旧路径零行为变化）。
 */

import { readFile } from 'node:fs/promises'

import {
  isContainerDigest,
  parseReleaseManifest,
  SANDBOX_CONTRACTS,
  SANDBOX_VARIANT_EMPTY,
  type ReleaseManifest,
  type SandboxAgentRef,
  type SandboxImageRef,
} from '@doubulea/shared'

import { config } from '../config.js'
import { getLogger } from '../infra/logger.js'

/** 一次目录解析的结论（`reason` 直接进用户可见文案的 detail） */
export interface SandboxCatalog {
  manifest: ReleaseManifest
  source: string
  base: SandboxImageRef
  toolbox: SandboxImageRef
  agent: SandboxAgentRef
  /** 变体 id → runtime digest（manifest 的基线；动态构建的 runtime 在 DB 桶里） */
  runtimes: Readonly<Record<string, string>>
}

export type CatalogLoadResult =
  | { ok: true; catalog: SandboxCatalog; warnings: string[] }
  | { ok: false; reason: 'missing-path' | 'unreadable' | 'invalid-json' | 'invalid-shape' | 'contract' | 'bad-digest'; detail: string }

/** 默认候选路径（部署包把 `release.json` 放进 stateRoot 时不必配 env） */
export const DEFAULT_RELEASE_FILE_CANDIDATES = ['release-dist/release.json', '/var/lib/doubulea/release.json'] as const

/** 显式配置优先；否则按默认候选找**第一个存在**的（找不到 ⇒ `undefined`，由调用方报 `missing-path`） */
export async function resolveReleaseFilePath(configured: string | undefined = config.sandbox.releaseFile): Promise<string | undefined> {
  if (configured !== undefined && configured.trim() !== '') return configured.trim()
  for (const candidate of DEFAULT_RELEASE_FILE_CANDIDATES) {
    try {
      await readFile(candidate, 'utf8')
      return candidate
    } catch {
      continue
    }
  }
  return undefined
}

/** 空变体（`conversations.runtime = ''`）在目录里的 id（`shared#SANDBOX_VARIANT_EMPTY`） */
export function catalogVariantOf(conversationRuntime: string): string {
  return conversationRuntime.trim() === '' ? SANDBOX_VARIANT_EMPTY : conversationRuntime.trim()
}

/**
 * 把 manifest 文本变成 {@link SandboxCatalog}（**纯函数**；回归直接喂文本）。
 *
 * 判据顺序：形状 → 契约（hostApi / sandboxSpec 不小于本控制面）→ digest 形状 → 导出投影。
 */
export function parseSandboxCatalog(input: { text: string; source: string }): CatalogLoadResult {
  let decoded: unknown
  try {
    decoded = JSON.parse(input.text)
  } catch {
    return { ok: false, reason: 'invalid-json', detail: `${input.source} 不是 JSON` }
  }
  const parsed = parseReleaseManifest(decoded)
  if (!parsed.ok) return { ok: false, reason: 'invalid-shape', detail: parsed.error }
  const manifest = parsed.manifest
  if (manifest.contracts.hostApi < SANDBOX_CONTRACTS.hostApi || manifest.contracts.sandboxSpec < SANDBOX_CONTRACTS.sandboxSpec) {
    return {
      ok: false,
      reason: 'contract',
      detail: `manifest 契约过旧（hostApi=${String(manifest.contracts.hostApi)} / sandboxSpec=${String(manifest.contracts.sandboxSpec)}；本控制面要求 ${String(SANDBOX_CONTRACTS.hostApi)} / ${String(SANDBOX_CONTRACTS.sandboxSpec)}）`,
    }
  }
  const digests: Array<{ path: string; digest: string }> = [
    { path: 'sandbox.base', digest: manifest.sandbox.base.digest },
    { path: 'sandbox.toolbox', digest: manifest.sandbox.toolbox.digest },
    { path: 'sandbox.agent.seed', digest: manifest.sandbox.agent.seed },
    { path: 'sandbox.agent.tools', digest: manifest.sandbox.agent.tools },
    ...Object.entries(manifest.runtimes).map(([variant, digest]) => ({ path: `runtimes.${variant}`, digest })),
  ]
  const bad = digests.filter((item) => !isContainerDigest(item.digest))
  if (bad.length > 0) {
    return { ok: false, reason: 'bad-digest', detail: bad.map((item) => `${item.path}=${item.digest}`).join(', ') }
  }
  const warnings: string[] = []
  if (manifest.contracts.hostApi > SANDBOX_CONTRACTS.hostApi) {
    warnings.push(`manifest hostApi=${String(manifest.contracts.hostApi)} 比本控制面新；只按 ${String(SANDBOX_CONTRACTS.hostApi)} 解释`)
  }
  if (!(SANDBOX_VARIANT_EMPTY in manifest.runtimes)) {
    warnings.push(`manifest 没有 ${SANDBOX_VARIANT_EMPTY} 变体：空运行时会话无法调度（不是静默回退）`)
  }
  return {
    ok: true,
    warnings,
    catalog: {
      manifest,
      source: input.source,
      base: { digest: manifest.sandbox.base.digest, ...(manifest.sandbox.base.name === undefined ? {} : { name: manifest.sandbox.base.name }) },
      toolbox: {
        digest: manifest.sandbox.toolbox.digest,
        ...(manifest.sandbox.toolbox.name === undefined ? {} : { name: manifest.sandbox.toolbox.name }),
      },
      agent: manifest.sandbox.agent,
      runtimes: { ...manifest.runtimes },
    },
  }
}

/** 读文件并解析（host 模式入口；失败回 `reason` 供 appMsg 展示） */
export async function loadSandboxCatalog(configuredPath: string | undefined = config.sandbox.releaseFile): Promise<CatalogLoadResult> {
  const path = await resolveReleaseFilePath(configuredPath)
  if (path === undefined) {
    return { ok: false, reason: 'missing-path', detail: 'release.json 未配置且默认候选都不存在' }
  }
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    return { ok: false, reason: 'unreadable', detail: `${path}: ${error instanceof Error ? error.message : String(error)}` }
  }
  const parsed = parseSandboxCatalog({ text, source: path })
  if (parsed.ok && parsed.warnings.length > 0) {
    getLogger().warn({ source: path, warnings: parsed.warnings }, 'release.json 有告警（不影响已解析的 digest）')
  }
  return parsed
}

/** 某变体的基线 digest（manifest 没有 ⇒ `undefined`；**不回退到 none**） */
export function catalogRuntimeDigest(catalog: SandboxCatalog, variant: string): string | undefined {
  return catalog.runtimes[variant]
}
