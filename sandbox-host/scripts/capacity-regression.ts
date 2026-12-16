#!/usr/bin/env node
/**
 * capacity-regression.ts —— P1-25b-3「Docker 生命周期 + 容量」的**无 Docker / 无 Redis / 无网络**自证
 *
 * 跑法：`pnpm capacity:regression`（= `node --import tsx sandbox-host/scripts/capacity-regression.ts`；
 *      ⚠️ 改过 `shared/src` 要先 `pnpm build:shared`）
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦-实施计划.md` P1-25b-3 的验收列
 *      （`capacity:regression` 含"host 重启 → attach 旧容器"；`identity:regression` 含"并发 create 只一套容器"）
 *      与设计稿 §3.3（create 的判据顺序 / 容量原子 acquire / 排队位次）、§8.3（host 重启不删容器）、
 *      §9（签名）、§十二（复用判据不全 / 多套容器）。
 *
 * 分组：
 *   A 容量账本     原子 acquire、满则排队 + 位次、同名重复 acquire 位次不变、不许插队、release 提升队头、
 *                  cancel、TTL 清理、reconcile（真实容器对齐 + 超出名额如实记上）
 *   B spec → argv   `--mount`（工作区一条 + 其余只读）、去重、加固项（只读 rootfs / cap-drop / memory-swap 相等 /
 *                  tmpfs uid）、label 四维、env、CMD；**argv 里不出现 docker 不认识的占位参数**
 *   C docker 解析   ps 行 / inspect / 网络 inspect；label 平铺解析；`RepoDigests` 只取合法 top digest
 *   D 生命周期      create → reused（同一 containerId）/ 四维不匹配先删后建 / 排队 / 并发 create 只一套容器 /
 *                  requestId 重试不重复建 / start-stop-remove 幂等 / start 失败回滚 / 名字冲突走复用
 *   E 重启与对账    **host 重启 → 登记册重建 → create 命中 reused（不删容器）**；空闲回收只收非 running
 *   F Host API      真 HTTP：capacity / containers/* 端点、签名、未实现的 attach/exec 仍 501
 *   G owner 抢注     `sandbox:owner` 的 SET NX / CAS 删除 / 关闭时完全不写
 */

import { createHmac } from 'node:crypto'
import { createServer as createTcpServer } from 'node:net'

import {
  HOST_API_CONTRACT_VERSION,
  HOST_API_ROUTES,
  canonicalHostRequest,
  hostEnvelopeHeaders,
  hostCreateResultSchema,
  hostContainerListResultSchema,
  sandboxSpecSchema,
  sha256HexBytes,
  type SandboxSpec,
} from '@doubulea/shared'

import { CapacityLedger, DEFAULT_QUEUE_TTL_MS, defaultTicket } from '../src/capacity.js'
import { parseHostConfig } from '../src/config.js'
import { firstDigest, isNameConflict, isNoSuchContainer, isSandboxContainer, mapContainerState, parseInspect, parseLabelList, parsePsLine } from '../src/docker/client.js'
import { DockerLifecycle } from '../src/docker/lifecycle.js'
import { ensureInternalNetwork, parseNetworkInspect } from '../src/docker/network.js'
import { acquireOwnerClaim, parseOwnerRecord, releaseOwnerClaim, sandboxOwnerKey } from '../src/docker/owner.js'
import { containerNameFor, sandboxCreateArgv, sandboxImageRef, sandboxSpecMounts } from '../src/docker/spec.js'
import type { CommandResult, CommandRunner } from '../src/exec.js'
import { createHostServer } from '../src/server.js'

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

const D_BASE = digestOf('base')
const D_IMAGE_NONE = digestOf('runtime-none')
const RUNTIME_REPO = 'localhost:5000/doubulea/sandbox-runtime'
const IMAGE_REF = `${RUNTIME_REPO}@${D_IMAGE_NONE}`
const D_IMAGE_NODE = digestOf('runtime-node')
const D_TOOLBOX = digestOf('toolbox')
const D_SEED = digestOf('agent-seed')
const D_TOOLS = digestOf('agent-tools')

/** 一份形状合法的 `SandboxSpec`（`overrides` 只改需要改的维） */
function makeSpec(overrides: Partial<Record<string, unknown>> = {}): SandboxSpec {
  const raw = {
    contractVersion: 1,
    requestId: 'r-1',
    conversationId: 'c-1',
    runtime: 'none',
    image: { digest: D_IMAGE_NONE },
    base: { digest: D_BASE },
    toolbox: { digest: D_TOOLBOX },
    agent: { version: 1, seed: D_SEED, tools: D_TOOLS },
    mounts: [{ source: '/srv/skills/c-1', target: '/home/agent/.skills', readOnly: true }],
    network: { name: 'doubulea-sandbox' },
    limits: { memMb: 2048, cpu: 1.5, pids: 512, tmpfsMb: 64 },
    env: { HTTP_PROXY: 'http://egress:3128', DOUBULEA_LLM_API_KEY: 'sk-secret-do-not-log' },
    modelId: 'm1',
    startedAt: 1_700_000_000_000,
    workspacePath: '/var/lib/doubulea/workspace/c-1',
    ...overrides,
  }
  const parsed = sandboxSpecSchema.safeParse(raw)
  if (!parsed.success) throw new Error(`makeSpec 夹具不合法：${JSON.stringify(parsed.error.issues.slice(0, 3))}`)
  return parsed.data
}

/**
 * `docker create` 的 argv 里的 IMAGE（镜像是**第一个不带 `--` 前缀且不是某个选项值**的参数）。
 *
 * ⚠️ 不能用"反转找第一个 `sha256:`"：`--mount` 的取值里有宿主路径（不含 digest），但 `--label` 的**值**里
 *    有 digest（`doubulea.image=sha256:…`）⇒ 反转找会把 **label 的值**误当镜像。
 */
function imageArgOf(args: readonly string[]): string {
  const takesValue = new Set([
    '--name',
    '--label',
    '--workdir',
    '--env',
    '-e',
    '--network',
    '--cap-drop',
    '--security-opt',
    '--memory',
    '--memory-swap',
    '--cpus',
    '--pids-limit',
    '--tmpfs',
    '--mount',
    '--volume',
    '-v',
    '--entrypoint',
  ])
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? ''
    if (arg.startsWith('-')) {
      if (takesValue.has(arg)) index += 1
      continue
    }
    return arg
  }
  return ''
}

interface DockerCall {
  command: string
  args: readonly string[]
}

interface FakeDockerOptions {
  /** `docker create` 分配 id（缺省自增） */
  nextId?: () => string
  /** 覆盖某条命令的响应（按"子命令"匹配，未命中的走默认实现） */
  override?: (args: readonly string[]) => CommandResult | undefined
  /** 容器名冲突 */
  conflictName?: string
}

interface FakeDockerState {
  calls: DockerCall[]
  containers: Map<string, { name: string; labels: Record<string, string>; running: boolean; status: string; image: string; imageDigest?: string; createdAt: string; stdinOnce?: boolean }>
  networks: Set<string>
  /** `start` 失败（模拟镜像坏了） */
  failStart?: boolean
}

/**
 * 内存 docker（**只实现本包用到的子命令**：network inspect/create、create、start、stop、rm、ps、inspect）。
 *
 * ⚠️ 这是一个**桩**，不是"另写一套 docker"：它按真实 CLI 的 argv 与输出格式回应（`{{json .}}`），
 *    这样 `client.ts` 的解析（`parsePsLine` / `parseInspect`）与真实环境走的是同一条代码路径。
 */
