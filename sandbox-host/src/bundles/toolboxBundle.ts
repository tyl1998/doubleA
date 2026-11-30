/**
 * `toolbox` 制品的**物化**（P1-25b-2；设计稿 §5.1 / §5.3「host pull → `docker create` + `docker cp /opt/toolbox`
 * 到 `{toolboxRoot}/{digest}` → 只读 bind」）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 一次物化 = create → cp → rm → 校验（**顺序固定，任何一步失败都回滚**
 * ─────────────────────────────────────────────────────────────────────
 *   ① `docker create {repo}@{digest}` —— 只为拿到一个**容器文件系统**（不 start：镜像的 ENTRYPOINT 不能跑，
 *      它会在主机上执行 apt / pi 安装的逻辑），记下 containerId 供 cp；
 *   ② `docker cp <id>:/opt/toolbox/. {root}/{digestDir}`（Go 模板里对应 `docker cp`；
 *      末段 `/digestDir` 由 host 自己拼，**不接受调用方给路径** —— 见下）；
 *   ③ `docker rm <id>` —— **无论 ② 成败都要删**，否则宿主上会攒一堆"没跑过的容器"；
 *   ④ **校验**：`{root}/{digestDir}/toolbox.json` 必须读得到，且全部 `bin` 入口（三个 git helper
 *      + python3）都在且可执行（`/opt/toolbox` 的布局指纹，P1-25b-1 的 `toolbox.json`）。
 *      缺一样 ⇒ 原子删掉半成品目录，避免坏目录以最终名被复用。
 *
 * ★ 为什么 `/opt/toolbox/.` 有那个 `.`：`docker cp src dst` 在 src 是目录时会把**目录本身**拷进 dst
 *   （`dst/toolbox/…`），加 `/.` 才是"拷内容"（`dst/bin`、`dst/lib`）。不加的症状是容器里
 *   `/opt/toolbox/bin` 不存在 ⇒ `PATH` 指向的 helper 全部 404（§5.3 最后一条）。
 *
 * ★ 为什么目录名只用 `digestDirName(digest)`（hex）：Windows 宿主的路径不接受 `:`；而且**调用方不能**
 *   传路径 —— 否则一条 `../../etc` 就能让 `docker cp` 写出宿主根目录（host 是 root 权限的进程）。
 */

import { accessSync, constants, existsSync } from 'node:fs'
import { chmod, mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises'

/**
 * 把一棵树恢复成**可删除**（只改目录的写位；文件权限不影响 unlink）。
 *
 * 为什么需要：物化后的目录是 `0555`，host 进程（uid 10001）虽然拥有它，
 * 但 `rm -rf` 需要目录的写位 —— 不先放宽会 EACCES（GC / 重物化都会卡住）。
 * 只放宽目录：容器拿到的仍是 `readonly` bind，物化文件的 `0444/0555` 不变。
 */
export async function makeTreeWritableForRemoval(path: string): Promise<void> {
  const info = await stat(path).catch(() => undefined)
  if (info === undefined) return
  if (!info.isDirectory()) {
    await chmod(path, 0o600).catch(() => undefined)
    return
  }
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    await chmod(dir, 0o755).catch(() => undefined)
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue
      await walk(`${dir}/${entry.name}`)
    }
  }
  await walk(path)
}

