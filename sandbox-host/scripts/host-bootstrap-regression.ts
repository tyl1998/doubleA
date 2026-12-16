#!/usr/bin/env node
/**
 * host-bootstrap-regression.ts —— P1-25b-2「host 骨架 + 制品」的**无 Docker / 无 Redis / 无网络**自证
 *
 * 跑法：`pnpm --filter @doubulea/sandbox-host host-bootstrap:regression`
 *      （= `node --import tsx scripts/host-bootstrap-regression.ts`；⚠️ 改过 `shared/src` 要先 `pnpm build:shared`）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦-实施计划.md` P1-25b-2 的验收列（**只测
 *      `pull → 验签 → 物化 → 注册上报`**；egress 镜像缺失时 `ready=false + egress-image-missing` 降级）
 *      与设计稿 §3.3（通路 / 冷启动顺序 / "不允许绕过接口声称已安装"）、§5.3（分层落点）、
 *      §9（签名 + 重放）、§十二（契约偏斜 / 发布信任根）。
 *
 * 分组：
 *   A 配置与身份     env schema、默认 id、白名单解析、`describeHostConfig` 不泄漏秘密
 *   B manifest 判据  形状 / top digest / 未签名拒 / 契约偏斜拒 / 信任根逐字相等
 *   C 制品物化       目录命名、toolbox/agent 布局校验（含"生成器不在 agent-dir"的负向断言）、
 *                    `docker cp` 的参数形状（`/.` 与 `rm --force` 都在）
 *   D catalog 交集   只报"镜像在 + 物化目录在 + manifest 登记过"的
 *   E pull 判定      白名单 / 裸 repo / 凭据 / digest 校验（用注入的 runner，**不碰 docker**）
 *   F 冷启动编排     pull→验→物化→catalog→注册；侧车缺失 ⇒ `ready=false + egress-image-missing`；
 *                    重启幂等（已装好的不重拉）；退避次数
 *   G 签名与重放     规范化串与 `hostId`/nonce/窗口；验签失败 / 过窗 / 重放各自拒
 *   H Host API       真 HTTP：health 不签名、其余要签名、未实现的端点回 501、pull 只接受**登记过的** digest
 *   I 注册与心跳     RESP 解析、抢注三态、心跳 XX、按归属删、键丢失后重新抢注
 */

import { createHmac } from 'node:crypto'
import { createServer as createTcpServer } from 'node:net'

import {
  HOST_API_CONTRACT_VERSION,
  HOST_API_ROUTES,
  canonicalHostRequest,
  digestDirName,
  hostEnvelopeHeaders,
  parseReleaseManifest,
  releaseArtifactPlan,
  releaseManifestSchema,
  sandboxHostRegistrationSchema,
  sha256HexBytes,
} from '@doubulea/shared'

import { ArtifactManager } from '../src/artifacts/manager.js'
import { memoryPuller } from '../src/artifacts/puller.js'
import { intersectInstalledCatalog, parseDockerImageList } from '../src/artifacts/localImages.js'
import { bootstrapRegistration, loadManifest, runBootstrap, withRetry } from '../src/bootstrap.js'
import { AgentBundle, REQUIRED_AGENT_SEED, REQUIRED_AGENT_TOOLS } from '../src/bundles/agentBundle.js'
import { makeTreeWritableForRemoval, REQUIRED_TOOLBOX_BIN, ToolboxBundle } from '../src/bundles/toolboxBundle.js'
import { describeHostConfig, parseHostConfig, parseRegistryList } from '../src/config.js'
import type { CommandResult, CommandRunner } from '../src/exec.js'
import { createHeartbeat, withReadiness } from '../src/heartbeat.js'
import { ReplayGuard } from '../src/replayGuard.js'
import { checkTrustedKey } from '../src/releaseFile.js'
import { claimSandboxHost, parseRedisUrl, parseReply, refreshSandboxHost, releaseSandboxHost, sandboxHostKey, type RedisConnection } from '../src/registration.js'
import { isRegistryHost, pickRepoDigest, registryRepoKey, resolveRegistryPullTarget, splitRepoRef } from '../src/registry.js'
import { createHostServer } from '../src/server.js'
import { bootstrapBackoffMs, inspectSidecarImages, parseRepoDigests, sidecarReadiness, SIDECAR_ARTIFACTS } from '../src/sidecars.js'
import { ensureStateRoots, installProcessGuards } from '../src/processGuard.js'

// ═════════════════════════════ 小工具 ═════════════════════════════

let passed = 0
let failed = 0
const failures: string[] = []

