#!/usr/bin/env node
/**
 * artifact-gc-regression.ts —— P1-25f-1「制品 GC」自证（**无 Docker / 无 DB / 无 Redis**）
 *
 * 跑法：`pnpm --filter @doubulea/sandbox-host artifact-gc:regression`
 *      （⚠️ 改过 `shared/src` 要先 `pnpm build:shared`）
 *
 * 依据：实施计划 P1-25f-1（host 侧 runtime / toolbox / agent 按 digest 引用计数回收；`superseded` /
 *      失效桶清理）与设计稿 §5.3 / §十二。验收要求"少算一个存活 digest 就会删掉正在用的目录"，
 *      因此本脚本把**存活集的三个来源**逐一咬住：
 *        · manifest 基线（runtime / toolbox / agent）
 *        · 控制面额外给的动态 runtime 桶
 *        · 本机运行中容器的 label（image / toolbox / agent seed+tools）
 *
 * 分组：
 *   A 纯判据       label 解析 / 目录名 / 三类存活集 / 跨类同 digest 保留 / 非三 repo 镜像不动
 *   B 执行面       dryRun 不删；真删目录 + 镜像；agent 两段与父目录；幂等（镜像已不在仍算成功）
 *   C 安全闸       docker 不可用 / 容器清单读不到 ⇒ 整轮失败且不执行任何删除
 *   D 契约与 HTTP  签名调用 / 未配置 GC ⇒ 501 / 回执形状
 */

import { createHash, createHmac } from 'node:crypto'
import { createServer as createTcpServer } from 'node:net'
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  HOST_API_CONTRACT_VERSION,
  HOST_API_ROUTES,
  canonicalHostRequest,
  digestDirName,
  digestOfMaterializedDir,
  hostEnvelopeHeaders,
  parseSandboxAgentLabelValue,
  SANDBOX_SPEC_LABEL,
} from '@doubulea/shared'

import { ArtifactGc, ArtifactGcError } from '../src/artifacts/gc.js'
import { ArtifactManager } from '../src/artifacts/manager.js'
import { memoryPuller } from '../src/artifacts/puller.js'
import { AgentBundle } from '../src/bundles/agentBundle.js'
import { makeTreeWritableForRemoval, ToolboxBundle } from '../src/bundles/toolboxBundle.js'
import { parseHostConfig } from '../src/config.js'
import { DockerClient } from '../src/docker/client.js'
import type { CommandRunner, CommandResult } from '../src/exec.js'
import { createHostServer } from '../src/server.js'

let passed = 0
let failed = 0

