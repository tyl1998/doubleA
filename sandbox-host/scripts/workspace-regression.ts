#!/usr/bin/env node
/**
 * workspace-regression.ts —— P1-25d-1 / d-2「host workspace API + watcher / 冷备 / GC」的**无 Docker / 无 DB / 无 Redis**自证
 *
 * 跑法：`pnpm --filter @doubulea/sandbox-host workspace:regression`
 *      （根目录 `pnpm workspace:regression` 会同时跑 backend 与 host 两份）
 *      ⚠️ 改过 `shared/src` 要先 `pnpm build:shared`。
 *
 * 依据：设计稿 §8.1（字节 / 版本 / 元数据归属）、§8.2（read/write/edit/list/stat/zip/archive/preview/
 *      配额快照）、§8.3（host 是当前 version 的权威；CAS 冲突显式暴露）；实施计划 P1-25d-1 / P1-25d-2。
 *
 * 分组：
 *   A 契约         契约版本 / 路径与 conversationId 闸门 / preview 恰好一个来源 / 冲突允许 null
 *   B 路径与 CAS   temp 目录上的 read/write/edit：新建、覆盖、旧基线、内容版本、依赖路径拒绝、
 *                  `..` / 符号链接逃逸
 *   C 枚举 / 配额  list 单层/递归/截断/隐藏/临时文件/依赖目录/符号链接；quota 单会话与跨会话
 *   D 字节出口     archive 内容寻址去重、preview（path/hash）、zip 条目与目录排除、raw 上限
 *   E 真 HTTP      签名调用 read/write/edit/list/stat/archive/quota + flush/backup/restore/gc；raw preview/zip；
 *                  未签名 401、契约偏斜 400、未配置 workspace 501
 *   F watcher      首轮基线 / created·updated·deleted / 回调失败重试 / 依赖目录排除
 *   G 冷备         去抖 / 内容寻址去重 / 失败保留重试 / backup·restore 计划
 *   H GC           本地 + .blobs + S3 清理与回执 / 未配置 S3 的失败回执
 */

import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer as createTcpServer } from 'node:net'
import { createHmac } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  HOST_API_CONTRACT_VERSION,
  HOST_API_ROUTES,
  HOST_WORKSPACE_RAW_HEADERS,
  canonicalHostRequest,
  hostEnvelopeHeaders,
  hostWorkspaceConversationIdSchema,
  hostWorkspaceEditRequestSchema,
  hostWorkspacePathSchema,
  hostWorkspacePreviewRequestSchema,
  hostWorkspaceWriteResultSchema,
  hostWorkspaceRootRequestSchema,
  hostWorkspaceWriteBytesRequestSchema,
  hostWorkspaceDeleteRequestSchema,
  hostWorkspaceMoveRequestSchema,
  hostSkillProbeRequestSchema,
  hostSkillApplyRequestSchema,
  workspaceColdKey,
  type HostWorkspaceWatcherBatch,
} from '@doubulea/shared'

import { parseHostConfig } from '../src/config.js'
import { createHostServer } from '../src/server.js'
import { WorkspaceError } from '../src/workspace/service.js'
import { WorkspaceService } from '../src/workspace/service.js'
import { WorkspaceBackup } from '../src/workspace/backup.js'
import { WorkspaceGc } from '../src/workspace/gc.js'
import { WorkspaceWatcher } from '../src/workspace/watcher.js'
import { putWorkspaceBlob, readWorkspaceBlob } from '../src/workspace/blobs.js'
import { WorkspacePathError } from '../src/workspace/paths.js'
import { sha256Hex, workspaceVersionOf } from '../src/workspace/version.js'

let passed = 0
let failed = 0
const failures: string[] = []