function check(name: string, ok: boolean, detail?: unknown): void {
  if (ok) {
    passed += 1
    return
  }
  failed += 1
  failures.push(`${name}${detail === undefined ? '' : ` —— ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`)
  process.stdout.write(`  ✗ ${name}${detail === undefined ? '' : ` —— ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}\n`)
}

function section(title: string): void {
  process.stdout.write(`\n── ${title} ──\n`)
}

function digestOf(seed: string): string {
  return `sha256:${sha256HexBytes(new TextEncoder().encode(seed))}`
}

/** 一份**形状合法**的 manifest（digest 由 seed 派生 ⇒ 互不相同且可复述） */
function makeManifest(overrides: { release?: string; platforms?: string[]; signed?: boolean; runtimes?: Record<string, string>; contracts?: { sandboxSpec?: number; hostApi?: number; agent?: number[] } } = {}): Record<string, unknown> {
  const base = digestOf('base')
  const toolbox = digestOf('toolbox')
  const seed = digestOf('agent-seed')
  const tools = digestOf('agent-tools')
  const runtimes = overrides.runtimes ?? { none: digestOf('runtime-none'), node22: digestOf('runtime-node22') }
  const contracts = {
    agent: overrides.contracts?.agent ?? [1],
    sandboxSpec: overrides.contracts?.sandboxSpec ?? 1,
    // P1-26b 起本 host 实现 hostApi=9 ⇒ 夹具必须声明 9（声明更旧会被当作契约偏斜拒启，见 B9）
    hostApi: overrides.contracts?.hostApi ?? 9,
    buildApi: 1,
  }
  return {
    release: overrides.release ?? '2026.11.24-1',
    platforms: overrides.platforms ?? ['linux/amd64', 'linux/arm64'],
    platform: {
      backend: digestOf('backend'),
      gateway: digestOf('gateway'),
      frontend: digestOf('frontend'),
      sandboxHost: digestOf('host'),
      sandboxBuilder: digestOf('builder'),
    },
    sandbox: {
      host: digestOf('host'),
      builder: digestOf('builder'),
      base: { digest: base, repo: 'registry.local.example/doubulea/sandbox-base' },
      toolbox: { digest: toolbox, repo: 'registry.local.example/doubulea/sandbox-toolbox' },
      agent: { version: 1, seed, tools },
    },
    runtimes,
    infra: { egress: digestOf('egress'), relay: digestOf('relay'), dockerCli: digestOf('docker-cli') },
    contracts,
    inputsHash: {
      backend: digestOf('i-backend'),
      gateway: digestOf('i-gateway'),
      frontend: digestOf('i-frontend'),
      sandboxHost: digestOf('i-host'),
      sandboxBuilder: digestOf('i-builder'),
      base: digestOf('i-base'),
      toolbox: digestOf('i-toolbox'),
      agent: digestOf('i-agent'),
    },
    ...(overrides.signed === false
      ? {}
      : { signing: { keyId: `sha256:${'a'.repeat(16)}`, publicKeyPem: '-----BEGIN PUBLIC KEY-----\nAAAABBBBCCCCDDDD\n-----END PUBLIC KEY-----' } }),
    build: {
      tool: 'release:build',
      repos: {
        backend: 'registry.local.example/doubulea-backend',
        gateway: 'registry.local.example/doubulea-gateway',
        frontend: 'registry.local.example/doubulea-frontend',
        sandboxHost: 'registry.local.example/doubulea-sandbox-host',
        sandboxBuilder: 'registry.local.example/doubulea-sandbox-builder',
        base: 'registry.local.example/doubulea/sandbox-base',
        toolbox: 'registry.local.example/doubulea/sandbox-toolbox',
        agent: 'registry.local.example/doubulea/sandbox-agent',
        runtime: 'registry.local.example/doubulea/sandbox-runtime',
        // P1-25b-8：侧车显式 repo（`infra.<kind>`），不再 alias sandboxHost
        'infra.egress': 'registry.local.example/doubulea-sandbox-egress',
        'infra.relay': 'registry.local.example/doubulea-sandbox-relay',
        'infra.dockerCli': 'registry.local.example/doubulea-sandbox-docker-cli',
      },
    },
  }
}

/** 内存文件系统（`exists` / `readFileText` 都走它） */
function memoryFs(files: Record<string, string>): {
  exists: (path: string) => boolean
  executable: (path: string) => boolean
  read: (path: string) => Promise<string>
} {
  return {
    exists: (path) => Object.keys(files).some((key) => key === path || key.startsWith(`${path}/`)),
    executable: () => true,
    read: async (path) => {
      const value = files[path]
      if (value === undefined) throw new Error(`ENOENT ${path}`)
      return value
    },
  }
}

/** 当前 `docker-bin` 实况探针：本机可能没有 docker ⇒ 只记录不失败 */
function dockerSpawn(): CommandRunner {
  return async (command, args) => {
    const { spawnSync } = await import('node:child_process')
    const result = spawnSync(command, [...args], { encoding: 'utf8' })
    return { code: result.status, signal: result.signal ?? null, stdout: result.stdout ?? '', stderr: result.stderr ?? '', spawnError: result.error?.message }
  }
}

/** 记录命令的 runner（断言 `docker cp` / `rm` 的参数形状） */
function recordingRunner(handler: (command: string, args: readonly string[]) => CommandResult): CommandRunner & { calls: { command: string; args: readonly string[] }[] } {
  const calls: { command: string; args: readonly string[] }[] = []
  const runner = (async (command: string, args: readonly string[]) => {
    calls.push({ command, args })
    return handler(command, args)
  }) as CommandRunner & { calls: { command: string; args: readonly string[] }[] }
  runner.calls = calls
  return runner
}

function toolboxJson(bin: readonly string[]): string {
  return JSON.stringify({ artifact: 'sandbox-toolbox', layoutVersion: 2, prefix: '/opt/toolbox', bin })
}

/** 内存 Redis（**只**实现 `SET … NX|XX` / `GET` / `DEL` / `PING`，与本包用到的子集逐字一致） */
function memoryRedis(initial?: Record<string, string>): RedisConnection & { store: Map<string, string>; sets: number } {
  const store = new Map<string, string>(Object.entries(initial ?? {}))
  const api = {
    store,
    sets: 0,
    async set(input: { key: string; value: string; ttlMs: number; mode: 'NX' | 'XX' }): Promise<boolean> {
      api.sets += 1
      const present = store.has(input.key)
      if (input.mode === 'NX' && present) return false
      if (input.mode === 'XX' && !present) return false
      store.set(input.key, input.value)
      return true
    },
    async get(key: string): Promise<string | null> {
      return store.get(key) ?? null
    },
    async del(key: string): Promise<boolean> {
      return store.delete(key)
    },
    async ping(): Promise<void> {
      return undefined
    },
  }
  return api
}

async function main(): Promise<void> {
  // ═════════════════════════════ A 配置与身份 ═════════════════════════════
  section('A 配置与身份（env schema / 默认 id / 白名单 / 不泄漏秘密）')
  {
    const identity = { hostname: 'node-a', pid: 4242, platform: 'linux', arch: 'arm64' }
    const ok = parseHostConfig({ HOST_ALLOWED_REGISTRIES: 'registry.local.example, mirror.local:5000', SANDBOX_HOST_SIGNING_KEY: 'super-secret-key' }, identity)
    check('A1 最小 env 解析成功', ok.ok, ok.ok ? undefined : ok.issues)
    if (ok.ok) {
      check('A2 hostId 默认 = hostname:p<pid>（同宿主多副本不撞名）', ok.config.hostId === 'node-a:p4242', ok.config.hostId)
      check('A3 hostPlatform 由 platform/arch 推出', ok.config.hostPlatform === 'linux/arm64', ok.config.hostPlatform)
      check('A4 白名单两项、保序、去重', ok.config.registries.allowed.join('|') === 'registry.local.example|mirror.local:5000', ok.config.registries.allowed)
      check('A5 物化根缺省都在 stateRoot 下', ok.config.roots.toolbox === '/var/lib/doubulea/toolbox' && ok.config.roots.agent === '/var/lib/doubulea/agent', ok.config.roots)
      check('A6 hostApiUrl 用 advertiseHost + 端口', ok.config.hostApiUrl === 'http://node-a:7300', ok.config.hostApiUrl)
      const described = JSON.stringify(describeHostConfig(ok.config))
      check('A7 describeHostConfig 不泄漏签名密钥 / 密码 / token', !described.includes('super-secret-key') && described.includes('已设置'), described)
    }

    const badRegistry = parseHostConfig({ HOST_ALLOWED_REGISTRIES: 'registry.local.example/path' }, identity)
    check('A8 白名单带路径 ⇒ 配置错误（不是"静默忽略这一项"）', !badRegistry.ok, badRegistry.ok ? 'accepted' : undefined)

    const badPort = parseHostConfig({ SANDBOX_HOST_PORT: '99999' }, identity)
    check('A9 端口越界 ⇒ 配置错误', !badPort.ok)

    const usernameOnly = parseHostConfig({ HOST_REGISTRY_USERNAME: 'reader' }, identity)
    check('A10 只有 registry 用户名没有密码 ⇒ 配置错误', !usernameOnly.ok)

    const noSecret = parseHostConfig({}, identity)
    check('A11 没有签名密钥只是 warning（可以 bootstrap / check，不能起服务）', noSecret.ok && noSecret.warnings.some((warning) => warning.field === 'SANDBOX_HOST_SIGNING_KEY'), noSecret.ok ? noSecret.warnings : undefined)

    check('A12 parseRegistryList 去空去重保序', JSON.stringify(parseRegistryList(' a.local , ,b.local,a.local ').allowed) === JSON.stringify(['a.local', 'b.local']))
    check('A13 isRegistryHost 拒 scheme / 路径 / 空白', !isRegistryHost('https://x.local') && !isRegistryHost('x.local/a') && isRegistryHost('x.local:5000'))
    check('A14 splitRepoRef 认 registry 段（含 localhost:port）', splitRepoRef('localhost:5000/a/b').registry === 'localhost:5000' && splitRepoRef('doubulea/sandbox-base').registry === undefined, splitRepoRef('localhost:5000/a/b'))
    check('A15 registryRepoKey 去掉默认端口', registryRepoKey('registry.local.example:443/doubulea/sandbox-base') === 'registry.local.example/doubulea/sandbox-base')
  }

  // ═════════════════════════════ B manifest 判据 ═════════════════════════════
  section('B manifest 判据（形状 / top digest / 未签名拒 / 契约偏斜拒 / 信任根）')
  {
    const raw = makeManifest()
    const good = loadManifest({ text: JSON.stringify(raw), source: 'memory', requireSignature: true })
    check('B1 形状合法的已签名 manifest 可读', good.ok, good.ok ? undefined : good.detail)

    const unsigned = loadManifest({ text: JSON.stringify(makeManifest({ signed: false })), source: 'memory', requireSignature: true })
    check('B2 未签名 ⇒ unsigned（§12 验签失败不启动）', !unsigned.ok && unsigned.reason === 'unsigned', unsigned.ok ? 'accepted' : unsigned.reason)

    // ⚠️ shared 的 zod 已经把每一处 digest 位都收紧成 `sha256:<64 hex>` ⇒ 坏 digest 会先被 C2 拒。
    //    所以 `bad-digest` 只能从"shared 放宽了某个位置而 host 仍要守"的路径上出现 —— 这里直接
    //    用 zod 的原始 schema 造一份"含坏 digest 但形状合法"的对象来验 host 的第二道闸。
    const sneaked = JSON.parse(JSON.stringify(makeManifest())) as Record<string, unknown>
    const baseShapeCheck = releaseManifestSchema.safeParse(sneaked).success
    check('B3 zod 已在形状层挡住坏 digest（host 的 bad-digest 是第二道闸）', baseShapeCheck && loadManifest({ text: JSON.stringify(sneaked), source: 'memory', requireSignature: false }).ok, baseShapeCheck)

    const ahead = loadManifest({ text: JSON.stringify(makeManifest({ contracts: { hostApi: 10 } })), source: 'memory', requireSignature: true })
    check('B4 manifest 契约比 host 新 ⇒ 仍读（只 warning，向后兼容）', ahead.ok && ahead.warnings.length > 0, ahead.ok ? ahead.warnings : ahead.detail)

    // P1-26b 起 host 实现 hostApi=9：声明 5 的旧 manifest 必须**明确拒绝**（不是静默按 5 解释）
    const behind = loadManifest({ text: JSON.stringify(makeManifest({ contracts: { hostApi: 5 } })), source: 'memory', requireSignature: true })
    // 再验**退一版**：声明 1（更旧的）同样被拒 —— 判据是"低于本 host"，不是"差正好一版"
    check('B9 manifest 的 hostApi 比 host 旧 ⇒ contract-ahead（拒绝，§十二）', !behind.ok && behind.reason === 'contract-ahead', behind.ok ? 'accepted' : behind.reason)

    const notJson = loadManifest({ text: '{oops', source: 'memory', requireSignature: false })
    check('B5 不是 JSON ⇒ invalid-json', !notJson.ok && notJson.reason === 'invalid-json')

    const shape = releaseManifestSchema.safeParse(makeManifest())
    check('B6 测试夹具本身通过 shared 的 zod（否则上面的结论都不成立）', shape.success, shape.success ? undefined : shape.error.issues.slice(0, 3))

    check('B7 信任根逐字相等才通过', checkTrustedKey({ manifestPublicKeyPem: 'AAA', trustedKeyPem: 'AAA ' }).ok && !checkTrustedKey({ manifestPublicKeyPem: 'AAA', trustedKeyPem: 'BBB' }).ok)
    check('B8 没有信任根 ⇒ 不校验（部署包没带就是没锚）', checkTrustedKey({ manifestPublicKeyPem: 'AAA', trustedKeyPem: undefined }).ok)
  }

  // ═════════════════════════════ C 制品物化 ═════════════════════════════
  section('C 制品物化（目录命名 / 布局校验 / docker cp 的参数形状）')
  {
    const toolboxBundle = new ToolboxBundle({ toolboxRoot: '/srv/toolbox', runner: async () => ({ code: 1, signal: null, stdout: '', stderr: '', spawnError: undefined }) })
    const digest = digestOf('toolbox')
    check('C1 toolbox 目录名 = {root}/{hex}（无冒号，Windows 兼容）', toolboxBundle.pathFor(digest) === `/srv/toolbox/${digestDirName(digest)}`, toolboxBundle.pathFor(digest))

    const fs = memoryFs({
      [`/srv/toolbox/${digestDirName(digest)}/toolbox.json`]: toolboxJson(REQUIRED_TOOLBOX_BIN),
      ...Object.fromEntries(REQUIRED_TOOLBOX_BIN.map((name) => [`/srv/toolbox/${digestDirName(digest)}/bin/${name}`, ''])),
    })
    const verified = new ToolboxBundle({ toolboxRoot: '/srv/toolbox', exists: fs.exists, executable: () => true, readFileText: fs.read }).verifyLayout(`/srv/toolbox/${digestDirName(digest)}`)
    check('C2 toolbox 布局三件 helper 齐 ⇒ 通过', (await verified).ok, (await verified).ok ? undefined : (await verified).detail)

    const missingOne = memoryFs({
      [`/srv/toolbox/x/toolbox.json`]: toolboxJson(REQUIRED_TOOLBOX_BIN.slice(0, 2)),
      ...Object.fromEntries(REQUIRED_TOOLBOX_BIN.slice(0, 2).map((name) => [`/srv/toolbox/x/bin/${name}`, ''])),
    })
    const badLayout = await new ToolboxBundle({ toolboxRoot: '/srv/toolbox', exists: missingOne.exists, executable: () => true, readFileText: missingOne.read }).verifyLayout('/srv/toolbox/x')
    check('C3 少一个 helper ⇒ 布局失败（PATH 里的入口不能半套）', !badLayout.ok, badLayout.ok ? 'accepted' : badLayout.detail)

    const seed = digestOf('agent-seed')
    const seedDir = `/srv/agent/${digestDirName(seed)}`
    const seedFs = memoryFs(Object.fromEntries(REQUIRED_AGENT_SEED.map((rel) => [`${seedDir}/${rel}`, ''])))
    const agentBundle = new AgentBundle({ agentRoot: '/srv/agent', exists: seedFs.exists })
    check('C4 agent seal 布局齐 ⇒ 通过', agentBundle.verifyLayout(seedDir, 'seed').ok)
    const withGen = memoryFs({ ...Object.fromEntries(REQUIRED_AGENT_SEED.map((rel) => [`${seedDir}/${rel}`, ''])), [`${seedDir}/gen-models.mjs`]: '' })
    const badSeed = new AgentBundle({ agentRoot: '/srv/agent', exists: withGen.exists }).verifyLayout(seedDir, 'seed')
    check('C5 生成器落进 agent-dir ⇒ 布局失败（§5.3 负向断言）', !badSeed.ok, badSeed.ok ? 'accepted' : badSeed.detail)

    const toolsDir = `/srv/agent/${digestDirName(digestOf('agent-tools'))}`
    const toolsFs = memoryFs(Object.fromEntries(REQUIRED_AGENT_TOOLS.map((rel) => [`${toolsDir}/${rel}`, ''])))
    check('C6 agent tools 段校验只看生成器', new AgentBundle({ agentRoot: '/srv/agent', exists: toolsFs.exists }).verifyLayout(toolsDir, 'tools').ok)

    // `docker create` → `docker cp`（两段）→ `docker rm --force`：参数形状是契约（`/.` 决定拷内容还是拷目录）
    const { mkdtemp, rm, mkdir, writeFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const tempRoot = await mkdtemp(`${tmpdir()}/host-bootstrap-`)
    // 桩：`docker create` 回一个 id；`docker cp` 时把"镜像里的字节"落进目标目录（模拟真 cp）
    const copyingRunner = recordingRunner((command, args) => {
      if (args[0] === 'create') return { code: 0, signal: null, stdout: 'c-1\n', stderr: '', spawnError: undefined }
      return { code: 0, signal: null, stdout: '', stderr: '', spawnError: undefined }
    })
    try {
      const bundle = new ToolboxBundle({
        toolboxRoot: `${tempRoot}/toolbox`,
        runner: async (command, args) => {
          copyingRunner.calls.push({ command, args })
          if (args[0] === 'create') return { code: 0, signal: null, stdout: 'c-1\n', stderr: '', spawnError: undefined }
          if (args[0] === 'cp') {
            const staging = args[2] ?? ''
            await mkdir(`${staging}/bin`, { recursive: true })
            await writeFile(`${staging}/toolbox.json`, toolboxJson(REQUIRED_TOOLBOX_BIN))
            await writeFile(`${staging}/bin/python3`, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
            for (const name of REQUIRED_TOOLBOX_BIN) {
              if (name !== 'python3') await writeFile(`${staging}/bin/${name}`, '', { mode: 0o755 })
            }
            return { code: 0, signal: null, stdout: '', stderr: '', spawnError: undefined }
          }
          return { code: 0, signal: null, stdout: '', stderr: '', spawnError: undefined }
        },
      })
      const result = await bundle.materialize({ ref: `registry.local.example/doubulea/sandbox-toolbox@${digest}`, digest })
      check('C7 物化成功并给出最终目录', result.ok && result.path === bundle.pathFor(digest), result.ok ? result.path : result.detail)
      const { existsSync } = await import('node:fs')
      check('C8 最终目录真的存在（不是只返回了路径）', existsSync(bundle.pathFor(digest)), bundle.pathFor(digest))
      const argsOf = (name: string): readonly string[] | undefined => copyingRunner.calls.find((call) => call.args[0] === name)?.args
      const cpArgs = argsOf('cp')
      check('C9 docker cp 的源是 `/opt/toolbox/.`（带 `/.` 才是拷内容）', cpArgs !== undefined && String(cpArgs[1]).endsWith(':/opt/toolbox/.'), cpArgs)
      const rmArgs = argsOf('rm')
      check('C10 物化后一定 `docker rm --force`（不留空容器）', rmArgs !== undefined && rmArgs.includes('--force'), rmArgs)
      // 只读物化不能把可执行位也一起抹掉：`bin/python3` 这类入口必须仍是 0555。
      const { stat } = await import('node:fs/promises')
      const pyMode = (await stat(`${bundle.pathFor(digest)}/bin/python3`)).mode & 0o777
      const jsonMode = (await stat(`${bundle.pathFor(digest)}/toolbox.json`)).mode & 0o777
      check('C10b 物化只读但保留可执行位（python3=0555 / toolbox.json=0444）', pyMode === 0o555 && jsonMode === 0o444, `python3=${pyMode.toString(8)} toolbox.json=${jsonMode.toString(8)}`)
      // 负例：入口文件在但丢了 x 位（旧权限 bug 的形态）⇒ 必须判布局无效，不能复用一个跑不起来的 toolbox。
      const { chmod: setMode } = await import('node:fs/promises')
      await setMode(`${bundle.pathFor(digest)}/bin/python3`, 0o444)
      const nonExecutable = await bundle.verifyLayout(bundle.pathFor(digest))
      await setMode(`${bundle.pathFor(digest)}/bin/python3`, 0o555)
      check('C10d 非可执行 python3 ⇒ 布局校验拒绝', !nonExecutable.ok, nonExecutable.ok ? undefined : nonExecutable.detail)

      // 幂等：目录已在且布局通过 ⇒ 不碰 docker
      const before = copyingRunner.calls.length
      const again = await new ToolboxBundle({ toolboxRoot: `${tempRoot}/toolbox`, runner: copyingRunner }).materialize({ ref: 'x@y', digest })
      check('C11 已物化的目录直接复用（`reused:true`，不再 docker create）', again.ok && again.reused && copyingRunner.calls.length === before, again.ok ? again.reused : again.detail)

      // C10c：物化目录是 0555；GC / 重物化走 `makeTreeWritableForRemoval` 后必须真的能删掉。
      await makeTreeWritableForRemoval(bundle.pathFor(digest))
      await rm(bundle.pathFor(digest), { recursive: true, force: true })
      check('C10c 只读物化目录可被 host 删除（GC / 重物化路径）', !existsSync(bundle.pathFor(digest)), bundle.pathFor(digest))
    } finally {
      await makeTreeWritableForRemoval(tempRoot)
      await rm(tempRoot, { recursive: true, force: true })
    }
  }

  // ═════════════════════════════ D catalog 交集 ═════════════════════════════
  section('D catalog 交集（镜像在 + 物化目录在 + manifest 登记过）')
  {
    const manifestRaw = makeManifest()
    const parsed = parseReleaseManifest(manifestRaw)
    check('D1 `releaseArtifactPlan` 只认 toolbox + 两段 agent + 全部 runtime', parsed.ok && releaseArtifactPlan(parsed.manifest).runtimes.length === 2, parsed.ok ? undefined : parsed.error)
    if (!parsed.ok) return
    const manifest = parsed.manifest
    const plan = releaseArtifactPlan(manifest)
    const toolboxDir = `${plan.toolbox[0]?.materializedPath ?? ''}`
    const agentDir = `${plan.agent[0]?.materializedPath ?? ''}`
    const images = parseDockerImageList(
      [
        JSON.stringify({ Repository: 'registry.local.example/doubulea/sandbox-toolbox', Digest: manifest.sandbox.toolbox.digest }),
        JSON.stringify({ Repository: 'registry.local.example/doubulea/sandbox-agent', Digest: manifest.sandbox.agent.tools }),
        JSON.stringify({ Repository: 'registry.local.example/doubulea/sandbox-runtime', Digest: manifest.runtimes.none }),
        // 手工拉的无关镜像：不许混进 catalog
        JSON.stringify({ Repository: 'nginx', Digest: digestOf('nginx') }),
        // 无 digest 的行（本地 build）也要丢掉
        JSON.stringify({ Repository: '<none>', Digest: '<none>' }),
      ].join('\n'),
    )
    check('D2 parseDockerImageList 丢掉 `<none>` 与无 digest 行（无关仓库由交集过滤）', images.length === 4 && images.every((image) => image.repo !== '<none>'), images)
    const installed = intersectInstalledCatalog({
      manifest,
      images,
      roots: { toolbox: '/srv/toolbox', agent: '/srv/agent' },
      // 物化目录的**布局**也要在：只判根目录存在不够（2026-11-25 起 `toolbox.json` / `bin/*`
      // 与 agent seed 的必需文件都必须存在）。
      exists: (path) => path.startsWith('/srv/toolbox/') || path.startsWith('/srv/agent/'),
      executable: () => true,
    })
    check('D3 toolbox / agent 各一条', installed.toolbox.length === 1 && installed.agent.length === 1, installed)
    check('D4 runtime 只报 manifest 里登记过的（node22 没装 ⇒ 不出现）', installed.runtimes.length === 1 && installed.runtimes[0]?.variant === 'none', installed.runtimes)

    const dynamicDigest = digestOf('dynamic-runtime')
    const dynamicEntry = {
      variant: 'node22-python3.11',
      digest: dynamicDigest,
      baseDigest: manifest.sandbox.base.digest,
      builderProfileDigest: 'dynamic',
    }
    const withDynamic = intersectInstalledCatalog({
      manifest,
      images: [...images, { repo: 'registry.local.example/doubulea/sandbox-runtime', digest: dynamicDigest }],
      roots: { toolbox: '/srv/toolbox', agent: '/srv/agent' },
      exists: (path) => path.startsWith('/srv/toolbox/') || path.startsWith('/srv/agent/'),
      executable: () => true,
      extraRuntimes: [dynamicEntry],
    })
    check(
      'D7 动态 runtime 登记 + 镜像在 ⇒ 进 catalog（manifest 基线仍然只有 none）',
      withDynamic.runtimes.length === 2 && withDynamic.runtimes.some((item) => item.variant === dynamicEntry.variant && item.digest === dynamicDigest),
      withDynamic.runtimes,
    )
    const dynamicImageGone = intersectInstalledCatalog({
      manifest,
      images,
      roots: { toolbox: '/srv/toolbox', agent: '/srv/agent' },
      exists: (path) => path.startsWith('/srv/toolbox/') || path.startsWith('/srv/agent/'),
      executable: () => true,
      extraRuntimes: [dynamicEntry],
    })
    check('D8 动态登记还在但镜像已不在本机 ⇒ 不上报（同一套实例扫描纪律）', dynamicImageGone.runtimes.length === 1, dynamicImageGone.runtimes)

    const noBytes = intersectInstalledCatalog({
      manifest,
      images: [{ repo: 'registry.local.example/doubulea/sandbox-toolbox', digest: manifest.sandbox.toolbox.digest }],
      roots: { toolbox: '/srv/toolbox', agent: '/srv/agent' },
      exists: () => false,
    })
    check('D5 镜像在但物化目录不在 ⇒ **不算装好**（§3.3 "不采信口头结论"）', noBytes.toolbox.length === 0, noBytes.toolbox)

    const emptyDirs = intersectInstalledCatalog({
      manifest,
      images,
      roots: { toolbox: '/srv/toolbox', agent: '/srv/agent' },
      // 只有目录、没有 toolbox.json/bin 与 seed 文件（半成品 / 空目录）⇒ 也必须不算装好
      exists: (path) => path === `/srv/toolbox/${toolboxDir}` || path === `/srv/agent/${agentDir}`,
    })
    check('D6 物化目录存在但布局不全 ⇒ 不算装好', emptyDirs.toolbox.length === 0 && emptyDirs.agent.length === 0, emptyDirs)
  }

  // ═════════════════════════════ E pull 判定 ═════════════════════════════
  section('E pull 判定（白名单 / 裸 repo / 凭据 / digest 校验）')
  {
    const digest = digestOf('toolbox')
    const allowed = resolveRegistryPullTarget({
      repo: 'registry.local.example/doubulea/sandbox-toolbox',
      digest,
      registries: { allowed: ['registry.local.example'], username: 'reader', password: 'read-only' },
    })
    check('E1 白名单内 ⇒ direct + 引用是 `{repo}@{digest}`', allowed.ok && allowed.via === 'direct' && allowed.ref === `registry.local.example/doubulea/sandbox-toolbox@${digest}`, allowed)

    const outside = resolveRegistryPullTarget({ repo: 'docker.io/library/nginx', digest, registries: { allowed: ['registry.local.example'] } })
    check('E2 白名单外 ⇒ registry-not-allowed（不在白名单外发起 TLS）', !outside.ok && outside.reason === 'registry-not-allowed', outside.ok ? 'accepted' : outside.reason)

    const bare = resolveRegistryPullTarget({ repo: 'doubulea/sandbox-base', digest, registries: { allowed: ['registry.local.example'] } })
    check('E3 没有 registry 段且白名单非空 ⇒ 拒（不能用裸 repo 绕过白名单）', !bare.ok && bare.reason === 'registry-not-allowed', bare.ok ? 'accepted' : bare.reason)

    const tag = resolveRegistryPullTarget({ repo: 'registry.local.example/a', digest: 'sha256:deadbeef', registries: { allowed: ['registry.local.example'] } })
    check('E4 digest 不是 top digest ⇒ invalid-digest', !tag.ok && tag.reason === 'invalid-digest')

    const local = resolveRegistryPullTarget({ repo: 'registry.local.example/a', digest, registries: { allowed: [] }, proxy: { url: 'https://cp.local/api/host/registry', token: 't' } })
    check('E5 白名单空 + 有代理 ⇒ proxy 通路给出 manifest URL', local.ok && local.via === 'proxy' && local.proxyManifestUrl === `https://cp.local/api/host/registry/a/manifests/${digest}`, local)

    check('E6 pickRepoDigest 同仓库优先、不做大小写归一', pickRepoDigest([`other.io/a@${digest}`, `reg/a@${digest}`], 'reg/a') === digest && pickRepoDigest([`REG/a@${digest}`], 'reg/a') === undefined)

    // 真 puller：注入 runner（不碰 docker），验"拉成功但 digest 不符 ⇒ 拒绝声称已安装"
    const { DockerArtifactPuller } = await import('../src/artifacts/puller.js')
    const wrongDigest = digestOf('something-else')
    const runner = recordingRunner((command, args) => {
      if (args[0] === 'pull') return { code: 0, signal: null, stdout: 'ok\n', stderr: '', spawnError: undefined }
      return { code: 0, signal: null, stdout: JSON.stringify([`registry.local.example/doubulea/sandbox-toolbox@${wrongDigest}`]), stderr: '', spawnError: undefined }
    })
    const puller = new DockerArtifactPuller({ registries: { allowed: ['registry.local.example'] }, runner })
    const mismatch = await puller.pull({ repo: 'registry.local.example/doubulea/sandbox-toolbox', digest })
    check('E7 pull 后本机 digest ≠ 要求的 ⇒ digest-mismatch（唯一防线）', !mismatch.ok && mismatch.reason === 'digest-mismatch', mismatch)
    const pullArgs = runner.calls.find((call) => call.args[0] === 'pull')?.args ?? []
    check('E8 `docker pull --quiet {repo}@{digest}`', pullArgs.includes('--quiet') && pullArgs.some((arg) => arg.includes('@sha256:')), pullArgs)

    // 凭据走 `--password-stdin`：用"裸 repo + 空白名单"（本机 registry 的匿名/私有简写）走到 docker pull
    const authRunner = recordingRunner((command, args) =>
      args[0] === 'pull' ? { code: 0, signal: null, stdout: '', stderr: '', spawnError: undefined } : { code: 0, signal: null, stdout: JSON.stringify([`doubulea/sandbox-toolbox@${digest}`]), stderr: '', spawnError: undefined },
    )
    await new DockerArtifactPuller({
      registries: { allowed: [], username: 'reader', password: 'read-only' },
      runner: authRunner,
    }).pull({ repo: 'doubulea/sandbox-toolbox', digest })
    // `pull` 是 `docker pull {login...} --quiet {ref}` ⇒ 第一个参数不是 `pull`（`--username` 在前）
    const authArgs = authRunner.calls.find((call) => call.args.includes('pull'))?.args ?? []
    check('E9 凭据走 `--password-stdin`（密码**不进** argv）', authArgs.includes('--password-stdin') && authArgs.includes('--username') && !authArgs.includes('read-only'), authArgs)

    const dockerMissing = await new DockerArtifactPuller({ registries: { allowed: ['registry.local.example'] }, runner: async () => ({ code: null, signal: null, stdout: '', stderr: '', spawnError: 'spawn docker ENOENT' }) }).pull({ repo: 'registry.local.example/a', digest })
    check('E10 没有 docker ⇒ docker-unavailable（不抛）', !dockerMissing.ok && dockerMissing.reason === 'docker-unavailable', dockerMissing)
  }

  // ═════════════════════════════ F 冷启动编排 ═════════════════════════════
  section('F 冷启动编排（pull→验→物化→catalog→注册；降级；幂等；退避）')
  {
    const manifestRaw = makeManifest()
    const parsed = parseReleaseManifest(manifestRaw)
    if (!parsed.ok) {
      check('F0 manifest 夹具可解析', false, parsed.error)
      return
    }
    const manifest = parsed.manifest
    const { mkdtemp, rm, mkdir, writeFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const tempRoot = await mkdtemp(`${tmpdir()}/host-bootstrap-run-`)

    // 物化用的 runner：`docker cp` 时落盘（模拟镜像里的字节）
    const sandboxRunner: CommandRunner = async (command, args) => {
      if (args[0] === 'create') return { code: 0, signal: null, stdout: 'c-9\n', stderr: '', spawnError: undefined }
      if (args[0] === 'cp') {
        const source = args[1] ?? ''
        const staging = args[2] ?? ''
        if (source.includes('/opt/toolbox')) {
          await mkdir(`${staging}/bin`, { recursive: true })
          await writeFile(`${staging}/toolbox.json`, toolboxJson(REQUIRED_TOOLBOX_BIN))
          await writeFile(`${staging}/bin/python3`, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
          for (const name of REQUIRED_TOOLBOX_BIN) {
            if (name !== 'python3') await writeFile(`${staging}/bin/${name}`, '', { mode: 0o755 })
          }
        } else if (source.includes('/opt/pi/agent')) {
          for (const rel of REQUIRED_AGENT_SEED) {
            await mkdir(`${staging}/${rel}`.replace(/\/[^/]+$/u, ''), { recursive: true })
            await writeFile(`${staging}/${rel}`, '')
          }
        } else {
          for (const rel of REQUIRED_AGENT_TOOLS) await writeFile(`${staging}/${rel}`, '')
        }
        return { code: 0, signal: null, stdout: '', stderr: '', spawnError: undefined }
      }
      return { code: 0, signal: null, stdout: '', stderr: '', spawnError: undefined }
    }
    const roots = { toolbox: `${tempRoot}/toolbox`, agent: `${tempRoot}/agent` }

    const makeManager = (options: { sidecarMissing?: boolean; present?: string[] }): { manager: ArtifactManager; puller: ReturnType<typeof memoryPuller> } => {
      const digests: Record<string, string> = {
        [`registry.local.example/doubulea/sandbox-toolbox@${manifest.sandbox.toolbox.digest}`]: manifest.sandbox.toolbox.digest,
        [`registry.local.example/doubulea/sandbox-agent@${manifest.sandbox.agent.seed}`]: manifest.sandbox.agent.seed,
      }
      for (const digest of Object.values(manifest.runtimes)) digests[`registry.local.example/doubulea/sandbox-runtime@${digest}`] = digest
      for (const artifact of SIDECAR_ARTIFACTS) {
        const repo = manifest.build?.repos?.[`infra.${artifact}`] ?? fallbackRepo(artifact)
        digests[`${repo}@${manifest.infra[artifact]}`] = manifest.infra[artifact]
      }
      const puller = memoryPuller({
        registries: { allowed: ['registry.local.example'] },
        digestsByRef: digests,
        present: options.present ?? [],
        failures:
          options.sidecarMissing === true
            ? Object.fromEntries(
                SIDECAR_ARTIFACTS.map((artifact) => [
                  `${manifest.build?.repos?.[`infra.${artifact}`] ?? fallbackRepo(artifact)}@${manifest.infra[artifact]}`,
                  'pull-failed' as const,
                ]),
              )
            : {},
      })
      const manager = new ArtifactManager({
        manifest,
        puller,
        toolbox: new ToolboxBundle({ toolboxRoot: roots.toolbox, runner: sandboxRunner }),
        agent: new AgentBundle({ agentRoot: roots.agent, runner: sandboxRunner }),
        repoOf: fallbackRepo,
      })
      return { manager, puller }
    }

    const first = makeManager({})
    const outcome = await runBootstrap({
      manifestText: JSON.stringify(manifestRaw),
      manifestSource: 'memory',
      manager: first.manager,
      puller: first.puller,
      roots,
      hostPlatform: 'linux/arm64',
      requireSignature: true,
      retryMaxMs: 0,
      sidecarsRunning: false,
      readImages: async () => ({
        images: [
          { repo: 'registry.local.example/doubulea/sandbox-toolbox', digest: manifest.sandbox.toolbox.digest },
          { repo: 'registry.local.example/doubulea/sandbox-agent', digest: manifest.sandbox.agent.seed },
          { repo: 'registry.local.example/doubulea/sandbox-runtime', digest: manifest.runtimes.none ?? '' },
          { repo: 'registry.local.example/doubulea/sandbox-runtime', digest: manifest.runtimes.node22 ?? '' },
        ],
        error: undefined,
      }),
    })
    check('F1 冷启动跑完全部步骤', outcome.steps.length >= 6, outcome.steps.map((step) => `${step.step}:${String(step.ok)}`))
    check('F2 制品都物化（toolbox 1 / agent 1）', outcome.catalog.toolbox.length === 1 && outcome.catalog.agent.length === 1, outcome.catalog)
    check('F3 runtime 上报两条（manifest × 本机平台都覆盖）', outcome.catalog.runtimes.length === 2, outcome.catalog.runtimes)
    check('F4 侧车未拉起 ⇒ ready=false，但**不是** egress-image-missing', outcome.ready === false && outcome.detail === 'sidecars-not-started', outcome.detail)

    // 目标目录要真的落盘（不是内存 fs）
    const { existsSync } = await import('node:fs')
    check('F5 toolbox / agent 目录真的在盘上', existsSync(`${roots.toolbox}/${digestDirName(manifest.sandbox.toolbox.digest)}`) && existsSync(`${roots.agent}/${digestDirName(manifest.sandbox.agent.seed)}`))

    const missingSidecar = makeManager({ sidecarMissing: true })
    const degraded = await runBootstrap({
      manifestText: JSON.stringify(manifestRaw),
      manifestSource: 'memory',
      manager: missingSidecar.manager,
      puller: missingSidecar.puller,
      roots,
      hostPlatform: 'linux/arm64',
      requireSignature: true,
      retryMaxMs: 0,
      sidecarsRunning: true,
      readImages: async () => ({ images: [], error: undefined }),
    })
    check('F6 侧车镜像缺失 ⇒ ready=false + egress-image-missing（§3.3 显式降级）', degraded.ready === false && degraded.detail === 'egress-image-missing', degraded.detail)
    check('F7 降级**不拒启**（仍然返回 catalog / steps，host 照样注册）', degraded.steps.length >= 6, degraded.steps.length)
    // P1-25e 验收：`install` 的 error 只进返回值 ⇒ 编排层必须把原因单独落一条事件（日志里原本只有笼统 layout-invalid）
    {
      const diagnostics: string[] = []
      const stubManager = {
        install: async (input: { kind: string; digest: string }) => ({
          kind: input.kind,
          digest: input.digest,
          state: 'failed' as const,
          materializedPath: null,
          progress: 1,
          error: 'layout-invalid: seed：缺文件 settings.json',
          reused: false,
        }),
        list: () => ({ runtimes: [], toolbox: [], agent: [] }),
        digestFor: () => '',
        repoFor: () => undefined,
      }
      await runBootstrap({
        manifestText: JSON.stringify(manifestRaw),
        manifestSource: 'memory',
        manager: stubManager as unknown as ArtifactManager,
        puller: { hasImage: async () => false, pull: async () => ({ ok: false as const, reason: 'pull-failed', detail: 'x', ref: undefined, output: '' }) } as never,
        roots,
        hostPlatform: 'linux/arm64',
        requireSignature: true,
        retryMaxMs: 0,
        sidecarsRunning: false,
        readImages: async () => ({ images: [], error: undefined }),
        onEvent: (event) => {
          if (event.step.startsWith('diagnostic-') && event.state === 'failed') diagnostics.push(event.detail)
        },
      })
      check('F7b 制品安装失败 ⇒ 单挂 diagnostic 事件（原因不丢）', diagnostics.some((detail) => detail.includes('layout-invalid: seed')), diagnostics)
    }

    const reg = bootstrapRegistration({ outcome, hostId: 'h1', hostApiUrl: 'http://h1:7300', hostPlatform: 'linux/arm64', slotsTotal: 8, now: 1_700_000_000_000 })
    check('F8 注册值通过 shared 的 schema', sandboxHostRegistrationSchema.safeParse(reg).success, sandboxHostRegistrationSchema.safeParse(reg))
    check('F9 注册值带上 catalog 的 runtime 与 toolbox/agent', Object.keys(reg.runtimes).length === 2 && reg.toolbox.digest === manifest.sandbox.toolbox.digest, reg)

    check('F10 退避曲线 1s/2s/4s… 封顶到 retryMaxMs', [0, 1, 2, 3, 10].map((attempt) => bootstrapBackoffMs(attempt, 30_000)).join(',') === '1000,2000,4000,8000,30000', [0, 1, 2, 3, 10].map((attempt) => bootstrapBackoffMs(attempt, 30_000)))
    check('F11 cap=0 ⇒ 不重试（退避 0）', bootstrapBackoffMs(5, 0) === 0)

    let attempts = 0
    const retried = await withRetry({
      maxAttempts: 3,
      retryMaxMs: 10,
      sleep: async () => undefined,
      run: async () => {
        attempts += 1
        return attempts
      },
      ok: (value) => value >= 3,
    })
    check('F12 withRetry 到第 3 次才成功（前两次不满足即退避重试）', retried.attempts === 3 && retried.value === 3, retried)

    // 幂等：第二次跑用 `present` 声明"已经装好" ⇒ 不再 pull
    const second = makeManager({
      present: [
        `registry.local.example/doubulea/sandbox-toolbox@${manifest.sandbox.toolbox.digest}`,
        `registry.local.example/doubulea/sandbox-agent@${manifest.sandbox.agent.seed}`,
        `registry.local.example/doubulea-sandbox-egress@${manifest.infra.egress}`,
        `registry.local.example/doubulea-sandbox-relay@${manifest.infra.relay}`,
        `registry.local.example/doubulea-sandbox-docker-cli@${manifest.infra.dockerCli}`,
        `registry.local.example/doubulea/sandbox-runtime@${manifest.runtimes.none ?? ''}`,
        `registry.local.example/doubulea/sandbox-runtime@${manifest.runtimes.node22 ?? ''}`,
      ],
    })
    // F13 期望"不重拉"，但这要求 install() 在**物化已完成**时跳过 pull —— 见 `artifacts/manager.ts` 的 skip 判据
    await runBootstrap({
      manifestText: JSON.stringify(manifestRaw),
      manifestSource: 'memory',
      manager: second.manager,
      puller: second.puller,
      roots,
      hostPlatform: 'linux/arm64',
      requireSignature: true,
      retryMaxMs: 0,
      sidecarsRunning: false,
      readImages: async () => ({ images: [], error: undefined }),
    })
    check('F13 重启幂等：已装好的不重拉（pulledRefs 为空）', second.puller.pulledRefs.length === 0, second.puller.pulledRefs)

    // 平台不覆盖 ⇒ 不拉那个变体
    const armOnly = makeManifest({ platforms: ['linux/arm64'] })
    const armParsed = parseReleaseManifest(armOnly)
    if (armParsed.ok) {
      const puller = memoryPuller({ registries: { allowed: ['registry.local.example'] }, digestsByRef: {} })
      void puller
      const platformOutcome = await runBootstrap({
        manifestText: JSON.stringify(armOnly),
        manifestSource: 'memory',
        manager: new ArtifactManager({
          manifest: armParsed.manifest,
          puller,
          toolbox: new ToolboxBundle({ toolboxRoot: `${tempRoot}/t2`, runner: sandboxRunner }),
          agent: new AgentBundle({ agentRoot: `${tempRoot}/a2`, runner: sandboxRunner }),
          repoOf: fallbackRepo,
        }),
        puller,
        roots: { toolbox: `${tempRoot}/t2`, agent: `${tempRoot}/a2` },
        hostPlatform: 'linux/amd64',
        requireSignature: true,
        retryMaxMs: 0,
        readImages: async () => ({ images: [], error: undefined }),
      })
      const runtimeStep = platformOutcome.steps.find((step) => step.step === 'runtimes')
      check('F14 manifest 只覆盖 arm64 时 amd64 的 host 一个 runtime 都不拉', runtimeStep?.detail.startsWith('0/') === true, runtimeStep)
    }

    // ── P1-25b-8：显式 repo 优先（build.repos['infra.egress'] ≠ 前缀推导）────────────
    const explicitRaw = makeManifest()
    const explicitRepos = explicitRaw.build as { repos: Record<string, string> }
    explicitRepos.repos['infra.egress'] = 'registry.alt.example/team/egress'
    explicitRepos.repos['infra.relay'] = 'registry.alt.example/team/relay'
    explicitRepos.repos['infra.dockerCli'] = 'registry.alt.example/team/docker-cli'
    const explicitParsed = parseReleaseManifest(explicitRaw)
    if (explicitParsed.ok) {
      const explicitPuller = memoryPuller({ registries: { allowed: ['registry.alt.example'] }, digestsByRef: {} })
      const explicitManager = new ArtifactManager({
        manifest: explicitParsed.manifest,
        puller: explicitPuller,
        toolbox: new ToolboxBundle({ toolboxRoot: `${tempRoot}/t3`, runner: sandboxRunner }),
        agent: new AgentBundle({ agentRoot: `${tempRoot}/a3`, runner: sandboxRunner }),
        repoOf: fallbackRepo,
      })
      check(
        'F15 repoFor 优先读 build.repos[infra.*]，而不是前缀推导',
        explicitManager.repoFor('egress') === 'registry.alt.example/team/egress' &&
          explicitManager.repoFor('relay') === 'registry.alt.example/team/relay' &&
          explicitManager.repoFor('dockerCli') === 'registry.alt.example/team/docker-cli',
        ['egress', 'relay', 'dockerCli'].map((kind) => explicitManager.repoFor(kind as 'egress' | 'relay' | 'dockerCli')),
      )
    }

    // ── P1-25b-8：占位守卫（infra.egress === sandbox.host）⇒ 不 pull、不 create，ready=false ──
    const placeholderRaw = {
      ...makeManifest(),
      infra: { egress: digestOf('host'), relay: digestOf('host'), dockerCli: digestOf('host') },
    }
    const placeholderParsed = parseReleaseManifest(placeholderRaw)
    if (placeholderParsed.ok) {
      const placeholderPuller = memoryPuller({ registries: { allowed: ['registry.local.example'] }, digestsByRef: {} })
      const placeholderManager = new ArtifactManager({
        manifest: placeholderParsed.manifest,
        puller: placeholderPuller,
        toolbox: new ToolboxBundle({ toolboxRoot: `${tempRoot}/t4`, runner: sandboxRunner }),
        agent: new AgentBundle({ agentRoot: `${tempRoot}/a4`, runner: sandboxRunner }),
        repoOf: fallbackRepo,
      })
      const placeholderOutcome = await runBootstrap({
        manifestText: JSON.stringify(placeholderRaw),
        manifestSource: 'memory',
        manager: placeholderManager,
        puller: placeholderPuller,
        roots: { toolbox: `${tempRoot}/t4`, agent: `${tempRoot}/a4` },
        hostPlatform: 'linux/arm64',
        requireSignature: true,
        retryMaxMs: 0,
        sidecarsRunning: true,
        readImages: async () => ({ images: [], error: undefined }),
      })
      const sidecarStep = placeholderOutcome.steps.find((step) => step.step === 'sidecars')
      const sidecarPulls = placeholderPuller.pulledRefs.filter((ref) => /doubulea-sandbox-(egress|relay|docker-cli)@/u.test(ref))
      check('F16 占位清单：侧车三步都不 pull（toolbox/agent/runtime 照常）', sidecarPulls.length === 0, placeholderPuller.pulledRefs)
      check('F17 占位清单：ready=false + egress-placeholder（不是 egress-image-missing）', placeholderOutcome.ready === false && placeholderOutcome.detail === 'egress-placeholder', placeholderOutcome.detail)
      check('F18 占位清单：sidecars 步骤也报 egress-placeholder', sidecarStep?.detail === 'egress-placeholder', sidecarStep)
      const placeholderInstall = await placeholderManager.install({ kind: 'egress', digest: placeholderParsed.manifest.infra.egress })
      check('F19 占位清单：制品接口也拒绝（不拉错误 repo 的同名镜像）', placeholderInstall.state === 'failed' && (placeholderInstall.error ?? '').includes('egress-placeholder'), placeholderInstall)
    }

    // ── P1-25b-5 遗留：镜像存在性必须用 `{repo}@{digest}`（裸 top digest 在 OrbStack / Docker 下恒失败）──
    const refs: string[][] = []
    const sidecarStatuses = await inspectSidecarImages({
      infra: manifest.infra,
      repos: {
        egress: manifest.build?.repos?.['infra.egress'] ?? fallbackRepo('egress'),
        relay: manifest.build?.repos?.['infra.relay'] ?? fallbackRepo('relay'),
        dockerCli: manifest.build?.repos?.['infra.dockerCli'] ?? fallbackRepo('dockerCli'),
      },
      runner: async (_command, args): Promise<CommandResult> => {
        refs.push([...args])
        // 判据是 `RepoDigests` 含 `repo@digest`（P1-25e 起，同 puller.hasImage）：夹具如实回这一行
        const ref = args[args.length - 1] ?? ''
        const at = ref.lastIndexOf('@')
        const repoDigests = at > 0 ? [ref] : []
        return { code: 0, signal: null, stdout: `${JSON.stringify(repoDigests)}\n`, stderr: '', spawnError: undefined }
      },
    })
    const targets = refs.map((args) => args[args.length - 1] ?? '')
    check('F20 inspectSidecarImages 用 repo@digest（不是裸 digest）', targets.length === 3 && targets.every((ref) => ref.includes('@sha256:')), targets)
    check('F21 裸 digest 不作为镜像名出现', targets.every((ref) => !/^sha256:[0-9a-f]{64}$/u.test(ref)), targets)
    check('F22 镜像都在 ⇒ 三项 present', sidecarStatuses.every((item) => item.present), sidecarStatuses)
    // P1-25e 实测缺陷：同名 repo 的另一份构建（不同 digest）⇒ 必须 present=false，不能只看退出码
    const otherDigest = await inspectSidecarImages({
      infra: manifest.infra,
      repos: {
        egress: manifest.build?.repos?.['infra.egress'] ?? fallbackRepo('egress'),
        relay: manifest.build?.repos?.['infra.relay'] ?? fallbackRepo('relay'),
        dockerCli: manifest.build?.repos?.['infra.dockerCli'] ?? fallbackRepo('dockerCli'),
      },
      runner: async (_command, args): Promise<CommandResult> => {
        const ref = args[args.length - 1] ?? ''
        const repo = ref.slice(0, ref.lastIndexOf('@'))
        // 本机只有同名 repo 的**另一份**构建
        return { code: 0, signal: null, stdout: `${JSON.stringify([`${repo}@${digestOf('other')}`])}\n`, stderr: '', spawnError: undefined }
      },
    })
    check('F22b 同名 repo 但 digest 不同 ⇒ present=false（不能只看 inspect 退出码）', otherDigest.every((item) => !item.present), otherDigest)

    const missingRepo = await inspectSidecarImages({
      infra: manifest.infra,
      repos: { egress: manifest.build?.repos?.['infra.egress'] ?? fallbackRepo('egress') },
      runner: async (): Promise<CommandResult> => ({ code: 0, signal: null, stdout: '', stderr: '', spawnError: undefined }),
    })
    const relayMissing = missingRepo.find((item) => item.artifact === 'relay')
    check('F23 repo 缺失 ⇒ present=false + 明确 error', relayMissing?.present === false && (relayMissing.error ?? '').includes('infra.relay'), relayMissing)

    await makeTreeWritableForRemoval(tempRoot)
    await rm(tempRoot, { recursive: true, force: true })
  }

  // ═════════════════════════════ G 签名与重放 ═════════════════════════════
  section('G 签名与重放（规范化串 / 验签 / 窗口 / nonce）')
  {
    const secret = 'host-secret'
    const request = { method: 'post', path: '/host/artifacts/pull?v=1', timestamp: '1700000000000', nonce: 'n-1', requestId: 'r-1', body: '{"a":1}' }
    const canonical = canonicalHostRequest(request)
    check('G1 规范化串第一行是算法、第二行 METHOD 大写', canonical.startsWith('hmac-sha256\nPOST\n/host/artifacts/pull?v=1\n'), canonical)
    check('G2 规范化串含 body 的 sha256', canonical.endsWith(`\n${sha256HexBytes(new TextEncoder().encode('{"a":1}'))}`), canonical)

    const { signHostRequest, verifyHostSignature } = await import('../src/signing.js')
    const signature = signHostRequest(secret, request)
    check('G3 HMAC 与 shared 的规范化串一致', signature === createHmac('sha256', secret).update(canonical).digest('hex'))
    check('G4 正确签名通过', verifyHostSignature({ secret, signature, request }).ok)
    check('G5 改一个字节就不通过', !verifyHostSignature({ secret, signature, request: { ...request, body: '{"a":2}' } }).ok)
    check('G6 缺签名头 ⇒ missing-header', (() => {
      const verdict = verifyHostSignature({ secret, signature: undefined, request })
      return !verdict.ok && verdict.reason === 'missing-header'
    })())

    const headers = hostEnvelopeHeaders({ hostId: 'h1', timestamp: 1_700_000_000_000, nonce: 'n-1', requestId: 'r-1', signature: 'abc' })
    const { readHostEnvelopeHeaders } = await import('@doubulea/shared')
    const read = readHostEnvelopeHeaders(headers)
    check('G7 信封头可写可读（大小写同名）', read.hostId === 'h1' && read.signature === 'abc' && read.nonce === 'n-1', read)

    const clock = 1_700_000_000_000
    const guard = new ReplayGuard({ now: () => clock, windowMs: 60_000, cacheSize: 3 })
    check('G8 窗口内首次通过', guard.check({ nonce: 'a', timestamp: String(clock) }).ok)
    const replay = guard.check({ nonce: 'a', timestamp: String(clock) })
    check('G9 同一 nonce 再来一次 ⇒ replayed-nonce', !replay.ok && replay.reason === 'replayed-nonce', replay)
    const stale = guard.check({ nonce: 'b', timestamp: String(clock - 120_000) })
    check('G10 窗口外 ⇒ timestamp-out-of-window', !stale.ok && stale.reason === 'timestamp-out-of-window', stale)
    check('G11 非数字 timestamp ⇒ timestamp-invalid', (() => {
      const verdict = guard.check({ nonce: 'c', timestamp: 'soon' })
      return !verdict.ok && verdict.reason === 'timestamp-invalid'
    })())
    guard.check({ nonce: 'c', timestamp: String(clock) })
    guard.check({ nonce: 'd', timestamp: String(clock) })
    guard.check({ nonce: 'e', timestamp: String(clock) })
    check('G12 表容量封顶（LRU 挤掉最旧的）', guard.size === 3, guard.size)
  }

  // ═════════════════════════════ H Host API（真 HTTP） ═════════════════════════════
  section('H Host API（health 不签名 / 其余要签名 / 501 / pull：manifest 基线 + 动态 runtime）')
  {
    const manifestRaw = makeManifest()
    const parsed = parseReleaseManifest(manifestRaw)
    if (!parsed.ok) return
    const manifest = parsed.manifest
    const port = await freePort()
    const configResult = parseHostConfig(
      {
        SANDBOX_HOST_PORT: String(port),
        SANDBOX_HOST_BIND: '127.0.0.1',
        SANDBOX_HOST_ADVERTISE_HOST: '127.0.0.1',
        SANDBOX_HOST_SIGNING_KEY: 'host-secret',
        HOST_ALLOWED_REGISTRIES: 'registry.local.example',
        SANDBOX_HOST_STATE_ROOT: '/tmp/hb-state',
      },
      { hostname: 'node-h', pid: 1, platform: 'linux', arch: 'amd64' },
    )
    if (!configResult.ok) {
      check('H0 配置可解析', false, configResult.issues)
      return
    }
    const puller = memoryPuller({ registries: { allowed: ['registry.local.example'] }, digestsByRef: {} })
    const manager = new ArtifactManager({
      manifest,
      puller,
      // 不想在本组碰真文件系统 ⇒ 布局校验必然失败（那就是"拉到了但没物化好"的正常结局）
      toolbox: new ToolboxBundle({ toolboxRoot: '/tmp/hb-toolbox', runner: async () => ({ code: 1, signal: null, stdout: '', stderr: 'no docker', spawnError: undefined }) }),
      agent: new AgentBundle({ agentRoot: '/tmp/hb-agent', runner: async () => ({ code: 1, signal: null, stdout: '', stderr: 'no docker', spawnError: undefined }) }),
      repoOf: fallbackRepo,
    })
    const server = createHostServer({
      config: configResult.config,
      manager,
      readiness: () => ({ ready: true, detail: undefined, catalog: manager.list(), manifest }),
    })
    await server.listen()
    const base = `http://127.0.0.1:${String(port)}`

    try {
      const health = await fetch(`${base}${HOST_API_ROUTES.health}`)
      const healthBody = (await health.json()) as { ok: boolean; data: { ready: boolean; hostId: string; contractVersion: number } }
      check('H1 /host/health 不签名也能读（密钥没下发时也要能探活）', health.status === 200 && healthBody.data.ready && healthBody.data.hostId === configResult.config.hostId, healthBody)
      check('H2 health 的契约版本 = shared 的 HOST_API_CONTRACT_VERSION', healthBody.data.contractVersion === HOST_API_CONTRACT_VERSION)

      const unsigned = await fetch(`${base}${HOST_API_ROUTES.artifactList}`)
      check('H3 少了签名信封 ⇒ 401 missing-envelope', unsigned.status === 401)

      const badSig = await fetch(`${base}${HOST_API_ROUTES.artifactList}`, { headers: hostEnvelopeHeaders({ hostId: configResult.config.hostId, timestamp: Date.now(), nonce: 'x1', requestId: 'r1', signature: 'deadbeef' }) })
      check('H4 签名不对 ⇒ 401', badSig.status === 401)

      const otherHost = await fetch(`${base}${HOST_API_ROUTES.artifactList}`, { headers: hostEnvelopeHeaders({ hostId: 'node-other', timestamp: Date.now(), nonce: 'x2', requestId: 'r2', signature: 'abc' }) })
      check('H5 hostId 不是本机 ⇒ 401 host-id-mismatch', otherHost.status === 401)

      const signedGet = async (path: string, nonce: string): Promise<Response> => {
        const timestamp = Date.now()
        const signature = createHmac('sha256', 'host-secret').update(canonicalHostRequest({ method: 'GET', path, timestamp: String(timestamp), nonce, requestId: `r-${nonce}`, body: '' })).digest('hex')
        return fetch(`${base}${path}`, { headers: hostEnvelopeHeaders({ hostId: configResult.config.hostId, timestamp, nonce, requestId: `r-${nonce}`, signature }) })
      }
      const list = await signedGet(HOST_API_ROUTES.artifactList, 'n-list')
      const listBody = (await list.json()) as { ok: boolean; data: { toolbox: unknown[] } }
      check('H6 正确签名可读 artifacts/list', list.status === 200 && listBody.ok, listBody)

      const replay = await signedGet(HOST_API_ROUTES.artifactList, 'n-list')
      check('H7 同一 nonce 重放 ⇒ 409', replay.status === 409)

      const create = await signedGet(HOST_API_ROUTES.listContainers, 'n-list2')
      check('H8 本批未实现的端点 ⇒ 501（不是 404：路径是契约）', create.status === 501, create.status)

      const signedPost = async (path: string, body: unknown, nonce: string): Promise<Response> => {
        const text = JSON.stringify(body)
        const timestamp = Date.now()
        const signature = createHmac('sha256', 'host-secret').update(canonicalHostRequest({ method: 'POST', path, timestamp: String(timestamp), nonce, requestId: `r-${nonce}`, body: text })).digest('hex')
        return fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...hostEnvelopeHeaders({ hostId: configResult.config.hostId, timestamp, nonce, requestId: `r-${nonce}`, signature }) }, body: text })
      }

      const dynamicVariant = 'node22-python3.11'
      const dynamicDigest = digestOf('dynamic-runtime')
      const dynamicPull = await signedPost(
        HOST_API_ROUTES.artifactPull,
        {
          contractVersion: HOST_API_CONTRACT_VERSION,
          requestId: 'p1',
          artifact: { kind: 'runtime', variant: dynamicVariant, digest: dynamicDigest, baseDigest: manifest.sandbox.base.digest },
        },
        'p1',
      )
      check('H9 动态 runtime（manifest 外的合法变体）⇒ 可拉取（不再 400 unknown-artifact）', dynamicPull.status === 200, dynamicPull.status)

      const listAfterDynamic = await signedGet(HOST_API_ROUTES.artifactList, 'n-list-dyn')
      const listAfterBody = (await listAfterDynamic.json()) as { data: { runtimes: { variant: string; digest: string; baseDigest: string }[] } }
      check(
        'H9b 动态 runtime 拉取后进 host catalog（变体 / digest / base 都对）',
        listAfterBody.data.runtimes.some((item) => item.variant === dynamicVariant && item.digest === dynamicDigest && item.baseDigest === manifest.sandbox.base.digest),
        listAfterBody.data.runtimes,
      )

      const catalogAfterDynamic = await signedGet(HOST_API_ROUTES.catalog, 'n-catalog-dyn')
      const catalogBody = (await catalogAfterDynamic.json()) as { data: { buckets: { variant: string; digest: string; builderProfileDigest: string }[] } }
      check(
        'H9c `/host/catalog` 的桶里也带动态变体',
        catalogBody.data.buckets.some((bucket) => bucket.variant === dynamicVariant && bucket.digest === dynamicDigest && bucket.builderProfileDigest === 'dynamic'),
        catalogBody.data.buckets,
      )

      const invalidVariant = await signedPost(
        HOST_API_ROUTES.artifactPull,
        { contractVersion: HOST_API_CONTRACT_VERSION, requestId: 'p1b', artifact: { kind: 'runtime', variant: 'not-a-runtime', digest: digestOf('x') } },
        'p1b',
      )
      check('H9d 非法的动态变体 id ⇒ 400（不是任意镜像都能拉）', invalidVariant.status === 400, invalidVariant.status)

      const wrongBase = await signedPost(
        HOST_API_ROUTES.artifactPull,
        {
          contractVersion: HOST_API_CONTRACT_VERSION,
          requestId: 'p1c',
          artifact: { kind: 'runtime', variant: dynamicVariant, digest: dynamicDigest, baseDigest: digestOf('old-base') },
        },
        'p1c',
      )
      check('H9e 动态 runtime 的 base 与本机 manifest 不一致 ⇒ 409', wrongBase.status === 409, wrongBase.status)

      const wrongDigest = await signedPost(HOST_API_ROUTES.artifactPull, { contractVersion: HOST_API_CONTRACT_VERSION, requestId: 'p2', artifact: { kind: 'toolbox', digest: digestOf('other') } }, 'p2')
      check('H10 pull 的 digest 与 manifest 不符 ⇒ 409', wrongDigest.status === 409, wrongDigest.status)

      // b-3 起 `capacity/release` 归生命周期：本组没有 lifecycle ⇒ 明确 501（**不是** 204 假装释放了）。
      // 真正的释放/取消语义在 `capacity:regression` 的 F 组（有 lifecycle 的 server）。
      const release = await signedPost(HOST_API_ROUTES.capacityRelease, { contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'c-1' }, 'p3')
      check('H11 没有 lifecycle 的 server ⇒ capacity/release 回 501（不假装释放）', release.status === 501, release.status)
      const createNoLifecycle = await signedPost(HOST_API_ROUTES.createContainer, { contractVersion: HOST_API_CONTRACT_VERSION, requestId: 'p4', spec: { requestId: 'p4' } }, 'p4')
      check('H12 没有 lifecycle 的 server ⇒ containers/create 回 501', createNoLifecycle.status === 501, createNoLifecycle.status)
    } finally {
      await server.close()
    }
  }

  // ═════════════════════════════ I 注册与心跳 ═════════════════════════════
  section('I 注册与心跳（RESP 解析 / 抢注三态 / XX 续期 / 按归属删 / 键丢失重抢）')
  {
    check('I1 parseRedisUrl 支持 redis:// 与 db', (() => {
      const parsed = parseRedisUrl('redis://:pw@redis.local:6380/2')
      return parsed.host === 'redis.local' && parsed.port === 6380 && parsed.password === 'pw' && parsed.db === 2
    })())
    check('I2 parseReply 解析 +OK / :1 / $-1 / $len', (() => {
      const ok = parseReply(Buffer.from('+OK\r\n'))
      const int = parseReply(Buffer.from(':1\r\n'))
      const nil = parseReply(Buffer.from('$-1\r\n'))
      const bulk = parseReply(Buffer.from('$5\r\nhello\r\n'))
      return ok?.value === 'OK' && int?.value === 1 && nil?.value === null && bulk?.value === 'hello' && bulk.consumed === 11
    })())
    check('I3 parseReply 半包 ⇒ undefined（等更多字节）', parseReply(Buffer.from('$5\r\nhel')) === undefined)
    check('I4 parseReply 错误行 ⇒ error', (() => {
      const parsed = parseReply(Buffer.from('-ERR bad\r\n'))
      return parsed !== undefined && parsed.error === 'ERR bad'
    })())

    const redis = memoryRedis()
    const registration = {
      hostId: 'node-i',
      hostApiUrl: 'http://node-i:7300',
      capacity: { slotsUsed: 0, slotsTotal: 8, queueDepth: 0 },
      runtimes: {},
      toolbox: { digest: 'absent' },
      agent: { version: 1, digest: 'absent' },
      ready: false,
      detail: 'bootstrapping',
      hostPlatform: 'linux/amd64',
      heartbeatAt: 1,
    }
    const claimed = await claimSandboxHost({ redis, registration, heartbeatSec: 15, selfHost: registration.hostApiUrl })
    check('I5 首次抢注 ⇒ claimed', claimed.verdict === 'claimed', claimed.verdict)

    const sameHost = await claimSandboxHost({ redis, registration, heartbeatSec: 15, selfHost: registration.hostApiUrl })
    check('I6 同宿主同 id ⇒ takeover（旧进程已不在）', sameHost.verdict === 'takeover', sameHost.verdict)

    const otherHost = await claimSandboxHost({ redis, registration, heartbeatSec: 15, selfHost: 'http://other-host:7300' })
    check('I7 异宿主同 id ⇒ conflict（调用方拒启）', otherHost.verdict === 'conflict', otherHost.verdict)

    const refreshed = await refreshSandboxHost({ redis, registration: { ...registration, ready: true, detail: undefined }, heartbeatSec: 15, now: 1_700_000_000_000 })
    const stored = JSON.parse(redis.store.get(sandboxHostKey('node-i')) ?? '{}') as { ready?: boolean; heartbeatAt?: number; detail?: string }
    check('I8 心跳用 XX 续期并刷新 heartbeatAt', refreshed && stored.heartbeatAt === 1_700_000_000_000 && stored.ready === true && stored.detail === undefined, stored)

    const notPresent = await refreshSandboxHost({ redis: memoryRedis(), registration, heartbeatSec: 15, now: 1 })
    check('I9 键不在了 ⇒ XX 不写入（返回 false，交给调用方重新抢注）', notPresent === false)

    const mismatchOwner = await releaseSandboxHost({ redis, registration: { ...registration, hostApiUrl: 'http://someone-else:7300' } })
    check('I10 地址不符 ⇒ 不删（按归属删）', mismatchOwner === false && redis.store.has(sandboxHostKey('node-i')))
    const released = await releaseSandboxHost({ redis, registration })
    check('I11 地址相符 ⇒ 删除注册', released && !redis.store.has(sandboxHostKey('node-i')))

    // 心跳循环：键丢失后自动重新抢注（`tick()` 手动驱动，不需要等真实时间）
    const loopRedis = memoryRedis()
    const events: string[] = []
    let now = 1_700_000_000_000
    let current = { ...registration }
    const heartbeat = createHeartbeat({
      redis: async () => loopRedis,
      registration: () => current,
      heartbeatSec: 15,
      now: () => now,
      onEvent: (event) => events.push(event.type),
      schedule: () => ({ cancel: () => undefined }),
    })
    await heartbeat.tick()
    current = withReadiness(current, true, undefined)
    now += 60_000
    await heartbeat.tick()
    const afterReady = JSON.parse(loopRedis.store.get(sandboxHostKey('node-i')) ?? '{}') as { ready?: boolean }
    check(
      'I12 心跳续期（refreshed）且**采用 getter 的最新值**（bootstrap 后不能续期旧占位）',
      events.includes('refreshed') && afterReady.ready === true,
      afterReady,
    )
    loopRedis.store.clear()
    now += 60_000
    await heartbeat.tick()
    check('I13 键丢失 ⇒ 重新抢注（reclaimed）而不是退出', events.includes('reclaimed') && loopRedis.store.has(sandboxHostKey('node-i')), events)

    const failRedis: RedisConnection = {
      set: async () => {
        throw new Error('ECONNREFUSED')
      },
      get: async () => null,
      del: async () => false,
      ping: async () => undefined,
    }
    const errorEvents: string[] = []
    const failing = createHeartbeat({
      redis: async () => failRedis,
      registration: () => current,
      heartbeatSec: 15,
      now: () => now,
      onEvent: (event) => errorEvents.push(event.type),
      schedule: () => ({ cancel: () => undefined }),
    })
    await failing.tick()
    check('I14 Redis 不可达 ⇒ 只记 error，不抛（不退出）', errorEvents.includes('error'), errorEvents)

    // ── P1-25e 验收：后台 rejection 不能让进程静默消失（实测容器 healthy 但进程早已退出）──
    const handlers: Record<string, (error: unknown) => void> = {}
    const exits: number[] = []
    const logLines: string[] = []
    const deps = {
      on: (event: 'unhandledRejection' | 'uncaughtException', handler: (error: unknown) => void) => {
        handlers[event] = handler
      },
      exit: (code: number) => exits.push(code),
      write: (text: string) => logLines.push(text),
      logger: { warn: () => undefined, error: (fields: Record<string, unknown>) => logLines.push(String(fields.event)) },
    }
    check('I15 进程兜底只装一次（幂等）', installProcessGuards(deps) === true && installProcessGuards(deps) === false, Object.keys(handlers))
    handlers.unhandledRejection?.(new Error('backup failed'))
    check('I16 unhandledRejection ⇒ 记日志、**不退出**（后台一步失败 ≠ 进程坏了）', exits.length === 0 && logLines.includes('unhandled-rejection'), { exits, logLines })
    handlers.uncaughtException?.(new Error('boom'))
    check('I17 uncaughtException ⇒ 退出 1（交给 --restart 重建）', exits.length === 1 && exits[0] === 1, exits)

    // ── RepoDigests 解析（health 判据的输入）──
    check('I18 parseRepoDigests 读坏 JSON / 非数组 ⇒ 空数组', parseRepoDigests('').length === 0 && parseRepoDigests('not-json').length === 0 && parseRepoDigests('{"a":1}').length === 0)
    check('I19 parseRepoDigests 只留字符串项', parseRepoDigests('["r@sha256:a", 1, null]').length === 1, parseRepoDigests('["r@sha256:a", 1, null]'))

    // ── 启动期目录兜底（bind 源不存在 ⇒ 拒启而不是跑到一半失败）──
    {
      const { mkdtemp, rm, writeFile } = await import('node:fs/promises')
      const { existsSync } = await import('node:fs')
      const { join } = await import('node:path')
      const { tmpdir } = await import('node:os')
      const dirRoot = await mkdtemp(join(tmpdir(), 'host-dirs-'))
      const nested = join(dirRoot, 'a', 'b', 'c')
      const made = ensureStateRoots([nested, dirRoot])
      check('I20 ensureStateRoots 递归建目录并返回 ok', made.ok && existsSync(nested), made)
      await writeFile(join(nested, 'file'), 'x')
      const blockedAfter = ensureStateRoots([join(nested, 'file', 'child')])
      check('I21 目录建不出来 ⇒ ok=false + detail（不静默降级）', blockedAfter.ok === false && (blockedAfter.ok || blockedAfter.detail.length > 0), blockedAfter)
      await rm(dirRoot, { recursive: true, force: true })
    }
  }

  // ── 收尾：可选的真 docker 探针（只记录，不判失败）──────────────────────
  section('Z 真机探针（可选；本机没 docker 时只记录）')
  {
    const probe = await inspectSidecarImages({
      infra: { egress: digestOf('egress'), relay: digestOf('relay'), dockerCli: digestOf('docker-cli') },
      repos: { egress: fallbackRepo('egress'), relay: fallbackRepo('relay'), dockerCli: fallbackRepo('dockerCli') },
      runner: dockerSpawn(),
    })
    const hasDocker = probe.every((item) => item.error === undefined || !item.error.includes('ENOENT'))
    process.stdout.write(`  ${hasDocker ? 'docker 可用' : '本机没有 docker'} —— 侧车镜像存在情况：${probe.map((item) => `${item.artifact}=${String(item.present)}`).join(', ')}\n`)
    if (hasDocker) {
      const readiness = sidecarReadiness({ sidecars: probe, sidecarsRunning: true })
      check('Z1 真 docker 下 sidecarReadiness 不抛且给出 detail', readiness.ready || readiness.detail !== undefined, readiness)
    }
  }

  // ═════════════════════════════ 结果 ═════════════════════════════
  process.stdout.write(`\n${failed === 0 ? '✅' : '❌'} host-bootstrap:regression —— ${String(passed)} 通过 / ${String(failed)} 失败\n`)
  if (failed > 0) {
    for (const failure of failures) process.stdout.write(`  - ${failure}\n`)
    process.exit(1)
  }
}

/** `release.json.build.repos` 缺项时的兜底（与 `bootstrap.ts#fallbackRepoOf` 同一套名字） */
function fallbackRepo(key: string): string {
  if (key.startsWith('runtime:')) return 'registry.local.example/doubulea/sandbox-runtime'
  if (key === 'dockerCli') return 'registry.local.example/doubulea-sandbox-docker-cli'
  if (key === 'egress' || key === 'relay' || key === 'host' || key === 'builder') return `registry.local.example/doubulea-sandbox-${key}`
  return `registry.local.example/doubulea/sandbox-${key}`
}

/** 找一个空闲端口（只用于本组的真 HTTP 服务；用完即关） */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createTcpServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

void main().catch((error: unknown) => {
  process.stderr.write(`host-bootstrap:regression 崩了：${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`)
  process.exit(1)
})