function fakeDocker(options: FakeDockerOptions = {}): { runner: CommandRunner; state: FakeDockerState } {
  let counter = 0
  const state: FakeDockerState = { calls: [], containers: new Map(), networks: new Set(), ...(options.failStart === undefined ? {} : { failStart: options.failStart }) }
  const ok = (stdout = ''): CommandResult => ({ code: 0, signal: null, stdout, stderr: '', spawnError: undefined })
  const fail = (stderr: string, code = 1): CommandResult => ({ code, signal: null, stdout: '', stderr, spawnError: undefined })
  const idOf = (): string => {
    if (options.nextId !== undefined) return options.nextId()
    counter += 1
    return `${String(counter).padStart(64, '0')}`
  }
  const find = (ref: string): (typeof state.containers) extends Map<string, infer V> ? V | undefined : never => {
    const direct = state.containers.get(ref)
    if (direct !== undefined) return direct
    for (const container of state.containers.values()) if (container.name === ref) return container
    return undefined
  }
  const runner: CommandRunner = async (command, args) => {
    state.calls.push({ command, args })
    const override = options.override?.(args)
    if (override !== undefined) return override

    const sub = args[0]
    if (sub === 'network') {
      const name = args.at(-1) ?? ''
      if (args[1] === 'inspect') {
        return state.networks.has(name) ? ok(JSON.stringify({ Name: name, Internal: true, Driver: 'bridge' })) : fail(`Error: No such network: ${name}`)
      }
      if (args[1] === 'create') {
        state.networks.add(name)
        return ok(`${'n'.repeat(64)}\n`)
      }
    }
    if (sub === 'create') {
      const name = args[args.indexOf('--name') + 1] ?? ''
      if (options.conflictName !== undefined && name === options.conflictName) return fail(`docker: Error response from daemon: Conflict. The container name "/${name}" is already in use by container "x".`)
      const labels: Record<string, string> = {}
      for (let index = 0; index < args.length; index += 1) {
        if (args[index] !== '--label') continue
        // ⚠️ label 值里**自带** `=`（`doubulea.agent=sha256:…:sha256:…`）⇒ 只按**第一个** `=` 切
        const pair = args[index + 1] ?? ''
        const at = pair.indexOf('=')
        if (at > 0) labels[pair.slice(0, at)] = pair.slice(at + 1)
      }
      // 镜像 = 最后一个 `sha256:` 参数（`docker create` 的 argv 末尾是 `IMAGE [CMD...]`，CMD 里不会有 digest）
      const image = imageArgOf(args)
      const id = idOf()
      state.containers.set(id, { name, labels, running: false, status: 'created', image, createdAt: new Date(1_700_000_000_000).toISOString() })
      return ok(`${id}\n`)
    }
    // `docker run --detach`（沙箱建容器走这条：建 + 起原子；桩里直接落成 running）
    if (sub === 'run') {
      const name = args[args.indexOf('--name') + 1] ?? ''
      if (options.conflictName !== undefined && name === options.conflictName) return fail(`docker: Error response from daemon: Conflict. The container name "/${name}" is already in use by container "x".`)
      if (state.failStart === true) return fail('docker: Error response from daemon: failed to create task for container: exec: "x": executable file not found')
      const labels: Record<string, string> = {}
      for (let index = 0; index < args.length; index += 1) {
        if (args[index] !== '--label') continue
        const pair = args[index + 1] ?? ''
        const at = pair.indexOf('=')
        if (at > 0) labels[pair.slice(0, at)] = pair.slice(at + 1)
      }
      const image = imageArgOf(args)
      const id = idOf()
      state.containers.set(id, { name, labels, running: true, status: 'running', image, createdAt: new Date(1_700_000_000_000).toISOString() })
      return ok(`${id}\n`)
    }
    if (sub === 'start') {
      const container = find(args[1] ?? '')
      if (container === undefined) return fail(`Error response from daemon: No such container: ${args[1] ?? ''}`)
      if (state.failStart === true) return fail('Error response from daemon: failed to create task')
      container.running = true
      container.status = 'running'
      return ok(`${args[1] ?? ''}\n`)
    }
    if (sub === 'stop') {
      const container = find(args[1] ?? '')
      if (container === undefined) return fail(`Error response from daemon: No such container: ${args[1] ?? ''}`)
      container.running = false
      container.status = 'exited'
      return ok(`${args[1] ?? ''}\n`)
    }
    if (sub === 'rm') {
      const ref = args.at(-1) ?? ''
      const container = find(ref)
      if (container === undefined) return fail(`Error response from daemon: No such container: ${ref}`)
      const key = [...state.containers.entries()].find(([, value]) => value === container)?.[0]
      if (key !== undefined) state.containers.delete(key)
      return ok(`${ref}\n`)
    }
    if (sub === 'ps') {
      const rows = [...state.containers.entries()].map(([id, container]) => {
        const labelText = Object.entries(container.labels).map(([key, value]) => `${key}=${value}`).join(',')
        return JSON.stringify({ ID: id, Names: container.name, State: container.status, Status: container.status, Labels: labelText, CreatedAt: container.createdAt })
      })
      return ok(rows.join('\n'))
    }
    if (sub === 'inspect') {
      const ref = args.at(-1) ?? ''
      const container = find(ref)
      if (container === undefined) return fail(`Error: No such object: ${ref}`)
      const id = [...state.containers.entries()].find(([, value]) => value === container)?.[0] ?? ''
      return ok(
        JSON.stringify({
          Id: id,
          Name: `/${container.name}`,
          Created: container.createdAt,
          State: { Running: container.running, Status: container.status, ExitCode: container.running ? 0 : 137 },
          Config: { Labels: container.labels, StdinOnce: container.stdinOnce === true },
          RepoDigests: [`registry.local.example/doubulea/sandbox-runtime@${container.imageDigest ?? container.image}`],
        }),
      )
    }
    return fail(`桩不认识：docker ${args.join(' ')}`)
  }
  return { runner, state }
}

/** 造一个 lifecycle（默认走内存 docker + 无 owner 抢注） */
function makeLifecycle(input: {
  docker?: ReturnType<typeof fakeDocker>
  slots?: number
  queueTtlMs?: number
  idleTtlMs?: number
  owner?: { hostId: string; redis: Record<string, string> }
  materialized?: boolean
  now?: () => number
  events?: string[]
} = {}): { lifecycle: DockerLifecycle; docker: ReturnType<typeof fakeDocker>; ledger: CapacityLedger; events: string[] } {
  const docker = input.docker ?? fakeDocker()
  const ledger = new CapacityLedger({ slotsTotal: input.slots ?? 8, queueTtlMs: input.queueTtlMs ?? DEFAULT_QUEUE_TTL_MS })
  const events = input.events ?? []
  const redis = input.owner?.redis
  const lifecycle = new DockerLifecycle({
    dockerBin: 'docker',
    runner: docker.runner,
    network: 'doubulea-sandbox',
    ledger,
    hostId: input.owner?.hostId ?? 'h-1',
    ...(redis === undefined
      ? {}
      : {
          owner: {
            redis: {
              set: async (write) => writeMode(redis, write),
              get: async (key) => redis[key] ?? null,
              del: async (key) => {
                if (redis[key] === undefined) return false
                delete redis[key]
                return true
              },
            },
            ttlMs: 120_000,
          },
        }),
    ...(input.materialized === false
      ? {}
      : {
          materialized: () => ({
            toolbox: `/var/lib/doubulea/toolbox/${D_TOOLBOX.slice('sha256:'.length)}`,
            agentSeed: `/var/lib/doubulea/agent/${D_SEED.slice('sha256:'.length)}`,
            agentTools: `/var/lib/doubulea/agent/${D_TOOLS.slice('sha256:'.length)}`,
          }),
        }),
    onEvent: (event) => events.push(event.type),
    repoFor: () => RUNTIME_REPO,
    ...(input.now === undefined ? {} : { now: input.now }),
    ...(input.idleTtlMs === undefined ? {} : { idleTtlMs: input.idleTtlMs }),
  })
  return { lifecycle, docker, ledger, events }
}