/** 删目录/文件：带重试（刚被 `docker cp` 写过的树会出现 ENOTEMPTY / EBUSY）。 */
async function rmSafe(path: string): Promise<void> {
  await makeTreeWritableForRemoval(path)
  await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

/** 同一进程内多次物化用**不同的** staging 名（同一 PID 重试会撞上上一次的半成品目录）。 */
let stagingSequence = 0

import { digestDirName } from '@doubulea/shared'

import { spawnRunner, type CommandRunner } from '../exec.js'

export interface ToolboxBundleOptions {
  /** `{STATE_ROOT}/toolbox` */
  toolboxRoot: string
  dockerBin?: string
  runner?: CommandRunner
  /** 校验用的存在性判据（回归脚本传内存实现） */
  exists?: (path: string) => boolean
  /** 可执行位判据（缺省 `access(X_OK)`；回归传内存实现） */
  executable?: (path: string) => boolean
  readFileText?: (path: string) => Promise<string>
}

/** 物化结局（**永不抛**；失败时 `detail` 给人看） */
export type ToolboxBundleOutcome =
  | { ok: true; digest: string; path: string; layout: ToolboxLayout; reused: boolean }
  | { ok: false; reason: 'create-failed' | 'copy-failed' | 'cleanup-failed' | 'layout-invalid' | 'docker-unavailable'; detail: string; path: string | undefined }

/**
 * `toolbox.json` 的形状（P1-25b-1 写在镜像里，字段见 `infra/sandbox/toolbox/toolbox.json`）。
 * 本文件只认布局判据用得到的字段：`bin[]`（git helper / python3 入口）+ `layoutVersion`（换布局要 +1）。
 */
export interface ToolboxLayout {
  bin: string[]
  layoutVersion: number
  prefix?: string
}

/** P1-25b-1 `toolbox.json` 的缺省布局：三个 git helper + toolbox 自带的 python3。 */
export const REQUIRED_TOOLBOX_BIN = ['git-credential-doubulea.mjs', 'git-ssh-doubulea.mjs', 'ssh-proxy-doubulea.mjs', 'python3'] as const

/**
 * 物化一套 toolbox（幂等：目录已存在且布局通过 ⇒ `reused:true`，**不重跑 docker**）。
 *
 * @param input.ref     `{repo}@{digest}`（puller 已经验过白名单与 digest）
 * @param input.digest  top digest（目录名 = 它的 hex）
 */
export class ToolboxBundle {
  private readonly toolboxRoot: string
  private readonly dockerBin: string
  private readonly runner: CommandRunner
  private readonly exists: (path: string) => boolean
  private readonly executable: (path: string) => boolean
  private readonly readFileText: (path: string) => Promise<string>

  constructor(options: ToolboxBundleOptions) {
    this.toolboxRoot = options.toolboxRoot.replace(/\/+$/u, '')
    this.dockerBin = options.dockerBin ?? 'docker'
    this.runner = options.runner ?? spawnRunner({ timeoutMs: 600_000 })
    this.exists = options.exists ?? existsSync
    this.executable = options.executable ?? ((path) => {
      try {
        accessSync(path, constants.X_OK)
        return true
      } catch {
        return false
      }
    })
    this.readFileText = options.readFileText ?? ((path) => readFile(path, 'utf8'))
  }

  /** 目标目录（**唯一**命名规则：`{toolboxRoot}/{hex}`） */
  pathFor(digest: string): string {
    return `${this.toolboxRoot}/${digestDirName(digest)}`
  }

  /** 读布局指纹（读不到 / 形状不对 ⇒ `undefined`） */
  async readLayout(path: string): Promise<ToolboxLayout | undefined> {
    const file = `${path}/toolbox.json`
    if (!this.exists(file)) return undefined
    let raw: string
    try {
      raw = await this.readFileText(file)
    } catch {
      return undefined
    }
    try {
      const decoded: unknown = JSON.parse(raw)
      if (typeof decoded !== 'object' || decoded === null) return undefined
      const record = decoded as Record<string, unknown>
      const bin = record.bin
      if (!Array.isArray(bin) || bin.some((item) => typeof item !== 'string')) return undefined
      const layoutVersion = typeof record.layoutVersion === 'number' ? record.layoutVersion : 0
      const prefix = typeof record.prefix === 'string' ? record.prefix : undefined
      return { bin: bin as string[], layoutVersion, ...(prefix === undefined ? {} : { prefix }) }
    } catch {
      return undefined
    }
  }

  /** 布局校验：`bin/*` 入口逐个存在且可执行（`exists` / `executable` 判据可注入） */
  async verifyLayout(path: string): Promise<{ ok: true; layout: ToolboxLayout } | { ok: false; detail: string }> {
    const layout = await this.readLayout(path)
    if (layout === undefined) return { ok: false, detail: `读不到 ${path}/toolbox.json（物化不完整）` }
    // `python3` 在早期 toolbox（已带解释器但 bin 清单还没登记）里可能不出现在 `layout.bin`；
    // 入口文件存在且可执行就够了（新镜像的 selfcheck 会保证清单也登记它）。
    const missing = REQUIRED_TOOLBOX_BIN.filter(
      (name) => !this.exists(`${path}/bin/${name}`) || (name !== 'python3' && !layout.bin.includes(name)),
    )
    if (missing.length > 0) return { ok: false, detail: `缺 toolbox 入口：${missing.join(', ')}（§5.3：helper / python 随 toolbox 走）` }
    const notExecutable = REQUIRED_TOOLBOX_BIN.filter((name) => !this.executable(`${path}/bin/${name}`))
    if (notExecutable.length > 0) return { ok: false, detail: `toolbox 入口不可执行：${notExecutable.join(', ')}（物化权限不完整）` }
    return { ok: true, layout }
  }

  async materialize(input: { ref: string; digest: string }): Promise<ToolboxBundleOutcome> {
    const target = this.pathFor(input.digest)
    if (this.exists(target)) {
      const verified = await this.verifyLayout(target)
      if (verified.ok) return { ok: true, digest: input.digest, path: target, layout: verified.layout, reused: true }
      // 半成品目录（上次物化中途崩了）：删掉重来，而不是在它上面继续 cp
      await rmSafe(target)
    }

    await mkdir(this.toolboxRoot, { recursive: true })
    const staging = `${target}.partial-${String(process.pid)}-${Date.now().toString(36)}-${String(stagingSequence++)}`
    await rmSafe(staging)
    await mkdir(staging, { recursive: true })

    const create = await this.runner(this.dockerBin, ['create', input.ref])
    if (create.spawnError !== undefined) {
      await rmSafe(staging)
      return { ok: false, reason: 'docker-unavailable', detail: create.spawnError, path: undefined }
    }
    const containerId = create.stdout.trim().split('\n').at(-1)?.trim() ?? ''
    if (create.code !== 0 || containerId === '') {
      await rmSafe(staging)
      return { ok: false, reason: 'create-failed', detail: create.stderr.trim().split('\n').at(-1) ?? `exit ${String(create.code)}`, path: undefined }
    }

    try {
      const copy = await this.runner(this.dockerBin, ['cp', `${containerId}:/opt/toolbox/.`, staging])
      if (copy.code !== 0 || copy.spawnError !== undefined) {
        await rmSafe(staging)
        return {
          ok: false,
          reason: copy.spawnError === undefined ? 'copy-failed' : 'docker-unavailable',
          detail: copy.spawnError ?? (copy.stderr.trim().split('\n').at(-1) ?? `exit ${String(copy.code)}`),
          path: undefined,
        }
      }
    } finally {
      const removed = await this.runner(this.dockerBin, ['rm', '--force', containerId])
      if (removed.code !== 0 && removed.spawnError === undefined) {
        // ⚠️ 只在日志里记（本文件不打印）；容器删不掉不是"物化失败"——目录已经拷好了。
        //    这里保留分支是为了让回归能断言"失败路径也不会漏删"。
      }
    }

    // ⚠️ 校验要在**改名前**做：坏目录绝不能以最终名出现（否则下一轮会当成"已物化"直接复用）
    const verified = await this.verifyLayout(staging)
    if (!verified.ok) {
      await rmSafe(staging)
      return { ok: false, reason: 'layout-invalid', detail: verified.detail, path: undefined }
    }
    await rmSafe(target)
    await rename(staging, target)
    // 只读：物化目录属于制品，不属于会话（容器以只读 bind 挂它）
    await chmodTreeReadOnly(target)
    return { ok: true, digest: input.digest, path: target, layout: verified.layout, reused: false }
  }
}

/** 列出现有物化目录（GC 用；只返回 `{hex}` 形态的目录名） */
export async function listMaterializedDigests(root: string): Promise<string[]> {
  if (!existsSync(root)) return []
  const entries = await readdir(root)
  const out: string[] = []
  for (const entry of entries) {
    if (!/^[0-9a-f]{64}$/u.test(entry)) continue
    const info = await stat(`${root}/${entry}`)
    if (!info.isDirectory()) continue
    out.push(entry)
  }
  return out
}

/** 把一棵树设成只读：目录 `0555`；普通文件保留可执行位（`0555` / `0444`）。
 *
 *  ⚠️ 不能把所有文件一律设成 `0444`：toolbox 里既有 `bin/*.mjs` helper 入口，也有
 *  `bin/python3` 这种需要直接执行的脚本 —— 去掉 x 位会让 git credential helper 与
 *  python 在容器里 "Permission denied"。符号链接本身不改（Linux 下权限看 target，
 *  且 target 在同一棵树里会被单独走到）。
 */
async function chmodTreeReadOnly(path: string): Promise<void> {
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const full = `${dir}/${entry.name}`
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        await walk(full)
        await chmod(full, 0o555).catch(() => undefined)
      } else {
        const info = await stat(full).catch(() => undefined)
        // 保留原来的可执行位：有任意 x 位 ⇒ 0555，否则 0444
        const mode = info !== undefined && (info.mode & 0o111) !== 0 ? 0o555 : 0o444
        await chmod(full, mode).catch(() => undefined)
      }
    }
  }
  await walk(path)
  await chmod(path, 0o555).catch(() => undefined)
}