function check(name: string, ok: boolean, detail?: unknown): void {
  if (ok) {
    passed += 1
    return
  }
  failed += 1
  process.stdout.write(`  ✗ ${name}${detail === undefined ? '' : ` —— ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}\n`)
}

function section(title: string): void {
  process.stdout.write(`\n── ${title} ──\n`)
}

function digestOf(seed: string): string {
  return `sha256:${createHash('sha256').update(seed).digest('hex')}`
}

const TOOLBOX_REPO = 'registry.local.example/doubulea/sandbox-toolbox'
const AGENT_REPO = 'registry.local.example/doubulea/sandbox-agent'
const RUNTIME_REPO = 'registry.local.example/doubulea/sandbox-runtime'

const D = {
  base: digestOf('base'),
  toolboxKeep: digestOf('toolbox-keep'),
  toolboxStale: digestOf('toolbox-stale'),
  toolboxContainer: digestOf('toolbox-container'),
  agentSeedKeep: digestOf('agent-seed-keep'),
  agentToolsKeep: digestOf('agent-tools-keep'),
  agentStale: digestOf('agent-stale'),
  agentShared: digestOf('agent-shared'),
  runtimeKeep: digestOf('runtime-keep'),
  runtimeStale: digestOf('runtime-stale'),
  runtimeDynamic: digestOf('runtime-dynamic'),
  runtimeContainer: digestOf('runtime-container'),
  unrelated: digestOf('unrelated'),
}

const manifest = {
  release: '2026.11.27-gc',
  platforms: ['linux/arm64'],
  platform: { backend: D.base, gateway: D.base, frontend: D.base, sandboxHost: D.base, sandboxBuilder: D.base },
  sandbox: {
    host: D.base,
    builder: D.base,
    base: { digest: D.base },
    toolbox: { digest: D.toolboxKeep, repo: TOOLBOX_REPO },
    agent: { version: 1, seed: D.agentSeedKeep, tools: D.agentToolsKeep },
  },
  runtimes: { none: D.runtimeKeep },
  infra: { egress: D.base, relay: D.base, dockerCli: D.base },
  contracts: { agent: [1], sandboxSpec: 1, hostApi: HOST_API_CONTRACT_VERSION, buildApi: 1 },
  build: {
    repos: {
      toolbox: TOOLBOX_REPO,
      agent: AGENT_REPO,
      runtime: RUNTIME_REPO,
      'runtime:none': RUNTIME_REPO,
    },
  },
}

const registries = { allowed: ['registry.local.example'], repoPrefix: 'doubulea/' }

function imageList(images: { repo: string; digest: string }[]): string {
  return images.map((image) => JSON.stringify({ Repository: image.repo, Digest: image.digest })).join('\n')
}

function makeRunner(options: {
  images?: { repo: string; digest: string }[]
  removeFailures?: Set<string>
  unavailable?: boolean
  /** `repo@digest` → 本机 tag（模拟 `docker image inspect --format '{{json .RepoTags}}'`） */
  imageTags?: Record<string, string[]>
} = {}): CommandRunner & { removed: string[]; lsArgs: string[]; rmArgs: string[][] } {
  const removed: string[] = []
  const current = [...(options.images ?? [])]
  const lsArgs: string[] = []
  const rmArgs: string[][] = []
  const runner = (async (_bin: string, args: readonly string[]): Promise<CommandResult> => {
    if (options.unavailable === true) return { code: null, stdout: '', stderr: '', spawnError: 'docker ENOENT' }
    if (args[0] === 'image' && args[1] === 'ls') {
      lsArgs.push(...args)
      return { code: 0, stdout: imageList(current), stderr: '', spawnError: undefined }
    }
    if (args[0] === 'image' && args[1] === 'inspect') {
      const tags = options.imageTags?.[args[2] ?? ''] ?? []
      return { code: 0, stdout: JSON.stringify(tags), stderr: '', spawnError: undefined }
    }
    if (args[0] === 'image' && args[1] === 'rm') {
      rmArgs.push([...args])
      const ref = args[2] ?? ''
      if (options.removeFailures?.has(ref) === true) {
        return { code: 1, stdout: '', stderr: 'Error: image is being used by a running container', spawnError: undefined }
      }
      removed.push(ref)
      const at = current.findIndex((image) => `${image.repo}@${image.digest}` === ref)
      if (at >= 0) current.splice(at, 1)
      return { code: 0, stdout: '', stderr: '', spawnError: undefined }
    }
    return { code: 0, stdout: '', stderr: '', spawnError: undefined }
  }) as CommandRunner & { removed: string[]; lsArgs: string[]; rmArgs: string[][] }
  runner.removed = removed
  runner.lsArgs = lsArgs
  runner.rmArgs = rmArgs
  return runner
}

async function pathExists(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => undefined)
  return info !== undefined
}

async function makeGc(input: {
  root: string
  runner: CommandRunner
  containers?: () => Promise<readonly Readonly<Record<string, string>>[]>
  manifestOverride?: typeof manifest
}): Promise<{ gc: ArtifactGc; toolbox: ToolboxBundle; agent: AgentBundle }> {
  const puller = memoryPuller({ registries })
  const toolbox = new ToolboxBundle({ toolboxRoot: join(input.root, 'toolbox'), runner: input.runner })
  const agent = new AgentBundle({ agentRoot: join(input.root, 'agent'), runner: input.runner })
  const manager = new ArtifactManager({
    manifest: input.manifestOverride ?? manifest,
    puller,
    toolbox,
    agent,
    repoOf: () => undefined,
  })
  const gc = new ArtifactGc({
    manifest: input.manifestOverride ?? manifest,
    manager,
    toolbox,
    agent,
    runner: input.runner,
    containers: input.containers ?? (async () => []),
  })
  return { gc, toolbox, agent }
}

async function seedMaterialized(root: string): Promise<void> {
  for (const digest of [D.toolboxKeep, D.toolboxStale, D.toolboxContainer]) {
    const dir = join(root, 'toolbox', digestDirName(digest))
    await mkdir(join(dir, 'bin'), { recursive: true })
    await writeFile(join(dir, 'toolbox.json'), '{}')
    // 真产物是只读物化（目录 0555）⇒ stale 那一条必须模拟它，否则 GC 的删除路径没被覆盖。
    if (digest === D.toolboxStale) {
      await chmod(join(dir, 'bin'), 0o555)
      await chmod(dir, 0o555)
    }
  }
  for (const [digest, segments] of [
    [D.agentSeedKeep, ['seed']],
    [D.agentToolsKeep, ['tools']],
    [D.agentStale, ['seed', 'tools']],
    [D.agentShared, ['seed', 'tools']],
  ] as const) {
    for (const segment of segments) {
      await mkdir(join(root, 'agent', digestDirName(digest), segment), { recursive: true })
      await writeFile(join(root, 'agent', digestDirName(digest), segment, 'file.txt'), 'x')
    }
  }
}

const images = [
  { repo: RUNTIME_REPO, digest: D.runtimeKeep },
  { repo: RUNTIME_REPO, digest: D.runtimeStale },
  { repo: RUNTIME_REPO, digest: D.runtimeDynamic },
  { repo: RUNTIME_REPO, digest: D.runtimeContainer },
  { repo: TOOLBOX_REPO, digest: D.toolboxKeep },
  { repo: TOOLBOX_REPO, digest: D.toolboxStale },
  { repo: TOOLBOX_REPO, digest: D.toolboxContainer },
  { repo: AGENT_REPO, digest: D.agentSeedKeep },
  { repo: AGENT_REPO, digest: D.agentToolsKeep },
  { repo: AGENT_REPO, digest: D.agentStale },
  { repo: AGENT_REPO, digest: D.agentShared },
  { repo: 'registry.local.example/other/nginx', digest: D.unrelated },
]

/** 一条容器 label：同时钉住 runtime / toolbox / agent（seed+tools 同 digest） */
function containerLabels(): Record<string, string> {
  return {
    [SANDBOX_SPEC_LABEL.role]: 'sandbox',
    [SANDBOX_SPEC_LABEL.image]: D.runtimeContainer,
    [SANDBOX_SPEC_LABEL.toolbox]: D.toolboxContainer,
    [SANDBOX_SPEC_LABEL.agent]: `${D.agentShared}:${D.agentShared}`,
  }
}

async function main(): Promise<void> {
  // ═════════════════════════════ A 纯判据 ═════════════════════════════
  section('A 纯判据（label / 目录名 / 三类存活集）')
  {
    const parsed = parseSandboxAgentLabelValue(`${D.agentShared}:${D.agentShared}`)
    check('A1 agent label 反解两段（不是按冒号 split）', parsed?.seed === D.agentShared && parsed.tools === D.agentShared, parsed)
    check('A2 非法物化目录名不被当作制品', digestOfMaterializedDir('not-hex') === undefined && digestOfMaterializedDir('a'.repeat(64)) === `sha256:${'a'.repeat(64)}`)
  }

  const root = await mkdtemp(join(tmpdir(), 'doubulea-artifact-gc-'))
  try {
    await seedMaterialized(root)

    // ═════════════════════════════ B 执行面 ═════════════════════════════
    section('B 执行面（dryRun / 真删 / 两段目录 / 跨类保留）')
    {
      const runner = makeRunner({ images })
      const { gc, toolbox, agent } = await makeGc({ root, runner, containers: async () => [containerLabels()] })

      const dry = await gc.collect({ dryRun: true, keep: { runtimes: [D.runtimeDynamic] } })
      check('B1 dryRun 计划 3 项（runtime/toolbox/agent 各一条 stale）', dry.planned === 3, dry.items.map((item) => `${item.kind}:${item.digest.slice(0, 12)}`))
      check('B2 dryRun 不删镜像', runner.removed.length === 0, runner.removed)
      check('B3 dryRun 不删目录', (await pathExists(toolbox.pathFor(D.toolboxStale))) && (await pathExists(agent.pathFor(D.agentStale, 'seed'))))
      check('B4 动态桶 digest 已进存活集', dry.keep.runtimes.includes(D.runtimeDynamic), dry.keep.runtimes)
      check('B5 容器 label 的 runtime/toolbox/agent 都进存活集', dry.keep.runtimes.includes(D.runtimeContainer) && dry.keep.toolbox.includes(D.toolboxContainer) && dry.keep.agent.includes(D.agentShared), dry.keep)

      const real = await gc.collect({ keep: { runtimes: [D.runtimeDynamic] } })
      check('B6 真删后 removed=3', real.removed === 3 && real.failed === 0, { removed: real.removed, failed: real.failed, items: real.items })
      check('B7 runtime stale 镜像被删', runner.removed.includes(`${RUNTIME_REPO}@${D.runtimeStale}`), runner.removed)
      check('B8 toolbox stale 镜像 + 目录都被删', runner.removed.includes(`${TOOLBOX_REPO}@${D.toolboxStale}`) && !(await pathExists(toolbox.pathFor(D.toolboxStale))))
      check('B9 agent stale 两段 + 父目录都被删', !(await pathExists(agent.pathFor(D.agentStale, 'seed'))) && !(await pathExists(agent.pathFor(D.agentStale, 'tools'))) && !(await pathExists(agent.parentPathFor(D.agentStale))))
      check('B10 agent 共享 digest 两段保留（容器 label）', (await pathExists(agent.pathFor(D.agentShared, 'seed'))) && (await pathExists(agent.pathFor(D.agentShared, 'tools'))))
      check('B11 manifest 基线与容器引用的镜像不删', !runner.removed.includes(`${RUNTIME_REPO}@${D.runtimeKeep}`) && !runner.removed.includes(`${RUNTIME_REPO}@${D.runtimeDynamic}`) && !runner.removed.includes(`${RUNTIME_REPO}@${D.runtimeContainer}`) && !runner.removed.includes(`${TOOLBOX_REPO}@${D.toolboxKeep}`) && !runner.removed.includes(`${TOOLBOX_REPO}@${D.toolboxContainer}`), runner.removed)
      check('B12 非三 repo 的镜像绝不删除', !runner.removed.includes(`registry.local.example/other/nginx@${D.unrelated}`), runner.removed)

      const second = await gc.collect({ keep: { runtimes: [D.runtimeDynamic] } })
      check('B13 幂等：第二轮计划 0 项', second.planned === 0, second.items.map((item) => item.digest))

      check('B14 镜像清单带 --all（digest-pull 的无 tag 镜像只在 -a 下可见）', runner.lsArgs.includes('--all'), runner.lsArgs)

      const taggedRef = `${RUNTIME_REPO}@${D.runtimeStale}`
      const taggedRunner = makeRunner({ images, imageTags: { [taggedRef]: [`${RUNTIME_REPO}:old`] } })
      const client = new DockerClient({ runner: taggedRunner, dockerBin: 'docker' })
      const removedTagged = await client.removeImage(taggedRef)
      check(
        'B15 同 digest 的本机 tag 一并删（否则 rm digest 成功但字节不回收）',
        removedTagged.ok && taggedRunner.rmArgs[0]?.includes(`${RUNTIME_REPO}:old`) === true,
        taggedRunner.rmArgs,
      )
    }

    // ═════════════════════════════ C 安全闸 ═════════════════════════════
    section('C 安全闸（读不到清单 ⇒ 整轮不删）')
    {
      const runner = makeRunner({ images, unavailable: true })
      const { gc } = await makeGc({ root, runner, containers: async () => [] })
      let error: unknown
      try {
        await gc.collect({})
      } catch (caught) {
        error = caught
      }
      check('C1 docker 不可用 ⇒ ArtifactGcError(502 docker-unavailable)', error instanceof ArtifactGcError && error.status === 502 && error.reason === 'docker-unavailable', error instanceof Error ? error.message : error)
      check('C2 docker 不可用 ⇒ 没有执行任何删除', runner.removed.length === 0, runner.removed)

      const runner2 = makeRunner({ images })
      const { gc: gc2 } = await makeGc({
        root,
        runner: runner2,
        containers: async () => {
          throw new Error('boom')
        },
      })
      let error2: unknown
      try {
        await gc2.collect({})
      } catch (caught) {
        error2 = caught
      }
      check('C3 容器清单失败 ⇒ 整轮失败（不按 manifest 猜着删）', error2 instanceof ArtifactGcError && error2.reason === 'container-list-failed' && runner2.removed.length === 0, error2 instanceof Error ? error2.message : error2)
    }

    // ═════════════════════════════ D 契约与 HTTP ═════════════════════════════
    section('D 契约与 HTTP（签名 / 501 / 回执形状）')
    {
      const port = await freePort()
      const configResult = parseHostConfig(
        {
          SANDBOX_HOST_PORT: String(port),
          SANDBOX_HOST_BIND: '127.0.0.1',
          SANDBOX_HOST_ADVERTISE_HOST: '127.0.0.1',
          SANDBOX_HOST_SIGNING_KEY: 'host-secret',
          SANDBOX_HOST_STATE_ROOT: join(root, 'state'),
        },
        { hostname: 'gc-node', pid: 1, platform: 'linux', arch: 'amd64' },
      )
      if (!configResult.ok) {
        check('D0 配置可解析', false, configResult.issues)
      } else {
        const runner = makeRunner({ images: [] })
        const { gc } = await makeGc({ root: join(root, 'state'), runner, containers: async () => [] })
        const server = createHostServer({ config: configResult.config, gc })
        await server.listen()
        const base = `http://127.0.0.1:${String(port)}`
        try {
          const body = JSON.stringify({ contractVersion: HOST_API_CONTRACT_VERSION, dryRun: true, keep: { runtimes: [] } })
          const timestamp = Date.now()
          const signature = createHmac('sha256', 'host-secret')
            .update(canonicalHostRequest({ method: 'POST', path: HOST_API_ROUTES.artifactGc, timestamp: String(timestamp), nonce: 'gc-nonce', requestId: 'gc-req', body }))
            .digest('hex')
          const response = await fetch(`${base}${HOST_API_ROUTES.artifactGc}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...hostEnvelopeHeaders({ hostId: configResult.config.hostId, timestamp, nonce: 'gc-nonce', requestId: 'gc-req', signature }),
            },
            body,
          })
          const decoded = (await response.json()) as { ok: boolean; data: { dryRun: boolean; planned: number } }
          check('D1 正确签名可调 GC（dryRun 回执）', response.status === 200 && decoded.ok && decoded.data.dryRun === true && decoded.data.planned === 0, decoded)
        } finally {
          await server.close()
        }

        const noGc = createHostServer({ config: configResult.config })
        await noGc.listen()
        try {
          const body = JSON.stringify({ contractVersion: HOST_API_CONTRACT_VERSION })
          const timestamp = Date.now()
          const signature = createHmac('sha256', 'host-secret')
            .update(canonicalHostRequest({ method: 'POST', path: HOST_API_ROUTES.artifactGc, timestamp: String(timestamp), nonce: 'gc-nonce-2', requestId: 'gc-req-2', body }))
            .digest('hex')
          const response = await fetch(`http://127.0.0.1:${String(port)}${HOST_API_ROUTES.artifactGc}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...hostEnvelopeHeaders({ hostId: configResult.config.hostId, timestamp, nonce: 'gc-nonce-2', requestId: 'gc-req-2', signature }),
            },
            body,
          })
          check('D2 未配置 GC 执行面 ⇒ 501（不是 500）', response.status === 501, response.status)
        } finally {
          await noGc.close()
        }
      }
    }
  } finally {
    await makeTreeWritableForRemoval(root)
    await rm(root, { recursive: true, force: true })
  }

  process.stdout.write(`\nartifact-gc:regression —— ${passed} 通过 / ${failed} 失败\n`)
  if (failed > 0) process.exitCode = 1
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createTcpServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

await main()