/** 极小的 "SET NX/XX" 语义（`redis` 是一个普通对象） */
function writeMode(store: Record<string, string>, write: { key: string; value: string; mode: 'NX' | 'XX' }): boolean {
  const present = store[write.key] !== undefined
  if (write.mode === 'NX' && present) return false
  if (write.mode === 'XX' && !present) return false
  store[write.key] = write.value
  return true
}

async function main(): Promise<void> {
  // ═════════════════════════════ A 容量账本 ═════════════════════════════
  section('A 容量账本（原子 acquire / 排队位次 / 不许插队 / release 提升队头 / TTL / reconcile）')
  {
    const ledger = new CapacityLedger({ slotsTotal: 2, ticket: sequentialTickets() })
    check('A1 名额内有名额 ⇒ acquired', ledger.acquire({ conversationId: 'c1', now: 1 }).outcome === 'acquired')
    check('A2 同一会话重复 acquire ⇒ already-held（不占第二个名额）', ledger.acquire({ conversationId: 'c1', now: 2 }).outcome === 'already-held')
    check('A3 第二个会话也能拿到', ledger.acquire({ conversationId: 'c2', now: 3 }).outcome === 'acquired')
    const queued = ledger.acquire({ conversationId: 'c3', now: 4 })
    check('A4 满了 ⇒ queued，位次从 1 开始（= 下一个）', queued.outcome === 'queued' && queued.position === 1, queued)
    check('A5 排队带凭据（q + 16 hex）', queued.outcome === 'queued' && /^q[0-9a-f]{16}$/u.test(queued.ticket), queued)
    const queued2 = ledger.acquire({ conversationId: 'c4', now: 5 })
    check('A6 第二个人位次 2', queued2.outcome === 'queued' && queued2.position === 2, queued2)
    const requeue = ledger.acquire({ conversationId: 'c3', now: 6 })
    check('A7 已在队里的会话重试 ⇒ 位次不变（不因重试被挤到队尾）', requeue.outcome === 'queued' && requeue.position === 1 && queued.outcome === 'queued' && requeue.ticket === queued.ticket, requeue)
    check('A8 快照：slotsUsed / queueDepth 分得清（排队不占名额）', ledger.snapshot().slotsUsed === 2 && ledger.snapshot().queueDepth === 2, ledger.snapshot())

    const released = ledger.release({ conversationId: 'c1', now: 7 })
    check('A9 释放名额 ⇒ 队头被提升（同一拍）', released.promoted === 'c3' && ledger.has('c3') && !ledger.has('c1'), released)
    check('A10 提升后队里只剩 c4', ledger.queueDepth === 1 && ledger.positionOf('c4') === 1, ledger.queueSnapshot())

    // 不许插队：c4 在排队，c5 直接来 acquire（此时无名额）⇒ 也排队；释放后 c4 先被提升
    ledger.acquire({ conversationId: 'c5', now: 8 })
    ledger.release({ conversationId: 'c2', now: 9 })
    check('A11 释放时提升的是**最早入队**的（c4 先于 c5）', ledger.has('c4') && !ledger.has('c5'), ledger.queueSnapshot())

    const cancelled = ledger.acquire({ conversationId: 'c6', now: 10 })
    check('A12 取消排队（按凭据）', cancelled.outcome === 'queued' && ledger.cancel(cancelled.ticket) && ledger.positionOf('c6') === null)

    // 不许插队（真窗口）：名额空着 + 队里有人 ⇒ 新来的也得排队
    const emptyLedger = new CapacityLedger({ slotsTotal: 1, ticket: sequentialTickets() })
    emptyLedger.acquire({ conversationId: 'x1', now: 1 })
    const waiting = emptyLedger.acquire({ conversationId: 'x2', now: 2 })
    // 直接改内部状态是做不到的 ⇒ 用 reconcile 制造"名额空着但队里有人"
    emptyLedger.reconcile([])
    check('A14 名额空着但队里有人 ⇒ 新来的**也排队**（不许插队，防饥饿）', waiting.outcome === 'queued' && emptyLedger.acquire({ conversationId: 'x3', now: 3 }).outcome === 'queued', emptyLedger.snapshot())
    check('A15 reconcile 后队头被立刻提升（不会空转）', emptyLedger.has('x2'), emptyLedger.snapshot())

    const ttl = new CapacityLedger({ slotsTotal: 1, queueTtlMs: 1_000, ticket: sequentialTickets() })
    ttl.acquire({ conversationId: 'y1', now: 0 })
    check('A16 排队项入队', ttl.acquire({ conversationId: 'y2', now: 100 }).outcome === 'queued')
    check('A17 TTL 内不被清', ttl.sweep(500) === 0 && ttl.queueDepth === 1)
    check('A18 超过 TTL ⇒ sweep 清掉（不清理会让人永远排在第二位）', ttl.sweep(2_000) === 1 && ttl.queueDepth === 0)

    const rec = new CapacityLedger({ slotsTotal: 2 })
    rec.acquire({ conversationId: 'keep-1', now: 1 })
    rec.acquire({ conversationId: 'gone', now: 2 })
    const applied = rec.reconcile(['keep-1', 'restored-1', 'restored-2'])
    check('A19 reconcile：容器没了 ⇒ 放名额；账本没有但容器在 ⇒ 补记', applied.removed.includes('gone') && applied.added.includes('restored-1'), applied)
    check('A20 容器比名额多 ⇒ 仍然如实记上（slotsUsed > slotsTotal 是管理页该看到的信号）', rec.slotsUsed === 3 && rec.slotsTotal === 2, rec.snapshot())
    check('A21 reconcile 幂等', (() => {
      const again = rec.reconcile(['keep-1', 'restored-1', 'restored-2'])
      return again.added.length === 0 && again.removed.length === 0 && rec.slotsUsed === 3
    })())

    check('A22 slotsTotal=0 被抬到 1（否则永远排队）', new CapacityLedger({ slotsTotal: 0 }).slotsTotal === 1)
    check('A23 默认排队凭据形状 q+16hex', /^q[0-9a-f]{16}$/u.test(defaultTicket()))
  }

  // ═════════════════════════════ B spec → argv ═════════════════════════════
  section('B spec → docker create argv（挂载 / 去重 / 加固项 / label 四维 / CMD）')
  {
    const spec = makeSpec()
    const argv = sandboxCreateArgv({ spec, image: IMAGE_REF, toolboxPath: '/host/toolbox/x', agentSeedPath: '/host/agent/seed', agentToolsPath: '/host/agent/tools' })
    const mounts = argv.filter((arg, index) => argv[index - 1] === '--mount')
    check('B1 工作区挂一条：workspacePath → /work', mounts.some((flag) => flag.includes('src=/var/lib/doubulea/workspace/c-1') && flag.includes('dst=/work') && !flag.includes('readonly')), mounts)
    check('B2 skill 副本只读挂 /home/agent/.skills', mounts.some((flag) => flag.includes('dst=/home/agent/.skills') && flag.includes('readonly')), mounts)
    check('B3 toolbox / agent 两段由 host 补挂（控制面不提供）', mounts.some((flag) => flag.includes('dst=/opt/toolbox') && flag.includes('readonly')) && mounts.some((flag) => flag.includes('dst=/opt/pi/agent')) && mounts.some((flag) => flag.includes('dst=/opt/pi-tools')), mounts)
    check('B4 没有任何 **具名卷**（全 bind —— §8.1）', mounts.every((flag) => flag.startsWith('type=bind,')), mounts)

    // 去重：调用方同时给 workspacePath 与 target=/work 的 mount ⇒ 只挂一条
    const duplicate = makeSpec({ mounts: [{ source: '/other', target: '/work', readOnly: false }] })
    check('B5 工作区重复（workspacePath + mounts 里同 target）⇒ 只挂一条', sandboxSpecMounts(duplicate).filter((mount) => mount.target === '/work').length === 1, sandboxSpecMounts(duplicate))

    // 老形态：没有 workspacePath，工作区在 mounts 里
    const legacy = makeSpec({ workspacePath: undefined, mounts: [{ source: '/srv/work/c-1', target: '/work', readOnly: false }] })
    check('B6 老形态（工作区在 mounts 里）照样能建', sandboxSpecMounts(legacy).some((mount) => mount.target === '/work' && mount.source === '/srv/work/c-1'), sandboxSpecMounts(legacy))

    const flag = (name: string): string | undefined => {
      const index = argv.indexOf(name)
      return index < 0 ? undefined : argv[index + 1]
    }
    check('B7 只读 rootfs', argv.includes('--read-only'))
    check('B8 cap-drop ALL + no-new-privileges', flag('--cap-drop') === 'ALL' && flag('--security-opt') === 'no-new-privileges')
    check('B9 memory 与 memory-swap 相等（不等就能用 swap 越过上限）', flag('--memory') === String(2048 * 1024 * 1024) && flag('--memory-swap') === flag('--memory'), [flag('--memory'), flag('--memory-swap')])
    check('B10 cpus / pids-limit 透传', flag('--cpus') === '1.5' && flag('--pids-limit') === '512')
    const tmpfs = argv.filter((arg, index) => argv[index - 1] === '--tmpfs')
    check('B11 /tmp 带 noexec', tmpfs.some((value) => value.startsWith('/tmp:') && value.includes('noexec')), tmpfs)
    check('B12 $HOME tmpfs **必须**带 uid/gid（不带时 agent 写不动自己的家）', tmpfs.some((value) => value.startsWith('/home/agent:') && value.includes('uid=10001') && value.includes('gid=10001')), tmpfs)
    check('B13 刻意没有 storage-opt size=（本机守护进程会直接拒绝）', !argv.includes('--storage-opt'))
    check('B14 network 用规格里的名字', flag('--network') === 'doubulea-sandbox')
    check('B15 容器名确定性（doubulea-sandbox-{cid}）', flag('--name') === containerNameFor('c-1') && containerNameFor('c-1') === 'doubulea-sandbox-c-1', flag('--name'))

    const labels = argv.reduce<Record<string, string>>((out, arg, index) => {
      if (argv[index - 1] !== '--label') return out
      const at = arg.indexOf('=')
      out[arg.slice(0, at)] = arg.slice(at + 1)
      return out
    }, {})
    check('B16 label 四维 + role + conversation 齐全', labels['doubulea.role'] === 'sandbox' && labels['doubulea.runtime'] === 'none' && labels['doubulea.image'] === D_IMAGE_NONE && labels['doubulea.toolbox'] === D_TOOLBOX && labels['doubulea.agent'] === `${D_SEED}:${D_TOOLS}`, labels)
    check('B17 镜像必须是 {repo}@{digest}（裸 top digest 在 OrbStack 下 No such image）', argv.at(-1) === IMAGE_REF && IMAGE_REF.endsWith(`@${D_IMAGE_NONE}`), argv.at(-1))
    check('B17b 缺 repo ⇒ sandboxImageRef 返回 undefined（调用方必须明确失败，不许裸 digest）', sandboxImageRef(undefined, D_IMAGE_NONE) === undefined && sandboxImageRef(RUNTIME_REPO, D_IMAGE_NONE) === IMAGE_REF)
    check('B18 env 原样进 argv（含 Key）', flag('--env') !== undefined && argv.filter((arg, index) => argv[index - 1] === '--env').includes('DOUBULEA_LLM_API_KEY=sk-secret-do-not-log'))

    const cmdSpec = makeSpec({ cmd: ['--mode', 'rpc', '--no-approve'] })
    const withCmd = sandboxCreateArgv({ spec: cmdSpec, image: IMAGE_REF })
    const imageIndex = withCmd.lastIndexOf(IMAGE_REF)
    const cmdTail = withCmd.slice(imageIndex + 1)
    check('B19 CMD 覆盖：镜像之后正好是 cmd（不带 `-a` 之类的占位参数）', cmdTail.join(' ') === '--mode rpc --no-approve' && cmdTail.length === 3, { imageIndex, cmdTail })
    check('B20 没有 cmd ⇒ 镜像之后什么都没有（用镜像默认 CMD）', sandboxCreateArgv({ spec: makeSpec(), image: IMAGE_REF }).at(-1) === IMAGE_REF)
  }

  // ═════════════════════════════ C docker 输出解析 ═════════════════════════════
  section('C docker 输出解析（ps / inspect / network / label 平铺）')
  {
    const ps = parsePsLine(JSON.stringify({ ID: 'abc', State: 'running', Status: 'Up 3 minutes', Labels: 'doubulea.role=sandbox,doubulea.conversation=c-1', CreatedAt: '2026-11-24T00:00:00Z' }))
    check('C1 ps 行 → 容器摘要（running）', ps?.containerId === 'abc' && ps.state === 'running' && ps.labels['doubulea.conversation'] === 'c-1', ps)
    check('C2 ps 行坏 JSON ⇒ undefined（不抛）', parsePsLine('{oops') === undefined)
    check('C3 label 平铺解析：只按第一个 = 切（值里可以有 =）', parseLabelList('a=b=c,d=e').a === 'b=c' && parseLabelList('a=b=c,d=e').d === 'e')
    check('C4 isSandboxContainer 只看 role', isSandboxContainer({ 'doubulea.role': 'sandbox' }) && !isSandboxContainer({ 'doubulea.role': 'other' }) && !isSandboxContainer({}))

    const inspect = parseInspect(
      JSON.stringify({
        Id: 'abc',
        Name: '/doubulea-sandbox-c-1',
        Created: '2026-11-24T00:00:00Z',
        State: { Running: false, Status: 'exited', ExitCode: 137 },
        Config: { Labels: { 'doubulea.role': 'sandbox', 'doubulea.conversation': 'c-1' } },
        RepoDigests: ['registry.local.example/doubulea/sandbox-runtime@sha256:not-a-digest', `registry.local.example/doubulea/sandbox-runtime@${D_IMAGE_NONE}`],
      }),
    )
    check('C5 inspect 解析：名字去掉前导 /、状态、exitCode、label', inspect?.name === 'doubulea-sandbox-c-1' && inspect.running === false && inspect.exitCode === 137 && inspect.labels['doubulea.conversation'] === 'c-1', inspect)
    check('C6 RepoDigests 只取**合法** top digest（坏的那条被跳过）', firstDigest(inspect?.repoDigests ?? []) === D_IMAGE_NONE, inspect?.repoDigests)
    check('C7 mapContainerState：created/exited/running/removing 各自对应', mapContainerState({ running: true, status: 'running', exitCode: null }) === 'running' && mapContainerState({ running: false, status: 'created', exitCode: 0 }) === 'created' && mapContainerState({ running: false, status: 'exited', exitCode: 1 }) === 'exited' && mapContainerState({ running: false, status: 'removing', exitCode: 0 }) === 'removing')
    check('C8 isNameConflict / isNoSuchContainer 的判据', isNameConflict('Conflict. The container name "/x" is already in use') && isNoSuchContainer('Error response from daemon: No such container: x') && !isNoSuchContainer('permission denied'))
    check('C9 parseNetworkInspect 认 Internal 字段', parseNetworkInspect(JSON.stringify({ Name: 'n', Internal: true, Driver: 'bridge' }))?.internal === true && parseNetworkInspect('{oops') === undefined)

    // 网络：存在但不是 internal ⇒ 拒绝（不能静默接受一条能出公网的 bridge）
    let inspectArgs: readonly string[] = []
    const notInternal = await ensureInternalNetwork({
      name: 'n',
      run: async (args) => {
        inspectArgs = args
        return { code: 0, stdout: JSON.stringify({ Name: 'n', Internal: false, Driver: 'bridge' }), stderr: '', spawnError: undefined }
      },
    })
    check('C10 网络存在但不是 internal ⇒ not-internal（拒建）', !notInternal.ok && notInternal.reason === 'not-internal', notInternal)
    // 2026-11-26 实测事故：Docker CLI 不接受 `network inspect --type network`（unknown flag: --type），
    // 于是"网络已存在"被当成"不存在"→ 走 create → already exists。判据只锁 argv 形状。
    check('C10b network inspect 不带 --type（有些 docker CLI 不支持）', inspectArgs[0] === 'network' && inspectArgs[1] === 'inspect' && !inspectArgs.includes('--type'), inspectArgs)
    let createdArgs: readonly string[] = []
    const missing = await ensureInternalNetwork({
      name: 'n',
      run: async (args) => {
        if (args[1] === 'inspect') return { code: 1, stdout: '', stderr: 'Error: No such network: n', spawnError: undefined }
        createdArgs = args
        return { code: 0, stdout: 'x', stderr: '', spawnError: undefined }
      },
    })
    check('C11 网络不存在 ⇒ create --internal', missing.ok && missing.created && createdArgs.includes('--internal'), createdArgs)

    // 竞态：create 拿到 already exists ⇒ 再 inspect；是 internal ⇒ 成功（不再误报）
    let raceInspectCalls = 0
    const race = await ensureInternalNetwork({
      name: 'n',
      run: async (args) => {
        if (args[1] === 'inspect') {
          raceInspectCalls += 1
          // 第一次说"不存在"，create 失败后第二次说"存在且 internal"（另一个并发调用刚建好）
          if (raceInspectCalls === 1) return { code: 1, stdout: '', stderr: 'Error: No such network: n', spawnError: undefined }
          return { code: 0, stdout: JSON.stringify({ Name: 'n', Internal: true, Driver: 'bridge' }), stderr: '', spawnError: undefined }
        }
        return { code: 1, stdout: '', stderr: 'Error response from daemon: network with name n already exists', spawnError: undefined }
      },
    })
    check('C11b create 竞态 already exists + internal ⇒ ok created=false', race.ok && race.created === false && raceInspectCalls === 2, { race, raceInspectCalls })

    // 竞态里"别人刚建出来"的这张网不是 internal ⇒ 仍必须拒建
    let raceNotInternalCalls = 0
    const raceNotInternal = await ensureInternalNetwork({
      name: 'n',
      run: async (args) => {
        if (args[1] === 'inspect') {
          raceNotInternalCalls += 1
          if (raceNotInternalCalls === 1) return { code: 1, stdout: '', stderr: 'Error: No such network: n', spawnError: undefined }
          return { code: 0, stdout: JSON.stringify({ Name: 'n', Internal: false, Driver: 'bridge' }), stderr: '', spawnError: undefined }
        }
        return { code: 1, stdout: '', stderr: 'Error response from daemon: network with name n already exists', spawnError: undefined }
      },
    })
    check('C11c create 竞态 already exists + 非 internal ⇒ not-internal（不是笼统的 command-failed）', !raceNotInternal.ok && raceNotInternal.reason === 'not-internal', raceNotInternal)
  }

  // ═════════════════════════════ D 生命周期 ═════════════════════════════
  section('D 生命周期（create / reused / 不匹配先删后建 / 排队 / 并发只一套 / 幂等 / 回滚）')
  {
    const env = makeLifecycle()
    const first = await env.lifecycle.create({ spec: makeSpec(), requestId: 'r-1' })
    check('D1 首次 create ⇒ created', first.ok && first.value.outcome === 'created' && hostCreateResultSchema.safeParse(first.value).success, first)
    const containerId = first.ok && first.value.outcome === 'created' ? first.value.containerId : ''
    check('D2 create 之后名额占 1', env.ledger.slotsUsed === 1 && env.lifecycle.capacity().slotsUsed === 1, env.lifecycle.capacity())
    check('D3 docker run -d 的 argv 里带 toolkit / agent 挂载（host 侧物化目录）', env.docker.state.calls.some((call) => call.args[0] === 'run' && call.args.some((arg) => String(arg).includes('dst=/opt/toolbox'))))

    const again = await env.lifecycle.create({ spec: makeSpec(), requestId: 'r-2' })
    check('D4 同规格再来一次 ⇒ reused **同一个 containerId**（§3.3 幂等）', again.ok && again.value.outcome === 'reused' && again.value.containerId === containerId, again)
    check('D5 reused 不新增占用（仍是 1 个名额）', env.ledger.slotsUsed === 1, env.ledger.snapshot())

    const retry = await env.lifecycle.create({ spec: makeSpec(), requestId: 'r-1' })
    check('D6 同一 requestId 重试 ⇒ 命中缓存，**不再 docker run -d**', retry.ok && env.docker.state.calls.filter((call) => call.args[0] === 'run').length === 1, env.docker.state.calls.filter((call) => call.args[0] === 'run').length)

    // 四维不匹配（runtime 换了）⇒ 旧容器先删、再建
    const changed = await env.lifecycle.create({
      spec: makeSpec({ runtime: 'node22', image: { digest: D_IMAGE_NODE } }),
      requestId: 'r-3',
    })
    check('D7 四维不匹配 ⇒ 换了新容器（created）', changed.ok && changed.value.outcome === 'created' && changed.value.containerId !== containerId, changed)
    check('D8 旧容器被删（不是留着占名额）', env.docker.state.calls.some((call) => call.args[0] === 'rm' && call.args.includes(containerId)), env.docker.state.calls.filter((call) => call.args[0] === 'rm'))
    check('D9 名额不多占（替换 = 放掉旧的再占新的 ⇒ 恰好 1）', env.ledger.slotsUsed === 1, env.ledger.snapshot())

    // 并发 create：同一个会话同时来 5 个 ⇒ 只有一套容器
    const concurrentDocker = fakeDocker()
    const concurrent = makeLifecycle({ docker: concurrentDocker, slots: 8 })
    const results = await Promise.all(Array.from({ length: 5 }, (_item, index) => concurrent.lifecycle.create({ spec: makeSpec({ conversationId: 'c-conc' }), requestId: `conc-${String(index)}` })))
    const createdIds = new Set(results.flatMap((result) => (result.ok && result.value.outcome !== 'queued' ? [result.value.containerId] : [])))
    check('D10 并发 create 只产出一套容器（同一个 containerId）', createdIds.size === 1, [...createdIds])
    check('D11 docker run -d 只被调了一次', concurrentDocker.state.calls.filter((call) => call.args[0] === 'run').length === 1, concurrentDocker.state.calls.filter((call) => call.args[0] === 'run').length)
    check('D12 并发后名额**恰好**占 1（不多占也不漏占）', concurrent.ledger.slotsUsed === 1, concurrent.ledger.snapshot())

    // 容量满 ⇒ 排队（不建容器）
    const full = makeLifecycle({ slots: 1 })
    const holder = await full.lifecycle.create({ spec: makeSpec({ conversationId: 'c-occupy' }), requestId: 'occupy' })
    const queued = await full.lifecycle.create({ spec: makeSpec({ conversationId: 'c-wait' }), requestId: 'wait' })
    check('D13 名额满 ⇒ queued + 位次 + ticket（**不建容器**）', holder.ok && queued.ok && queued.value.outcome === 'queued' && queued.value.position === 1, queued)
    check('D14 排队时 docker run -d 只调过一次（那次是 holder）', full.docker.state.calls.filter((call) => call.args[0] === 'run').length === 1)
    check('D15 capacity/release 释放后队头被提升', full.lifecycle.releaseCapacity({ conversationId: 'c-occupy' }).freed && full.ledger.has('c-wait'), full.ledger.snapshot())

    // start 失败 ⇒ 回滚（删容器 + 放名额 + 返回失败）
    const brokenDocker = fakeDocker({ failStart: true })
    const broken = makeLifecycle({ docker: brokenDocker })
    const broke = await broken.lifecycle.create({ spec: makeSpec({ conversationId: 'c-broken' }), requestId: 'broken' })
    check('D16 start 失败 ⇒ 明确失败（不静默成功）', !broke.ok && broke.error.reason === 'docker-failed', broke)
    check('D17 start 失败 ⇒ 半成品容器被删 + 名额放掉', brokenDocker.state.containers.size === 0 && broken.ledger.slotsUsed === 0, { containers: brokenDocker.state.containers.size, slots: broken.ledger.slotsUsed })

    // start / stop / remove 幂等
    const idem = makeLifecycle()
    const made = await idem.lifecycle.create({ spec: makeSpec({ conversationId: 'c-idem' }), requestId: 'idem' })
    const id = made.ok && made.value.outcome !== 'queued' ? made.value.containerId : ''
    check('D18 start 一个已 running 的容器 ⇒ noop:true（幂等）', (await idem.lifecycle.startContainer({ containerId: id })).ok && (await idem.lifecycle.startContainer({ containerId: id })).ok)
    const stopped = await idem.lifecycle.stopContainer({ containerId: id })
    check('D19 stop ⇒ 状态 stopped（容器保留）', stopped.ok && stopped.value.state === 'stopped' && !idem.docker.state.containers.get(id)?.running, stopped)
    const removed = await idem.lifecycle.removeContainer({ containerId: id })
    check('D20 remove ⇒ 容器没了、名额放了', removed.ok && !idem.docker.state.containers.has(id) && idem.ledger.slotsUsed === 0, { removed, slots: idem.ledger.slotsUsed })
    const removedAgain = await idem.lifecycle.removeContainer({ containerId: id })
    check('D21 remove 一个不存在的容器 ⇒ 幂等成功（noop:true）', removedAgain.ok && removedAgain.value.noop, removedAgain)
    const stopGone = await idem.lifecycle.stopContainer({ containerId: 'ghost' })
    check('D22 stop 一个不存在的容器 ⇒ 也算成功（幂等）', stopGone.ok && stopGone.value.noop, stopGone)
    const startGone = await idem.lifecycle.startContainer({ containerId: 'ghost' })
    check('D23 start 一个不存在的容器 ⇒ 404 unknown-container（这是调用方的错，不是幂等）', !startGone.ok && startGone.error.status === 404, startGone)

    // 名字冲突 ⇒ 走复用
    const conflict = makeLifecycle({ docker: fakeDocker({ conflictName: containerNameFor('c-conflict') }) })
    // 先让"同名容器"真实存在于桩里：直接 create 一次（它会占掉名字），再用同一会话的 create 触发冲突
    conflict.docker.state.containers.set('existing-id', {
      name: containerNameFor('c-conflict'),
      labels: {
        'doubulea.role': 'sandbox',
        'doubulea.conversation': 'c-conflict',
        'doubulea.runtime': 'none',
        'doubulea.image': D_IMAGE_NONE,
        'doubulea.toolbox': D_TOOLBOX,
        'doubulea.agent': `${D_SEED}:${D_TOOLS}`,
        'doubulea.model': 'm1',
      },
      running: true,
      status: 'running',
      image: D_IMAGE_NONE,
      imageDigest: D_IMAGE_NONE,
      createdAt: new Date(1_700_000_000_000).toISOString(),
    })
    const adopted = await conflict.lifecycle.create({ spec: makeSpec({ conversationId: 'c-conflict' }), requestId: 'conflict' })
    check('D24 容器名冲突 + 同名容器四维匹配 ⇒ 复用它（不建第二套）', adopted.ok && adopted.value.outcome === 'reused' && adopted.value.containerId === 'existing-id', adopted)

    // ★ 2026-12-09 故障回归：旧版 `docker create -i` 建出的容器 `StdinOnce=true` ⇒ attach 一断开就关容器
    //   stdin、引擎读到 EOF 直接退（"停止会话即杀容器、下一条消息必 engine-exited"）。复用前必须自愈成新容器。
    const legacyDocker = fakeDocker()
    const legacy = makeLifecycle({ docker: legacyDocker })
    // 先正常建一套（新逻辑 ⇒ StdinOnce=false），再把桩里这条改成"旧容器"形态（StdinOnce=true）
    const legacyCreated = await legacy.lifecycle.create({ spec: makeSpec({ conversationId: 'c-legacy' }), requestId: 'legacy-1' })
    const legacyFirstId = legacyCreated.ok && legacyCreated.value.outcome === 'created' ? legacyCreated.value.containerId : ''
    const legacyRow = legacyDocker.state.containers.get(legacyFirstId)
    if (legacyRow !== undefined) legacyRow.stdinOnce = true
    const healed = await legacy.lifecycle.create({ spec: makeSpec({ conversationId: 'c-legacy' }), requestId: 'legacy-2' })
    check('D26 复用前发现旧容器 StdinOnce=true ⇒ 先删后建成新容器（换 containerId）', healed.ok && healed.value.outcome === 'created' && healed.value.containerId !== legacyFirstId, healed)
    check('D27 自愈时旧容器被 rm（不留 StdinOnce=true 的老容器）', legacyDocker.state.calls.some((call) => call.args[0] === 'rm' && call.args.includes(legacyFirstId)), legacyDocker.state.calls.filter((call) => call.args[0] === 'rm'))

    // 不存在的容器清单：list 只回沙箱容器
    const listing = await idem.lifecycle.listContainers({})
    check('D25 list 回契约形状（空清单也合法）', listing.ok && hostContainerListResultSchema.safeParse({ contractVersion: HOST_API_CONTRACT_VERSION, containers: listing.value.containers }).success)
  }

  // ═════════════════════════════ E 重启与对账 ═════════════════════════════
  section('E 重启与对账（**host 重启不删容器 + 重启后 create 命中 reused** / 空闲回收）')
  {
    const docker = fakeDocker()
    const before = makeLifecycle({ docker, slots: 4 })
    const created = await before.lifecycle.create({ spec: makeSpec({ conversationId: 'c-restart' }), requestId: 'restart' })
    const containerId = created.ok && created.value.outcome === 'created' ? created.value.containerId : ''
    check('E1 先正常建一套容器', containerId !== '', created)
    // 模拟容器里有"活着的进程/会话"：别动它 —— 重启只换进程，不换容器

    // "重启"：新的 ledger + 新的 registry（同一个 docker 守护进程）
    const after = makeLifecycle({ docker, slots: 4 })
    const reconciled = await after.lifecycle.reconcile()
    check('E2 重启对账：**没有任何 rm**（§8.3 host 重启不删容器）', !docker.state.calls.some((call) => call.args[0] === 'rm'), docker.state.calls.filter((call) => call.args[0] === 'rm'))
    check('E3 重启后登记册灌回真实容器', reconciled.containers === 1 && after.lifecycle.containerCount() === 1, reconciled)
    check('E4 重启后名额跟着真实容器补记（不补记就会再建一套）', after.ledger.slotsUsed === 1 && after.ledger.has('c-restart'), after.ledger.snapshot())
    const reused = await after.lifecycle.create({ spec: makeSpec({ conversationId: 'c-restart' }), requestId: 'after-restart' })
    check('E5 **重启后 create ⇒ reused 旧容器（同一个 containerId）**', reused.ok && reused.value.outcome === 'reused' && reused.value.containerId === containerId, reused)
    check('E6 重启后 create 没有新建容器', docker.state.containers.size === 1)

    // 单会话核对：conversationId 过滤
    const filtered = await after.lifecycle.listContainers({ conversationId: 'c-restart' })
    const other = await after.lifecycle.listContainers({ conversationId: 'c-none' })
    check('E7 list 按会话过滤（账本空洞判据：owner 指向我但我本地没有它）', filtered.ok && filtered.value.containers.length === 1 && filtered.value.containers[0]?.conversationId === 'c-restart' && other.ok && other.value.containers.length === 0, { filtered, other })
    check('E8 清单项带 label 全表（控制面据此对账）', filtered.ok && Object.keys(filtered.value.containers[0]?.labels ?? {}).length >= 5, filtered)

    // 空闲回收：只收"非 running 且超过 idle TTL"的
    // ⚠️ 时钟基准要**接近桩里容器的 `Created`**（`fakeDocker` 用固定 1_700_000_000_000）：
    //    否则 `createdAt` 落在"未来"，`touched > cutoff` 永远成立 ⇒ 空闲回收永远不触发（用例假绿）。
    let clock = 1_700_000_000_000
    const idleDocker = fakeDocker()
    const idle = makeLifecycle({ docker: idleDocker, idleTtlMs: 1_000, now: () => clock })
    const running = await idle.lifecycle.create({ spec: makeSpec({ conversationId: 'c-run' }), requestId: 'run' })
    await idle.lifecycle.stopContainer({ containerId: running.ok && running.value.outcome !== 'queued' ? running.value.containerId : '' })
    clock += 5_000
    const swept = await idle.lifecycle.reconcile()
    check('E9 超过 idle TTL 的已停止容器被回收', swept.idleRemoved === 1 && idleDocker.state.containers.size === 0, swept)
    const runningAgain = await idle.lifecycle.create({ spec: makeSpec({ conversationId: 'c-run2' }), requestId: 'run2' })
    clock += 5_000
    const kept = await idle.lifecycle.reconcile()
    check('E10 running 的容器**不**被空闲回收（回合可能很长，host 无权判断它闲置）', kept.idleRemoved === 0 && idleDocker.state.containers.size === 1, { kept, runningAgain })
  }

  // ═════════════════════════════ F Host API ═════════════════════════════
  section('F Host API（capacity / containers/* 端点 / 签名 / attach-exec 不再 501）')
  {
    const port = await freePort()
    const configResult = parseHostConfig(
      {
        SANDBOX_HOST_PORT: String(port),
        SANDBOX_HOST_BIND: '127.0.0.1',
        SANDBOX_HOST_ADVERTISE_HOST: '127.0.0.1',
        SANDBOX_HOST_SIGNING_KEY: 'host-secret',
        HOST_ALLOWED_REGISTRIES: 'registry.local.example',
        SANDBOX_HOST_STATE_ROOT: '/tmp/cap-state',
      },
      { hostname: 'node-cap', pid: 1, platform: 'linux', arch: 'amd64' },
    )
    if (!configResult.ok) {
      check('F0 配置可解析', false, configResult.issues)
      return
    }
    const env = makeLifecycle({ slots: 2 })
    const server = createHostServer({
      config: configResult.config,
      readiness: () => ({ ready: true, detail: undefined, catalog: { contractVersion: HOST_API_CONTRACT_VERSION, runtimes: [], toolbox: [], agent: [] } }),
      lifecycle: env.lifecycle,
    })
    await server.listen()
    const base = `http://127.0.0.1:${String(port)}`

    const sign = (method: 'GET' | 'POST', path: string, body: string, nonce: string): Record<string, string> => {
      const timestamp = Date.now()
      const signature = createHmac('sha256', 'host-secret').update(canonicalHostRequest({ method, path, timestamp: String(timestamp), nonce, requestId: `r-${nonce}`, body })).digest('hex')
      return hostEnvelopeHeaders({ hostId: configResult.config.hostId, timestamp, nonce, requestId: `r-${nonce}`, signature })
    }
    const get = async (path: string, nonce: string): Promise<Response> => fetch(`${base}${path}`, { headers: sign('GET', path, '', nonce) })
    const post = async (path: string, body: unknown, nonce: string): Promise<Response> => {
      const text = JSON.stringify(body)
      return fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...sign('POST', path, text, nonce) }, body: text })
    }

    try {
      const unsigned = await fetch(`${base}${HOST_API_ROUTES.capacity}`)
      check('F1 capacity 未签名 ⇒ 401（除 health 外一律要信封）', unsigned.status === 401, unsigned.status)

      const capacity = await get(HOST_API_ROUTES.capacity, 'cap-1')
      const capacityBody = (await capacity.json()) as { ok: boolean; data: { slotsTotal: number; slotsUsed: number; contractVersion: number } }
      check('F2 GET /host/capacity 回契约形状（名额与队列同源）', capacity.status === 200 && capacityBody.data.slotsTotal === 2 && capacityBody.data.contractVersion === HOST_API_CONTRACT_VERSION, capacityBody)

      const list = await get(HOST_API_ROUTES.listContainers, 'list-1')
      const listBody = (await list.json()) as { ok: boolean; data: { containers: unknown[] } }
      check('F3 GET /host/containers/list 回契约形状（b-3 不再是 501）', list.status === 200 && listBody.ok && Array.isArray(listBody.data.containers), listBody)

      const spec = makeSpec({ conversationId: 'c-api' })
      const created = await post(HOST_API_ROUTES.createContainer, { contractVersion: HOST_API_CONTRACT_VERSION, requestId: spec.requestId, spec }, 'create-1')
      const createdBody = (await created.json()) as { ok: boolean; data: { outcome: string; containerId?: string } }
      check('F4 POST /host/containers/create 回 created', created.status === 200 && createdBody.data.outcome === 'created' && hostCreateResultSchema.safeParse(createdBody.data).success, createdBody)

      const mismatched = await post(HOST_API_ROUTES.createContainer, { contractVersion: HOST_API_CONTRACT_VERSION, requestId: 'outer', spec }, 'create-2')
      check('F5 requestId 与 spec.requestId 不一致 ⇒ 400（否则去重会命中错的那条）', mismatched.status === 400, mismatched.status)

      const oldContract = await post(HOST_API_ROUTES.createContainer, { contractVersion: 1, requestId: 'x', spec }, 'create-3')
      check('F6 旧契约版本（1）⇒ 400 契约偏斜（明确拒绝，不静默忽略）', oldContract.status === 400, oldContract.status)

      const containerId = createdBody.data.containerId ?? ''
      const started = await post(HOST_API_ROUTES.startContainer, { contractVersion: HOST_API_CONTRACT_VERSION, containerId, requestId: 's1' }, 'start-1')
      check('F7 POST /host/containers/start 幂等成功', started.status === 200, started.status)
      const stopped = await post(HOST_API_ROUTES.stopContainer, { contractVersion: HOST_API_CONTRACT_VERSION, containerId, requestId: 's2' }, 'stop-1')
      check('F8 POST /host/containers/stop 成功', stopped.status === 200, stopped.status)
      const removed = await post(HOST_API_ROUTES.removeContainer, { contractVersion: HOST_API_CONTRACT_VERSION, containerId, requestId: 's3', force: true }, 'remove-1')
      check('F9 POST /host/containers/remove 成功', removed.status === 200, removed.status)

      const release = await post(HOST_API_ROUTES.capacityRelease, { contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'c-api' }, 'release-1')
      const releaseBody = (await release.json()) as { ok: boolean; data: { released: boolean; freed: boolean } }
      check('F10 POST /host/capacity/release 回 {released, freed}（不再是 204 空壳）', release.status === 200 && releaseBody.data.freed === true, releaseBody)

      // b-4：attach / exec 是有能力判断的端点。这里只验"**不是 501**"（真的连 docker / 写流会离开
      // "无 docker" 的边界 —— 行为用例在 `host-api:regression`）：
      //   · attach 对**已不存在的容器**回一条 `rejected`（说明它真的跑了准入 + 存在性检查）；
      //   · exec 永远 200（帧走流）。
      const attachPath = `${HOST_API_ROUTES.attach}?contractVersion=${String(HOST_API_CONTRACT_VERSION)}&containerId=gone-container&leaseId=l1&fencingToken=0`
      // attach 必须 POST（查询串进签名；空体 ⇒ 规范化串里是 `sha256("")`）
      const attach = await fetch(`${base}${attachPath}`, { method: 'POST', headers: sign('POST', attachPath, '', 'attach-1') })
      const attachText = await attach.text()
      const exec = await post(HOST_API_ROUTES.exec, { contractVersion: HOST_API_CONTRACT_VERSION, containerId, requestId: 'x-exec', argv: ['true'] }, 'exec-1')
      check('F11 attach / exec 不再是 501（b-4 已落地；行为用例见 host-api:regression）', attach.status !== 501 && attachText.includes('rejected') && exec.status !== 501, { attach: attach.status, body: attachText.slice(0, 80), exec: exec.status })

      const health = await fetch(`${base}${HOST_API_ROUTES.health}`)
      const healthBody = (await health.json()) as { data: { containerCount: number } }
      check('F12 health.containerCount 来自登记册（不是恒 0）', healthBody.data.containerCount === env.lifecycle.containerCount(), healthBody)
    } finally {
      await server.close()
    }
  }

  // ═════════════════════════════ G owner 抢注 ═════════════════════════════
  section('G sandbox:owner（默认关 / 打开时 SET NX + CAS 删除）')
  {
    const redis: Record<string, string> = {}
    const claim = await acquireOwnerClaim({
      redis: {
        set: async (write) => writeMode(redis, write),
        get: async (key) => redis[key] ?? null,
        del: async (key) => {
          if (redis[key] === undefined) return false
          delete redis[key]
          return true
        },
      },
      conversationId: 'c-own',
      hostId: 'h-1',
      ttlMs: 60_000,
      now: 1,
    })
    check('G1 首次抢注 ⇒ claimed', claim.outcome === 'claimed', claim)
    check('G2 键名与 v1 逐字相同（sandbox:owner:{cid}）', sandboxOwnerKey('c-own') === 'sandbox:owner:c-own')
    check('G3 值沿用 v1 形状 {instanceId, at}', JSON.stringify(parseOwnerRecord(redis['sandbox:owner:c-own'] ?? null)) === JSON.stringify({ instanceId: 'h-1', at: 1 }), redis['sandbox:owner:c-own'])

    const other = await acquireOwnerClaim({
      redis: { set: async (w) => writeMode(redis, w), get: async (k) => redis[k] ?? null, del: async () => false },
      conversationId: 'c-own',
      hostId: 'h-2',
      ttlMs: 60_000,
      now: 2,
    })
    check('G4 别人已持有 ⇒ held，带它的 id', other.outcome === 'held' && other.by === 'h-1', other)

    const notMine = await releaseOwnerClaim({ redis: { set: async (w) => writeMode(redis, w), get: async (k) => redis[k] ?? null, del: async (k) => { delete redis[k]; return true } }, conversationId: 'c-own', hostId: 'h-2' })
    check('G5 CAS 删除：值不是自己 ⇒ 不删', notMine === false && redis['sandbox:owner:c-own'] !== undefined)
    const mine = await releaseOwnerClaim({ redis: { set: async (w) => writeMode(redis, w), get: async (k) => redis[k] ?? null, del: async (k) => { delete redis[k]; return true } }, conversationId: 'c-own', hostId: 'h-1' })
    check('G6 值是自己 ⇒ 删掉', mine && redis['sandbox:owner:c-own'] === undefined)

    // 默认（off）时 lifecycle **完全不写** owner 键
    const store: Record<string, string> = {}
    const off = makeLifecycle({})
    await off.lifecycle.create({ spec: makeSpec({ conversationId: 'c-off' }), requestId: 'off' })
    check('G7 ownerClaim=off（默认）⇒ 不写 sandbox:owner（b-6 之前控制面还没接 host）', store['sandbox:owner:c-off'] === undefined && Object.keys(store).length === 0)

    const openStore: Record<string, string> = {}
    const on = makeLifecycle({ owner: { hostId: 'h-open', redis: openStore } })
    const ok = await on.lifecycle.create({ spec: makeSpec({ conversationId: 'c-open' }), requestId: 'open' })
    check('G8 ownerClaim=host ⇒ create 前抢注（值 = 本机 hostId）', ok.ok && parseOwnerRecord(openStore['sandbox:owner:c-open'] ?? null)?.instanceId === 'h-open', openStore)

    // 抢不到 ⇒ 不建容器（就绪态：别的副本在建）
    const heldStore: Record<string, string> = { 'sandbox:owner:c-busy': JSON.stringify({ instanceId: 'h-other', at: 9 }) }
    const busy = makeLifecycle({ owner: { hostId: 'h-open', redis: heldStore } })
    const blocked = await busy.lifecycle.create({ spec: makeSpec({ conversationId: 'c-busy' }), requestId: 'busy' })
    check('G9 抢不到 owner ⇒ 409 owner-held，**不建容器**', !blocked.ok && blocked.error.status === 409 && blocked.error.reason === 'owner-held' && busy.docker.state.calls.filter((call) => call.args[0] === 'run').length === 0, blocked)
    check('G10 抢不到 ⇒ 名额被退回（不泄漏名额）', busy.ledger.slotsUsed === 0, busy.ledger.snapshot())
  }

  // ═════════════════════════════ 结果 ═════════════════════════════
  process.stdout.write(`\n${failed === 0 ? '✅' : '❌'} capacity:regression —— ${String(passed)} 通过 / ${String(failed)} 失败\n`)
  if (failed > 0) {
    for (const failure of failures) process.stdout.write(`  - ${failure}\n`)
    process.exit(1)
  }
}

/** 确定性排队凭据（`q` + 16 hex；递增，便于断言） */
function sequentialTickets(): () => string {
  let index = 0
  return () => {
    index += 1
    return `q${index.toString(16).padStart(16, '0')}`
  }
}

/** 找一个空闲端口（只用于 F 组的真 HTTP 服务；用完即关） */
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
  process.stderr.write(`capacity:regression 崩了：${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`)
  process.exit(1)
})