function check(name: string, ok: boolean, detail?: unknown): void {
  if (ok) {
    passed += 1
    return
  }
  failed += 1
  const text = `${name}${detail === undefined ? '' : ` —— ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`
  failures.push(text)
  console.log(`  ✗ ${text}`)
}

function eq(actual: unknown, expected: unknown, name: string): void {
  check(name, Object.is(actual, expected), { actual, expected })
}

function section(title: string): void {
  console.log(`\n── ${title} ──`)
}

/** 取一个空闲端口（host 配置的 PORT 不允许 0） */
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

async function expectError(label: string, promise: Promise<unknown>, status: number, reason: string): Promise<void> {
  try {
    await promise
    check(label, false, '没有抛错')
  } catch (error) {
    check(
      label,
      (error instanceof WorkspaceError || error instanceof WorkspacePathError) && error.status === status && error.reason === reason,
      error instanceof Error ? `${String((error as WorkspaceError).status)}/${(error as WorkspaceError).reason}` : String(error),
    )
  }
}

function serviceWith(
  root: string,
  overrides: Partial<ConstructorParameters<typeof WorkspaceService>[0]['limits']> = {},
  extras: { backup?: WorkspaceBackup; gc?: WorkspaceGc } = {},
): WorkspaceService {
  return new WorkspaceService({
    root,
    ...extras,
    limits: {
      bodyMaxBytes: 1_048_576,
      rawMaxBytes: 1_048_576,
      zipMaxFiles: 50,
      zipMaxBytes: 8 * 1_048_576,
      listMaxEntries: 100,
      ...overrides,
    },
  })
}

/** 内存对象存储（回归不连 MinIO）：逐条核对上传 / 去重 / 删除回执 */
class MemoryStore {
  readonly objects = new Map<string, Buffer>()
  failKey: string | undefined
  async stat(key: string): Promise<boolean> {
    return this.objects.has(key)
  }
  async put(key: string, data: Buffer): Promise<void> {
    if (this.failKey === key) throw new Error('injected put failure')
    this.objects.set(key, Buffer.from(data))
  }
  async get(key: string): Promise<Buffer | null> {
    return this.objects.get(key) ?? null
  }
  async list(prefix: string): Promise<string[]> {
    return [...this.objects.keys()].filter((key) => key.startsWith(prefix))
  }
  async remove(keys: readonly string[]): Promise<{ removed: number; failed: number }> {
    let removed = 0
    for (const key of keys) {
      if (this.objects.delete(key)) removed += 1
    }
    return { removed, failed: 0 }
  }
}

async function main(): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), 'host-workspace-'))
  try {
    // ═════════════════════════════ A 契约 ═════════════════════════════
    section('A 契约（版本 / 路径闸门 / 结果形状）')
    {
      check('A1 契约版本是 8（f-1 制品 GC）', HOST_API_CONTRACT_VERSION === 8, HOST_API_CONTRACT_VERSION)
      check(
        'A2 新增 edit/zip/archive/preview 路由',
        ['workspaceEdit', 'workspaceZip', 'workspaceArchive', 'workspacePreview'].every((key) => key in HOST_API_ROUTES),
      )
      check('A3 flush 仍是契约路径（d-2 落地）', HOST_API_ROUTES.workspaceFlush === '/host/workspace/flush')
      eq(hostWorkspaceConversationIdSchema.safeParse('c-1').success, true, 'A4 合法 conversationId')
      eq(hostWorkspaceConversationIdSchema.safeParse('../x').success, false, 'A5 conversationId 含 `/` / `..` ⇒ 拒')
      eq(hostWorkspaceConversationIdSchema.safeParse('.blobs').success, false, 'A5b conversationId 点开头（会落进 .blobs）⇒ 拒')
      eq(hostWorkspacePathSchema.safeParse({ contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'c', path: '/abs' }).success, false, 'A6 绝对路径 ⇒ 拒')
      eq(hostWorkspacePathSchema.safeParse({ contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'c', path: 'a/../b' }).success, false, 'A7 `..` 段 ⇒ 拒')
      eq(
        hostWorkspacePathSchema.safeParse({ contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'c', path: 'a\\b' }).success,
        true,
        'A8 反斜杠归一化后仍是合法相对路径',
      )
      eq(
        hostWorkspacePreviewRequestSchema.safeParse({ contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'c' }).success,
        false,
        'A9 preview 两个来源都不给 ⇒ 拒',
      )
      eq(
        hostWorkspacePreviewRequestSchema.safeParse({ contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'c', path: 'a', hash: 'a'.repeat(64) }).success,
        false,
        'A10 preview 两个来源都给 ⇒ 拒',
      )
      eq(
        hostWorkspaceWriteResultSchema.safeParse({ outcome: 'conflict', currentVersion: null }).success,
        true,
        'A11 CAS 冲突允许 currentVersion=null（新建却给了基线）',
      )
      eq(hostWorkspaceEditRequestSchema.safeParse({ contractVersion: 4, conversationId: 'c', path: 'a', baseVersion: 'v', edits: [] }).success, false, 'A12 旧契约版本 / 空 edits ⇒ 拒')
      check(
        'A13 d-3 新增 root / write-bytes / delete / move / skills 路由',
        [
          'workspaceRoot',
          'workspaceWriteBytes',
          'workspaceDelete',
          'workspaceMove',
          'skillsProbe',
          'skillsApply',
        ].every((key) => key in HOST_API_ROUTES),
      )
      eq(
        hostWorkspaceRootRequestSchema.safeParse({ contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'c', kind: 'skill' }).success,
        true,
        'A14 root 接受 workspace / skill 两种根',
      )
      eq(
        hostWorkspaceWriteBytesRequestSchema.safeParse({ contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'c', path: 'a.png', contentBase64: 'AA==', baseVersion: null }).success,
        true,
        'A15 write-bytes 接受 base64 + null 基线',
      )
      eq(
        hostWorkspaceDeleteRequestSchema.safeParse({ contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'c', path: 'dir', recursive: true }).success,
        true,
        'A16 delete 允许 recursive',
      )
      eq(
        hostWorkspaceMoveRequestSchema.safeParse({ contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'c', from: 'a', to: '../b' }).success,
        false,
        'A17 move 目标逃逸 ⇒ 拒',
      )
      eq(
        hostSkillProbeRequestSchema.safeParse({ contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'c', paths: ['', 'current'] }).success,
        true,
        'A18 skill probe 允许根路径（空串）',
      )
      eq(
        hostSkillApplyRequestSchema.safeParse({ contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'c', operations: [{ op: 'symlink', path: 'current/a', target: '../v1/a' }] }).success,
        true,
        'A19 skill apply 接受 symlink 操作',
      )
    }

    // ═════════════════════════════ B 路径与 CAS ═════════════════════════════
    section('B 路径与 CAS（read / write / edit）')
    const service = serviceWith(base)
    const cid = 'conv-cas'
    let firstVersion = ''
    {
      const created = await service.write({ conversationId: cid, path: 'src/app.ts', content: 'const a = 1\n', baseVersion: null })
      check('B1 新建（baseVersion=null）', created.outcome === 'ok', created)
      if (created.outcome === 'ok') {
        firstVersion = created.version
        check('B2 版本是内容哈希', created.version === workspaceVersionOf(Buffer.from('const a = 1\n')) && created.archivedHash === null)
        check('B3 MIME 按扩展名', created.mime === 'text/typescript', created.mime)
      }
      const read = await service.read({ conversationId: cid, path: 'src/app.ts' })
      eq(read.content, 'const a = 1\n', 'B4 读回内容')
      eq(read.version, firstVersion, 'B5 读回版本 = 写版本')
      eq(read.size, Buffer.byteLength('const a = 1\n'), 'B6 size = 字节数')
      eq(read.binary, false, 'B7 文本 binary=false')

      const duplicate = await service.write({ conversationId: cid, path: 'src/app.ts', content: 'x', baseVersion: null })
      eq(duplicate.outcome, 'conflict', 'B8 已存在却按"新建"写 ⇒ conflict')
      if (duplicate.outcome === 'conflict') eq(duplicate.currentVersion, firstVersion, 'B9 冲突回当前版本')

      const stale = await service.write({ conversationId: cid, path: 'src/app.ts', content: 'x', baseVersion: 'sha256:stale' })
      eq(stale.outcome, 'conflict', 'B10 旧基线 ⇒ conflict')

      const updated = await service.write({ conversationId: cid, path: 'src/app.ts', content: 'const a = 2\n', baseVersion: firstVersion })
      check('B11 正确基线覆盖', updated.outcome === 'ok', updated)
      if (updated.outcome === 'ok') {
        eq(updated.archivedHash, sha256Hex(Buffer.from('const a = 1\n')), 'B12 覆盖前旧字节已归档（hash）')
        eq(updated.archivedVersion, firstVersion, 'B13 归档版本 = 旧版本')
        const blob = await readFile(join(base, '.blobs', cid, updated.archivedHash ?? ''), 'utf8')
        eq(blob, 'const a = 1\n', 'B14 `.blobs` 里是旧整份字节')
      }

      const edited = await service.edit({
        conversationId: cid,
        path: 'src/app.ts',
        baseVersion: updated.outcome === 'ok' ? updated.version : '',
        edits: [
          { oldText: 'const a = 2', newText: 'const a = 3' },
          { oldText: '\n', newText: '\n// tail\n' },
        ],
      })
      check('B15 原子多改', edited.outcome === 'ok', edited)
      if (edited.outcome === 'ok') {
        eq((await readFile(join(base, cid, 'src/app.ts'), 'utf8')), 'const a = 3\n// tail\n', 'B16 多改落盘')
      }

      const staleEdit = await service.edit({ conversationId: cid, path: 'src/app.ts', baseVersion: firstVersion, edits: [{ oldText: '3', newText: '4' }] })
      eq(staleEdit.outcome, 'conflict', 'B17 编辑旧基线 ⇒ conflict')

      const missingOld = await service.edit({ conversationId: cid, path: 'src/app.ts', baseVersion: (await service.read({ conversationId: cid, path: 'src/app.ts' })).version, edits: [{ oldText: 'zzz', newText: 'q' }] })
      check('B18 找不到 oldText ⇒ invalid（不是 conflict）', missingOld.outcome === 'invalid', missingOld)

      const multi = await service.edit({ conversationId: cid, path: 'src/app.ts', baseVersion: (await service.read({ conversationId: cid, path: 'src/app.ts' })).version, edits: [{ oldText: '\n', newText: '\n' }] })
      check('B19 oldText=newText / 多处匹配 ⇒ invalid', multi.outcome === 'invalid', multi)

      await expectError('B20 依赖目录路径拒绝中介写', service.write({ conversationId: cid, path: 'node_modules/x.js', content: 'x', baseVersion: null }), 403, 'dependency-path')
      await expectError('B21 临时前缀路径拒绝', service.write({ conversationId: cid, path: '.workspace-tmp-x', content: 'x', baseVersion: null }), 403, 'reserved-path')
      await expectError('B22 `..` 路径 ⇒ 400', service.read({ conversationId: cid, path: 'a/../b' }), 400, 'invalid-path')
      await expectError('B23 读不存在 ⇒ 404', service.read({ conversationId: cid, path: 'nope.txt' }), 404, 'not-found')

      const outside = join(base, 'outside.txt')
      await writeFile(outside, 'secret')
      await mkdir(join(base, cid, 'links'), { recursive: true })
      await symlink(outside, join(base, cid, 'links', 'escape.txt'))
      await expectError('B24 符号链接逃逸 ⇒ 403', service.read({ conversationId: cid, path: 'links/escape.txt' }), 403, 'path-escape')
    }

    // ═════════════════════════════ C 枚举 / 配额 ═════════════════════════════
    section('C 枚举 / 配额')
    {
      await service.write({ conversationId: cid, path: 'README.md', content: '# hi\n', baseVersion: null })
      await service.write({ conversationId: cid, path: 'dir/a.txt', content: 'a', baseVersion: null })
      await service.write({ conversationId: cid, path: 'dir/sub/b.txt', content: 'bb', baseVersion: null })
      await writeFile(join(base, cid, '.hidden'), 'h')
      await writeFile(join(base, cid, '.workspace-tmp-x'), 'tmp')
      await mkdir(join(base, cid, 'node_modules', 'pkg'), { recursive: true })
      await writeFile(join(base, cid, 'node_modules', 'pkg', 'index.js'), 'dep')

      const shallow = await service.list({ conversationId: cid })
      const shallowPaths = shallow.entries.map((entry) => entry.path)
      check('C1 单层列举只含根条目', shallowPaths.includes('README.md') && shallowPaths.includes('dir') && !shallowPaths.includes('dir/a.txt'), shallowPaths)
      check('C2 单层含隐藏文件', shallow.entries.some((entry) => entry.path === '.hidden' && entry.hidden), shallow.entries)
      check('C3 临时文件被排除', !shallowPaths.some((path) => path.startsWith('.workspace-tmp-')), shallowPaths)
      check('C4 依赖目录被排除', !shallowPaths.includes('node_modules'), shallowPaths)
      check('C5 符号链接登记但不跟随', shallow.entries.some((entry) => entry.path === 'links' && entry.kind === 'dir'), shallow.entries)

      const recursive = await service.list({ conversationId: cid, recursive: true, includeVersions: true })
      const recursivePaths = recursive.entries.map((entry) => entry.path)
      check('C6 递归枚举含子孙', recursivePaths.includes('dir/sub/b.txt') && recursivePaths.includes('README.md'), recursivePaths)
      check('C7 递归仍排除依赖 / 临时', !recursivePaths.some((path) => path.startsWith('node_modules/') || path.startsWith('.workspace-tmp-')), recursivePaths)
      check('C8 includeVersions 给文件版本', recursive.entries.find((entry) => entry.path === 'README.md')?.version === workspaceVersionOf(Buffer.from('# hi\n')))
      check('C9 符号链接登记但不跟随（不产生根外内容）', recursivePaths.includes('links/escape.txt') && recursive.entries.find((entry) => entry.path === 'links/escape.txt')?.kind === 'symlink', recursivePaths)

      const limited = await service.list({ conversationId: cid, recursive: true, maxEntries: 2 })
      eq(limited.entries.length, 2, 'C10 maxEntries 截断条数')
      eq(limited.truncated, true, 'C11 截断标记')

      const quota = await service.quota({ conversationId: cid })
      check('C12 单会话配额：源码文件数 / 字节 / 归档数', quota.files === 5 && quota.bytes > 0 && quota.archivedFiles >= 1, quota)
      eq(quota.rows, quota.files + quota.archivedFiles, 'C13 rows = 活文件 + 归档对象')
      eq(quota.conversations, 1, 'C14 单会话 conversations=1')

      await service.write({ conversationId: 'conv-other', path: 'x.txt', content: 'x', baseVersion: null })
      const all = await service.quota({})
      eq(all.conversations, 2, 'C15 跨会话扫描覆盖两个会话')
      eq(all.files, quota.files + 1, 'C16 跨会话 files 累加')
    }

    // ═════════════════════════════ D 字节出口 ═════════════════════════════
    section('D 字节出口（archive / preview / zip / raw 上限）')
    {
      const archiveFirst = await service.archive({ conversationId: cid, path: 'README.md' })
      check('D1 显式归档返回 hash/version', archiveFirst.hash === sha256Hex(Buffer.from('# hi\n')) && archiveFirst.version === workspaceVersionOf(Buffer.from('# hi\n')), archiveFirst)
      eq(archiveFirst.created, true, 'D2 首次归档 ⇒ created=true')
      const archive = await service.archive({ conversationId: cid, path: 'README.md' })
      eq(archive.created, false, 'D2b 相同内容已在历史存储 ⇒ created=false（内容寻址去重）')

      const preview = await service.preview({ conversationId: cid, path: 'README.md' })
      eq(preview.body.toString('utf8'), '# hi\n', 'D3 preview(path) 原始字节')
      eq(preview.contentType, 'text/markdown', 'D4 preview 按扩展名给 MIME')
      eq(preview.binary, false, 'D5 preview 文本 binary=false')

      const archivedPreview = await service.preview({ conversationId: cid, hash: archive.hash })
      check('D6 preview(hash) 取回历史字节', archivedPreview.body.equals(preview.body), { archived: archivedPreview.body.toString('utf8'), current: preview.body.toString('utf8') })
      eq(archivedPreview.contentType, 'application/octet-stream', 'D7 历史字节 MIME 保守为 octet-stream')

      await writeFile(join(base, cid, 'bin.dat'), Buffer.from([0x50, 0x4b, 0x00, 0x62]))
      await expectError('D8 二进制 read ⇒ 415', service.read({ conversationId: cid, path: 'bin.dat' }), 415, 'binary-file')
      const binaryPreview = await service.preview({ conversationId: cid, path: 'bin.dat' })
      eq(binaryPreview.binary, true, 'D9 binary preview 嗅探为 true')
      const binaryStat = await service.stat({ conversationId: cid, path: 'bin.dat' })
      check('D10 stat 给 binary + version', binaryStat.binary === true && binaryStat.version === workspaceVersionOf(Buffer.from([0x50, 0x4b, 0x00, 0x62])), binaryStat)

      const zipped = await service.zip({ conversationId: cid, path: 'dir' })
      check('D11 zip 落盘名按目录名', zipped.fileName === 'dir.zip', zipped.fileName)
      eq(zipped.entries, 2, 'D12 zip 条目数（排除依赖 / 临时）')
      eq(zipped.body.subarray(0, 4).toString('hex'), '504b0304', 'D13 zip 本地文件头')
      check('D14 zip 含子孙文件名', zipped.body.includes(Buffer.from('dir/sub/b.txt')) && zipped.body.includes(Buffer.from('dir/a.txt')))
      check('D15 zip 中央目录 + EOCD', zipped.body.includes(Buffer.from([0x50, 0x4b, 0x01, 0x02])) && zipped.body.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06])))

      const small = serviceWith(base, { rawMaxBytes: 4, zipMaxFiles: 1 })
      await expectError('D16 preview 超 raw 上限 ⇒ 413', small.preview({ conversationId: cid, path: 'README.md' }), 413, 'file-too-large')
      await expectError('D17 zip 超文件数 ⇒ 413', small.zip({ conversationId: cid, path: 'dir' }), 413, 'zip-too-many-files')

      await expectError('D18 非法 conversationId（直连 host）⇒ 403', service.list({ conversationId: '../x' }), 403, 'invalid-conversation-id')
    }

    // ═════════════════════════════ E 真 HTTP ═════════════════════════════
    section('E 真 HTTP（签名 / raw 响应 / 501 边界）')
    {
      const httpRoot = join(base, 'http-root')
      const configResult = parseHostConfig(
        {
          SANDBOX_HOST_PORT: String(await freePort()),
          SANDBOX_HOST_BIND: '127.0.0.1',
          SANDBOX_HOST_ADVERTISE_HOST: '127.0.0.1',
          SANDBOX_HOST_SIGNING_KEY: 'workspace-secret',
          SANDBOX_HOST_STATE_ROOT: join(base, 'state'),
          SANDBOX_HOST_WORKSPACE_ROOT: httpRoot,
          SANDBOX_HOST_WORKSPACE_LIST_MAX_ENTRIES: '10',
        },
        { hostname: 'node-workspace', pid: 1, platform: 'linux', arch: 'amd64' },
      )
      if (!configResult.ok) {
        check('E0 配置可解析', false, configResult.issues)
        return
      }
      check('E0b 配置读入 workspace root', configResult.config.workspace.root === httpRoot && configResult.config.workspace.listMaxEntries === 10)
      const eStore = new MemoryStore()
      const eBackup = new WorkspaceBackup({ root: httpRoot, store: eStore, debounceMs: 60_000 })
      const eGc = new WorkspaceGc({ root: httpRoot, store: eStore })
      const ws = serviceWith(httpRoot, { listMaxEntries: 10 }, { backup: eBackup, gc: eGc })
      const server = createHostServer({
        config: configResult.config,
        version: 'test',
        workspace: ws,
      })
      const address = await server.listen()
      const port = address.port

      const sign = (method: 'GET' | 'POST', path: string, body: string, nonce: string): Record<string, string> => {
        const timestamp = Date.now()
        const signature = createHmac('sha256', 'workspace-secret')
          .update(canonicalHostRequest({ method, path, timestamp: String(timestamp), nonce, requestId: `r-${nonce}`, body }))
          .digest('hex')
        return hostEnvelopeHeaders({ hostId: configResult.config.hostId, timestamp, nonce, requestId: `r-${nonce}`, signature })
      }

      const call = async (route: string, payload: unknown, nonce: string, signed = true): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> => {
        const text = JSON.stringify(payload)
        return await new Promise((resolve, reject) => {
          const req = httpRequest(
            {
              host: '127.0.0.1',
              port,
              path: route,
              method: 'POST',
              headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)), ...(signed ? sign('POST', route, text, nonce) : {}) },
            },
            (res) => {
              const chunks: Buffer[] = []
              res.on('data', (chunk: Buffer) => chunks.push(chunk))
              res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
            },
          )
          req.on('error', (error) => reject(new Error(`${route}: ${error.message}`)))
          req.end(text)
        })
      }

      try {
        const created = await call(HOST_API_ROUTES.workspaceWrite, { contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'http-c', path: 'a.txt', content: 'one', baseVersion: null }, 'w1')
        eq(created.status, 200, 'E1 write 200')
        const createdBody = JSON.parse(created.body.toString('utf8')) as { ok: boolean; data: { outcome: string; version: string } }
        eq(createdBody.data.outcome, 'ok', 'E2 write outcome=ok')

        const read = await call(HOST_API_ROUTES.workspaceRead, { contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'http-c', path: 'a.txt' }, 'r1')
        const readBody = JSON.parse(read.body.toString('utf8')) as { ok: boolean; data: { content: string; version: string } }
        eq(readBody.data.content, 'one', 'E3 read 内容')
        eq(readBody.data.version, workspaceVersionOf(Buffer.from('one')), 'E4 read 版本')

        const edit = await call(
          HOST_API_ROUTES.workspaceEdit,
          { contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'http-c', path: 'a.txt', baseVersion: readBody.data.version, edits: [{ oldText: 'one', newText: 'two' }] },
          'e1',
        )
        const editBody = JSON.parse(edit.body.toString('utf8')) as { data: { outcome: string } }
        eq(editBody.data.outcome, 'ok', 'E5 edit 200/ok')

        const list = await call(HOST_API_ROUTES.workspaceList, { contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'http-c', recursive: true }, 'l1')
        const listBody = JSON.parse(list.body.toString('utf8')) as { data: { entries: { path: string }[] } }
        check('E6 list 200 且含 a.txt', listBody.data.entries.some((entry) => entry.path === 'a.txt'), listBody)

        const stat = await call(HOST_API_ROUTES.workspaceStat, { contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'http-c', path: 'a.txt' }, 's1')
        eq(stat.status, 200, 'E7 stat 200')

        const archive = await call(HOST_API_ROUTES.workspaceArchive, { contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'http-c', path: 'a.txt' }, 'a1')
        const archiveBody = JSON.parse(archive.body.toString('utf8')) as { data: { hash: string } }
        eq(archive.status, 200, 'E8 archive 200')

        const preview = await call(HOST_API_ROUTES.workspacePreview, { contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'http-c', hash: archiveBody.data.hash }, 'p1')
        eq(preview.status, 200, 'E9 preview 200')
        eq(preview.headers['content-type'], 'application/octet-stream', 'E10 preview content-type')
        eq(preview.headers[HOST_WORKSPACE_RAW_HEADERS.version], `sha256:${archiveBody.data.hash}`, 'E11 preview 版本头')
        eq(preview.body.toString('utf8'), 'two', 'E12 preview 历史字节')

        const zipped = await call(HOST_API_ROUTES.workspaceZip, { contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'http-c' }, 'z1')
        eq(zipped.status, 200, 'E13 zip 200')
        eq(zipped.headers['content-type'], 'application/zip', 'E14 zip content-type')
        check('E15 zip 文件名头（URL 编码）', typeof zipped.headers[HOST_WORKSPACE_RAW_HEADERS.fileName] === 'string')
        eq(zipped.body.subarray(0, 4).toString('hex'), '504b0304', 'E16 zip magic')

        const quota = await call(HOST_API_ROUTES.workspaceQuota, { contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'http-c' }, 'q1')
        const quotaBody = JSON.parse(quota.body.toString('utf8')) as { data: { files: number; rows: number } }
        check('E17 quota 200 且 files≥1', quota.status === 200 && quotaBody.data.files >= 1 && quotaBody.data.rows >= quotaBody.data.files, quotaBody)

        const unsigned = await call(HOST_API_ROUTES.workspaceRead, { contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'http-c', path: 'a.txt' }, 'u1', false)
        eq(unsigned.status, 401, 'E18 未签名 ⇒ 401')

        const skew = await call(HOST_API_ROUTES.workspaceRead, { contractVersion: 4, conversationId: 'http-c', path: 'a.txt' }, 'k1')
        eq(skew.status, 400, 'E19 旧契约版本 ⇒ 400')

        const flush = await call(HOST_API_ROUTES.workspaceFlush, { contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'http-c' }, 'f1')
        eq(flush.status, 200, 'E20 flush 200（d-2）')
        const flushBody = JSON.parse(flush.body.toString('utf8')) as { data: { uploaded: number; skipped: number } }
        check('E20b flush 上传了冷备对象', flushBody.data.uploaded + flushBody.data.skipped >= 1, flushBody.data)

        const archiveHash = archiveBody.data.hash
        const backup = await call(
          HOST_API_ROUTES.workspaceBackup,
          { contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'http-c', items: [{ hash: archiveHash, key: workspaceColdKey('http-c', archiveHash) }] },
          'b1',
        )
        eq(backup.status, 200, 'E20c backup 200')
        const backupBody = JSON.parse(backup.body.toString('utf8')) as { data: { uploaded: number; skipped: number; failed: number } }
        check('E20d backup 幂等（existing）且无失败', backupBody.data.failed === 0 && backupBody.data.uploaded + backupBody.data.skipped === 1, backupBody.data)

        const restore = await call(
          HOST_API_ROUTES.workspaceRestore,
          { contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'http-c', items: [{ path: 'a.txt', hash: archiveHash }] },
          'rs1',
        )
        eq(restore.status, 200, 'E20e restore 200')
        const restoredBody = JSON.parse(restore.body.toString('utf8')) as { data: { restored: number } }
        eq(restoredBody.data.restored, 1, 'E20f restore 写回 1 个文件')

        const gc = await call(
          HOST_API_ROUTES.workspaceGc,
          { contractVersion: HOST_API_CONTRACT_VERSION, conversations: [{ conversationId: 'http-gc' }] },
          'gc1',
        )
        eq(gc.status, 200, 'E20g gc 200')
        const gcBody = JSON.parse(gc.body.toString('utf8')) as { data: { failed: number; items: { conversationId: string; failed: boolean }[] } }
        check('E20h gc 回执（不存在的目录也幂等）', gcBody.data.failed === 0 && gcBody.data.items[0]?.conversationId === 'http-gc', gcBody.data)
      } finally {
        await server.close()
      }

      const bareConfig = { ...configResult.config, port: await freePort() }
      const bare = createHostServer({ config: bareConfig, version: 'test' })
      const bareAddress = await bare.listen()
      try {
        const barePort = bareAddress.port
        const payload = JSON.stringify({ contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'c', path: 'a' })
        const status = await new Promise<number>((resolve, reject) => {
          const sig = sign('POST', HOST_API_ROUTES.workspaceRead, payload, 'bare')
          const req = httpRequest(
            { host: '127.0.0.1', port: barePort, path: HOST_API_ROUTES.workspaceRead, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)), ...sig } },
            (res) => resolve(res.statusCode ?? 0),
          )
          req.on('error', (error) => reject(new Error(`bare: ${error.message}`)))
          req.end(payload)
        })
        eq(status, 501, 'E21 未配置 workspace 服务 ⇒ 501（不是 500）')
      } finally {
        await bare.close()
      }

      const tinyConfig = { ...bareConfig, port: await freePort(), workspace: { ...bareConfig.workspace, bodyMaxBytes: 16 } }
      const tiny = createHostServer({ config: tinyConfig, version: 'test' })
      const tinyAddress = await tiny.listen()
      try {
        const payload = JSON.stringify({ contractVersion: HOST_API_CONTRACT_VERSION, conversationId: 'c', path: 'a'.repeat(100) })
        const result = await new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
          const sig = sign('POST', HOST_API_ROUTES.workspaceRead, payload, 'tiny')
          const req = httpRequest(
            { host: '127.0.0.1', port: tinyAddress.port, path: HOST_API_ROUTES.workspaceRead, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)), ...sig } },
            (res) => {
              const chunks: Buffer[] = []
              res.on('data', (chunk: Buffer) => chunks.push(chunk))
              res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }))
            },
          )
          req.on('error', (error) => reject(new Error(`tiny: ${error.message}`)))
          req.end(payload)
        })
        const parsed = JSON.parse(result.body.toString('utf8')) as { error?: { reason?: string } }
        check('E22 请求体超 workspace 上限 ⇒ 413（不是 500）', result.status === 413 && parsed.error?.reason === 'body-too-large', { status: result.status, body: parsed })
      } finally {
        await tiny.close()
      }
    }

    // ═════════════════════════════ F watcher（回调 / 基线 / 重试） ═════════════════════════════
    section('F watcher（基线 / created·updated·deleted / 失败重试 / 依赖排除）')
    {
      const root = join(base, 'watch-root')
      const conv = join(root, 'conv-1')
      await mkdir(join(conv, 'node_modules', 'pkg'), { recursive: true })
      await writeFile(join(conv, 'a.txt'), 'one')
      await writeFile(join(conv, 'node_modules', 'pkg', 'index.js'), 'dep')
      const delivered: HostWorkspaceWatcherBatch[] = []
      let ok = true
      const watcher = new WorkspaceWatcher({
        root,
        intervalMs: 0,
        hostId: 'host-w',
        deliver: async (batch) => {
          if (!ok) return { ok: false, status: 503, message: 'injected' }
          delivered.push(batch)
          return { ok: true, status: 200 }
        },
      })
      const baseline = await watcher.scanOnce()
      eq(baseline.changed, 0, 'F1 首轮基线不产生事件')
      eq(delivered.length, 0, 'F2 首轮不回调')

      await writeFile(join(conv, 'a.txt'), 'one-2')
      await writeFile(join(conv, 'b.txt'), 'two')
      const changed = await watcher.scanOnce()
      eq(changed.changed, 2, 'F3 一个 update + 一个 create')
      eq(delivered.length, 1, 'F4 回调一批')
      const eventMap = new Map(delivered[0]?.events.map((event) => [event.path, event.type]))
      eq(eventMap.get('a.txt'), 'updated', 'F5 a.txt=updated')
      eq(eventMap.get('b.txt'), 'created', 'F6 b.txt=created')
      check('F7 依赖目录不进 watcher', !eventMap.has('node_modules/pkg/index.js') && changed.conversations === 1, [...eventMap.keys()])
      const bHash = delivered[0]?.events.find((event) => event.path === 'b.txt')?.hash
      check('F8 新内容已落 .blobs', bHash !== undefined && (await readWorkspaceBlob(root, 'conv-1', bHash))?.toString('utf8') === 'two', bHash)

      await rm(join(conv, 'b.txt'))
      await watcher.scanOnce()
      eq(delivered[1]?.events[0]?.type, 'deleted', 'F9 删除事件')

      ok = false
      await writeFile(join(conv, 'c.txt'), 'three')
      await watcher.scanOnce()
      eq(delivered.length, 2, 'F10 回调失败不丢（未计入成功）')
      ok = true
      await watcher.scanOnce()
      eq(delivered[2]?.events[0]?.path, 'c.txt', 'F11 下一拍重试成功')
      watcher.forget('conv-1')
      eq(watcher.watchedCount(), 0, 'F12 forget 清快照')
    }

    // ═════════════════════════════ G 冷备（去抖 / flush / 计划 / 恢复） ═════════════════════════════
    section('G 冷备（内容寻址去重 / flush 失败保留 / backup·restore 计划）')
    {
      const root = join(base, 'backup-root')
      const conv = 'bk-1'
      await mkdir(join(root, conv), { recursive: true })
      const store = new MemoryStore()
      const backup = new WorkspaceBackup({ root, store, debounceMs: 60_000 })
      const one = Buffer.from('one')
      const oneHash = sha256Hex(one)
      await putWorkspaceBlob(root, conv, oneHash, one)
      backup.schedule(conv, oneHash, one)
      eq(backup.pendingCount(conv), 1, 'G1 排队 1 条')
      const first = await backup.flush(conv)
      eq(first.uploaded, 1, 'G2 flush 上传 1')
      eq(backup.pendingCount(conv), 0, 'G3 flush 后队列空')
      backup.schedule(conv, oneHash, one)
      eq(backup.pendingCount(conv), 0, 'G4 同内容不重复排队')

      const two = Buffer.from('two')
      const twoHash = sha256Hex(two)
      await putWorkspaceBlob(root, conv, twoHash, two)
      store.failKey = workspaceColdKey(conv, twoHash)
      backup.schedule(conv, twoHash, two)
      const failed = await backup.flush(conv)
      check('G5 上传失败：failed=1 且留在队列', failed.failed === 1 && failed.pending === 1, failed)
      store.failKey = undefined
      const retried = await backup.flush(conv)
      eq(retried.uploaded, 1, 'G6 下一轮重试成功')

      const wrong = await backup.uploadPlan({ contractVersion: HOST_API_CONTRACT_VERSION, conversationId: conv, items: [{ hash: oneHash, key: 'workspaces/other/blobs/x' }] })
      eq(wrong.items[0]?.status, 'failed', 'G7 计划里换前缀 ⇒ failed')
      const missing = await backup.uploadPlan({ contractVersion: HOST_API_CONTRACT_VERSION, conversationId: conv, items: [{ hash: sha256Hex(Buffer.from('none')), key: workspaceColdKey(conv, sha256Hex(Buffer.from('none'))) }] })
      eq(missing.items[0]?.status, 'missing', 'G8 本地无字节 ⇒ missing')

      store.objects.set(workspaceColdKey(conv, oneHash), Buffer.from('restored-one'))
      const restore = await backup.restorePlan({ contractVersion: HOST_API_CONTRACT_VERSION, conversationId: conv, items: [{ path: 'restored.txt', hash: oneHash }] })
      eq(restore.restored, 1, 'G9 恢复 1 个文件')
      eq((await readFile(join(root, conv, 'restored.txt'))).toString('utf8'), 'restored-one', 'G10 恢复内容来自 S3')
      const missingRestore = await backup.restorePlan({ contractVersion: HOST_API_CONTRACT_VERSION, conversationId: conv, items: [{ path: 'x.txt', hash: sha256Hex(Buffer.from('absent')) }] })
      eq(missingRestore.missing, 1, 'G11 远端缺对象 ⇒ missing')
    }

    // ═════════════════════════════ H GC（本地 + .blobs + S3 回执 / 幂等） ═════════════════════════════
    section('H GC（清理计划 + 回执）')
    {
      const root = join(base, 'gc-root')
      const conv = 'gc-1'
      await mkdir(join(root, conv), { recursive: true })
      await writeFile(join(root, conv, 'a.txt'), 'x')
      const bytes = Buffer.from('x')
      const hash = sha256Hex(bytes)
      await putWorkspaceBlob(root, conv, hash, bytes)
      const store = new MemoryStore()
      store.objects.set(workspaceColdKey(conv, hash), bytes)
      let forgot = 0
      const gc = new WorkspaceGc({ root, store, beforeRemove: () => { forgot += 1 } })
      const result = await gc.collect([{ conversationId: conv, deleteLocal: true, deleteBlobs: true, deleteCold: true }])
      check('H1 回执：无失败且删了 1 个冷备对象', result.failed === 0 && result.items[0]?.coldRemoved === 1 && result.items[0]?.localRemoved === true && result.items[0]?.blobsRemoved === true, result)
      eq(forgot, 1, 'H2 beforeRemove 被调用')
      eq(store.objects.size, 0, 'H3 冷备对象已删')
      let dirGone = false
      try { await readFile(join(root, conv, 'a.txt')) } catch { dirGone = true }
      check('H4 本地目录已删', dirGone)

      const noStore = new WorkspaceGc({ root, store: undefined })
      await mkdir(join(root, 'gc-2'), { recursive: true })
      const failed = await noStore.collect([{ conversationId: 'gc-2', deleteLocal: true, deleteBlobs: true, deleteCold: true }])
      check('H5 未配置 S3：本地删了但回执 failed', failed.failed === 1 && failed.items[0]?.localRemoved === true, failed)
    }
    // ═════════════════════════════ I Skill 副本（d-3） ═════════════════════════════
    section('I Skill 副本（root / probe / apply）')
    {
      const root = join(base, 'skill-root')
      const skillRoot = join(base, 'skills')
      const service = new WorkspaceService({
        root,
        skillRoot,
        limits: { bodyMaxBytes: 1_048_576, rawMaxBytes: 1_048_576, zipMaxFiles: 50, zipMaxBytes: 8 * 1_048_576, listMaxEntries: 100 },
      })
      const conv = 'skill-1'
      const rootInfo = await service.rootInfo({ conversationId: conv, kind: 'skill' })
      eq(rootInfo.conversationRoot, join(skillRoot, conv), 'I1 skill root 指向独立根')
      eq(rootInfo.empty, true, 'I2 新副本为空')

      const applied = await service.skillApply({
        conversationId: conv,
        operations: [
          { op: 'mkdir', path: 'v1/demo' },
          { op: 'write', path: 'v1/demo/SKILL.md', contentBase64: Buffer.from('# demo').toString('base64') },
          { op: 'mkdir', path: 'current' },
          { op: 'symlink', path: 'current/.demo.tmp', target: '../v1/demo' },
          { op: 'rename', from: 'current/.demo.tmp', to: 'current/demo' },
          { op: 'write', path: 'manifest.json', contentBase64: Buffer.from('{"conversationId":"skill-1"}').toString('base64') },
        ],
      })
      eq(applied.applied, 6, 'I3 六步全部应用')
      eq(applied.failedAt, null, 'I4 无失败步骤')

      const probe = await service.skillProbe({
        conversationId: conv,
        paths: ['v1/demo', 'current/demo'],
        includeManifest: true,
        listPaths: ['current'],
      })
      eq(probe.entries.find((entry) => entry.path === 'v1/demo')?.kind, 'dir', 'I5 版本目录是 dir')
      eq(probe.entries.find((entry) => entry.path === 'current/demo')?.linkTarget, '../v1/demo', 'I6 current 链接目标')
      check('I7 listPaths 列出 current 子项', JSON.stringify(probe.dirEntries.current) === JSON.stringify(['demo']), probe.dirEntries.current)
      eq(probe.manifest, '{"conversationId":"skill-1"}', 'I8 manifest 原文')

      const purged = await service.skillApply({ conversationId: conv, operations: [{ op: 'purge' }] })
      eq(purged.applied, 1, 'I9 purge 应用')
      const after = await service.skillProbe({ conversationId: conv, paths: ['v1/demo'], listPaths: ['current'] })
      eq(after.entries[0]?.kind, 'missing', 'I10 purge 后版本目录消失')
    }
  } finally {
    await rm(base, { recursive: true, force: true })
  }

  console.log(`\n${failed === 0 ? '✅' : '❌'} workspace:regression —— ${String(passed)} 通过 / ${String(failed)} 失败`)
  if (failed > 0) {
    for (const failure of failures) console.log(`  · ${failure}`)
    process.exitCode = 1
  }
}

void main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
