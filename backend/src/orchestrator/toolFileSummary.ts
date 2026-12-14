/**
 * 沙箱文件工具（`write` / `edit` / `read`）的结构化摘要与流式参数进度提取器。
 *
 * 服务两条链路：
 *   ① **工具卡头部摘要**（`ToolCallRecord.fileSummary`）：`tool_execution_start` 时从完整入参算出
 *      展示路径、工作区相对路径、`write` 总行数或 `edit` 增删行数（`+N / -M`），随 `memo` 带到
 *      `tool_execution_end` 并落进 `messages.content.tool_calls`；
 *   ② **参数生成期实时进度**（`message_update` 的 `toolcall_start` / `toolcall_delta`）：
 *      模型还在逐 token 生成 `write` / `edit` / `read` 的 JSON 参数时，增量识别目标路径与已生成行数，
 *      按节流步长发出双语 `status` 事件，消除长达数十秒的静态提示。
 */

import {
  normalizeWorkspacePath,
  sseStatusPayload,
  type SseStatusPayload,
  type ToolFileOp,
  type ToolFileSummary,
} from '@doubulea/shared'

/** 容器内 canonical 工作区挂载根（`sandbox/spec.ts` 固定挂 `/work`） */
const CONTAINER_WORK_PREFIX = '/work/'

/** 行级 LCS 动态规划的网格上限（超限自动退化为前后缀裁剪后的块级计数，避免大文件阻塞事件循环） */
const MAX_LCS_CELLS = 40_000

/** 流式 JSON 参数累积缓冲上限（字符数；足够覆盖常规源码文件，防止极端长参数无界增长） */
const MAX_STREAMING_JSON_CHARS = 512_000

/** 流式参数生成期每隔多少行刷新一次 `status`（兼顾实时反馈与 SSE 帧率） */
export const STREAMING_FILE_LINE_STEP = 5

export interface ResolvedToolFilePaths {
  /** 卡片与进度行上给人看的路径（工作区内去 `/work/` 前缀，外部路径保留原样） */
  path: string
  /** 仅当路径属于会话工作区且通过 `normalizeWorkspacePath` 时存在，供前端 Code 模式跳转 */
  workspacePath?: string
}

/**
 * 解析工具入参里的 `path`：剥除容器 `/work/` 前缀并判定是否属于可跳转的会话工作区路径。
 */
export function resolveToolFilePaths(rawPath: unknown): ResolvedToolFilePaths | null {
  if (typeof rawPath !== 'string') return null
  const trimmed = rawPath.trim()
  if (trimmed === '' || trimmed.includes('\0')) return null

  const slashed = trimmed.replace(/\\/gu, '/')
  if (slashed === '/work' || slashed === '/work/') return null

  // `~/` 与 `$HOME/`（典型如 `$HOME/.skills/...`）落在容器 home 下而非 `/work` 工作区
  if (slashed.startsWith('~/') || slashed.startsWith('$HOME/')) {
    return { path: trimmed }
  }

  let relativeCandidate: string | null = null
  if (slashed.startsWith(CONTAINER_WORK_PREFIX)) {
    relativeCandidate = slashed.slice(CONTAINER_WORK_PREFIX.length)
  } else if (!slashed.startsWith('/')) {
    relativeCandidate = slashed
  }

  if (relativeCandidate !== null) {
    const normalized = normalizeWorkspacePath(relativeCandidate)
    if (normalized !== null) {
      return { path: normalized, workspacePath: normalized }
    }
  }

  return { path: trimmed }
}

/**
 * 按源码逻辑行切分：空串为 0 行；末尾单个换行符（POSIX 标准行尾）不额外多算一行。
 */
export function toLogicalLines(text: string): string[] {
  if (text === '') return []
  const normalized = text.replace(/\r\n/gu, '\n').replace(/\r/gu, '\n')
  const body = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized
  return body.split('\n')
}

export function countLogicalLines(text: string): number {
  return toLogicalLines(text).length
}

/**
 * 计算单处编辑块（`oldText → newText`）的新增与删除行数。
 *
 * 先剥公共前缀行与公共后缀行，再在核心差异区做一维滚动数组 LCS（`O(N*M)`，带 `MAX_LCS_CELLS` 硬护栏）。
 */
export function diffLineCounts(oldText: string, newText: string): { added: number; removed: number } {
  if (oldText === newText) return { added: 0, removed: 0 }
  const oldLines = toLogicalLines(oldText)
  const newLines = toLogicalLines(newText)

  let prefix = 0
  const minLen = Math.min(oldLines.length, newLines.length)
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix += 1
  }

  let oldEnd = oldLines.length
  let newEnd = newLines.length
  while (oldEnd > prefix && newEnd > prefix && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd -= 1
    newEnd -= 1
  }

  const n = oldEnd - prefix
  const m = newEnd - prefix
  if (n === 0) return { added: m, removed: 0 }
  if (m === 0) return { added: 0, removed: n }

  if (n * m > MAX_LCS_CELLS) {
    return { added: m, removed: n }
  }

  const dp = new Uint32Array(m + 1)
  for (let i = 0; i < n; i += 1) {
    const oldLine = oldLines[prefix + i]
    let prevDiag = 0
    for (let j = 1; j <= m; j += 1) {
      const temp = dp[j] ?? 0
      if (oldLine === newLines[prefix + j - 1]) {
        dp[j] = prevDiag + 1
      } else {
        const left = dp[j - 1] ?? 0
        dp[j] = temp >= left ? temp : left
      }
      prevDiag = temp
    }
  }

  const lcs = dp[m] ?? 0
  return { added: m - lcs, removed: n - lcs }
}

interface EditHunkPair {
  oldText: string
  newText: string
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function readHunkObject(item: unknown): EditHunkPair | null {
  const rec = asObject(item)
  if (rec === null) return null
  const oldText =
    typeof rec.oldText === 'string'
      ? rec.oldText
      : typeof rec.old_string === 'string'
        ? rec.old_string
        : null
  const newText =
    typeof rec.newText === 'string'
      ? rec.newText
      : typeof rec.new_string === 'string'
        ? rec.new_string
        : null
  if (oldText === null || newText === null) return null
  return { oldText, newText }
}

/**
 * 兼容 pi@0.87.1 `edit` 工具的四种入参形态（与容器内 `extensions/workspace#prepareEditArguments` 同源）：
 *   1. `edits: [{ oldText, newText }]` 标准数组；
 *   2. `edits` 被模型序列化成 JSON 字符串；
 *   3. `edits` 直接写成单个 `{ oldText, newText }` 对象；
 *   4. 顶层 `oldText`/`newText` 或 `old_string`/`new_string`。
 */
export function extractEditHunks(args: Record<string, unknown>): EditHunkPair[] {
  let rawEdits: unknown = args.edits
  if (typeof rawEdits === 'string') {
    try {
      rawEdits = JSON.parse(rawEdits) as unknown
    } catch {
      rawEdits = undefined
    }
  }

  const hunks: EditHunkPair[] = []
  if (Array.isArray(rawEdits)) {
    for (const item of rawEdits) {
      const pair = readHunkObject(item)
      if (pair !== null) hunks.push(pair)
    }
    if (hunks.length > 0) return hunks
  } else {
    const single = readHunkObject(rawEdits)
    if (single !== null) return [single]
  }

  const topLevel = readHunkObject(args)
  if (topLevel !== null) return [topLevel]
  return hunks
}

function isSandboxFileOp(toolName: string): toolName is ToolFileOp {
  return toolName === 'write' || toolName === 'edit' || toolName === 'read'
}

/**
 * 为沙箱原生文件工具（`write` / `edit` / `read`）提取结构化摘要；非文件工具或缺少合法路径时返回 `undefined`。
 */
export function summarizeSandboxFileTool(
  toolName: string,
  args: Record<string, unknown>,
): ToolFileSummary | undefined {
  if (!isSandboxFileOp(toolName)) return undefined
  const resolved = resolveToolFilePaths(args.path)
  if (resolved === null) return undefined

  const base = {
    path: resolved.path,
    ...(resolved.workspacePath === undefined ? {} : { workspacePath: resolved.workspacePath }),
  }

  if (toolName === 'write') {
    const content = typeof args.content === 'string' ? args.content : ''
    return {
      op: 'write',
      ...base,
      totalLines: countLogicalLines(content),
    }
  }

  if (toolName === 'edit') {
    const hunks = extractEditHunks(args)
    let linesAdded = 0
    let linesRemoved = 0
    for (const hunk of hunks) {
      const diff = diffLineCounts(hunk.oldText, hunk.newText)
      linesAdded += diff.added
      linesRemoved += diff.removed
    }
    return {
      op: 'edit',
      ...base,
      linesAdded,
      linesRemoved,
    }
  }

  return {
    op: 'read',
    ...base,
  }
}

// ───────────────────────────── 流式参数生成期进度追踪 ─────────────────────────────

export interface StreamingToolDisplayMeta {
  displayToolName: string
  isSandboxNative: boolean
}

export interface StreamingToolCallTracker {
  onStart(inner: Record<string, unknown> | null, outerMessage?: unknown): SseStatusPayload
  onDelta(inner: Record<string, unknown> | null, outerMessage?: unknown): SseStatusPayload | null
  reset(): void
}

/**
 * 在流式拼装的 JSON 文本里提取**已闭合**的字符串字段值（如 `"path": "src/a.ts"`）。
 * 未闭合时返回 `null`，避免把生成到一半的残缺文件名闪到界面上。
 */
export function extractCompleteJsonStringField(rawJson: string, fieldName: string): string | null {
  const needle = `"${fieldName}"`
  let searchFrom = 0
  while (searchFrom < rawJson.length) {
    const keyIdx = rawJson.indexOf(needle, searchFrom)
    if (keyIdx === -1) return null
    let cursor = keyIdx + needle.length
    while (cursor < rawJson.length && isJsonWhitespace(rawJson.charCodeAt(cursor))) {
      cursor += 1
    }
    if (rawJson[cursor] !== ':') {
      searchFrom = keyIdx + needle.length
      continue
    }
    cursor += 1
    while (cursor < rawJson.length && isJsonWhitespace(rawJson.charCodeAt(cursor))) {
      cursor += 1
    }
    if (rawJson[cursor] !== '"') {
      searchFrom = cursor
      continue
    }
    cursor += 1
    let rawLiteral = '"'
    while (cursor < rawJson.length) {
      const ch = rawJson[cursor]
      if (ch === undefined) break
      if (ch === '\\') {
        const next = rawJson[cursor + 1]
        if (next === undefined) return null
        rawLiteral += ch + next
        cursor += 2
        continue
      }
      if (ch === '"') {
        rawLiteral += '"'
        try {
          const parsed: unknown = JSON.parse(rawLiteral)
          return typeof parsed === 'string' ? parsed : null
        } catch {
          return null
        }
      }
      rawLiteral += ch
      cursor += 1
    }
    return null
  }
  return null
}

/**
 * 统计流式 JSON 中指定字符串字段（可未闭合）当前已生成的逻辑行数，口径与 {@link countLogicalLines} 完全一致。
 */
export function countStreamedJsonFieldLines(
  rawJson: string,
  fieldNames: readonly string[],
): number {
  let total = 0
  for (const fieldName of fieldNames) {
    const needle = `"${fieldName}"`
    let searchFrom = 0
    while (searchFrom < rawJson.length) {
      const keyIdx = rawJson.indexOf(needle, searchFrom)
      if (keyIdx === -1) break
      let cursor = keyIdx + needle.length
      while (cursor < rawJson.length && isJsonWhitespace(rawJson.charCodeAt(cursor))) {
        cursor += 1
      }
      if (rawJson[cursor] !== ':') {
        searchFrom = keyIdx + needle.length
        continue
      }
      cursor += 1
      while (cursor < rawJson.length && isJsonWhitespace(rawJson.charCodeAt(cursor))) {
        cursor += 1
      }
      if (rawJson[cursor] !== '"') {
        searchFrom = cursor
        continue
      }
      cursor += 1
      let hasChars = false
      let newlines = 0
      let lastWasNewline = false
      while (cursor < rawJson.length) {
        const ch = rawJson[cursor]
        if (ch === undefined || ch === '"') {
          if (ch === '"') cursor += 1
          break
        }
        hasChars = true
        if (ch === '\\') {
          const next = rawJson[cursor + 1]
          if (next === undefined) {
            lastWasNewline = false
            cursor += 1
            break
          }
          if (next === 'n') {
            newlines += 1
            lastWasNewline = true
            cursor += 2
            continue
          }
          if (next === 'r') {
            if (rawJson[cursor + 2] === '\\' && rawJson[cursor + 3] === 'n') {
              newlines += 1
              lastWasNewline = true
              cursor += 4
              continue
            }
            newlines += 1
            lastWasNewline = true
            cursor += 2
            continue
          }
          if (next === 'u') {
            lastWasNewline = false
            cursor += 6
            continue
          }
          lastWasNewline = false
          cursor += 2
          continue
        }
        if (ch === '\n') {
          newlines += 1
          lastWasNewline = true
          cursor += 1
          continue
        }
        lastWasNewline = false
        cursor += 1
      }
      if (hasChars) {
        total += lastWasNewline ? Math.max(1, newlines) : newlines + 1
      }
      searchFrom = cursor
    }
  }
  return total
}

function isJsonWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d
}

function extractPartialToolCall(
  inner: Record<string, unknown> | null,
  outerMessage: unknown,
): { name: string | null; arguments: Record<string, unknown> | null } | null {
  const directToolCall = asObject(inner?.toolCall)
  if (directToolCall !== null) {
    return {
      name: typeof directToolCall.name === 'string' && directToolCall.name !== '' ? directToolCall.name : null,
      arguments: asObject(directToolCall.arguments),
    }
  }

  const partialMsg = asObject(inner?.partial) ?? asObject(outerMessage)
  const content = partialMsg?.content
  if (!Array.isArray(content) || content.length === 0) return null

  const rawIndex = inner?.contentIndex
  if (typeof rawIndex === 'number' && Number.isInteger(rawIndex) && rawIndex >= 0 && rawIndex < content.length) {
    const indexed = asObject(content[rawIndex])
    if (indexed !== null && (indexed.type === 'toolCall' || indexed.type === 'tool_use')) {
      return {
        name: typeof indexed.name === 'string' && indexed.name !== '' ? indexed.name : null,
        arguments: asObject(indexed.arguments),
      }
    }
  }

  for (let i = content.length - 1; i >= 0; i -= 1) {
    const item = asObject(content[i])
    if (item !== null && (item.type === 'toolCall' || item.type === 'tool_use')) {
      return {
        name: typeof item.name === 'string' && item.name !== '' ? item.name : null,
        arguments: asObject(item.arguments),
      }
    }
  }
  return null
}

function countLinesFromPartialArgs(op: ToolFileOp, args: Record<string, unknown> | null): number {
  if (args === null) return 0
  if (op === 'write') {
    return typeof args.content === 'string' ? countLogicalLines(args.content) : 0
  }
  if (op === 'edit') {
    const rawEdits = args.edits
    if (Array.isArray(rawEdits)) {
      let sum = 0
      for (const entry of rawEdits) {
        const rec = asObject(entry)
        const text =
          typeof rec?.newText === 'string'
            ? rec.newText
            : typeof rec?.new_string === 'string'
              ? rec.new_string
              : ''
        sum += countLogicalLines(text)
      }
      if (sum > 0) return sum
    }
    const single =
      typeof args.newText === 'string'
        ? args.newText
        : typeof args.new_string === 'string'
          ? args.new_string
          : ''
    return countLogicalLines(single)
  }
  return 0
}

export function createStreamingToolCallTracker(
  resolveMeta: (engineToolName: string) => StreamingToolDisplayMeta,
): StreamingToolCallTracker {
  let engineToolName: string | null = null
  let rawJson = ''
  let emittedNamedNonFile = false
  let emittedGenericFileOp = false
  let emittedPath: string | null = null
  let emittedLines = 0

  function reset(): void {
    engineToolName = null
    rawJson = ''
    emittedNamedNonFile = false
    emittedGenericFileOp = false
    emittedPath = null
    emittedLines = 0
  }

  function step(
    inner: Record<string, unknown> | null,
    outerMessage: unknown,
    isStart: boolean,
  ): SseStatusPayload | null {
    const partialCall = extractPartialToolCall(inner, outerMessage)
    const directName =
      inner !== null && typeof inner.toolName === 'string' && inner.toolName !== ''
        ? inner.toolName
        : null
    if (directName !== null) {
      engineToolName = directName
    } else if (partialCall?.name !== null && partialCall?.name !== undefined) {
      engineToolName = partialCall.name
    }

    const delta = inner !== null && typeof inner.delta === 'string' ? inner.delta : ''
    if (delta !== '' && rawJson.length < MAX_STREAMING_JSON_CHARS) {
      const remaining = MAX_STREAMING_JSON_CHARS - rawJson.length
      rawJson += delta.length <= remaining ? delta : delta.slice(0, remaining)
    }

    if (engineToolName === null) {
      return isStart ? sseStatusPayload('assistant.statusToolArgsGeneric') : null
    }

    const meta = resolveMeta(engineToolName)
    const fileOp: ToolFileOp | null =
      meta.isSandboxNative && isSandboxFileOp(engineToolName) ? engineToolName : null

    if (fileOp === null) {
      if (isStart || !emittedNamedNonFile) {
        emittedNamedNonFile = true
        return sseStatusPayload('assistant.statusToolArgsNamed', { toolName: meta.displayToolName })
      }
      return null
    }

    const rawPathFromJson = rawJson !== '' ? extractCompleteJsonStringField(rawJson, 'path') : null
    const rawPathFromPartial =
      rawJson === '' && typeof partialCall?.arguments?.path === 'string'
        ? partialCall.arguments.path
        : null
    const resolvedPath = resolveToolFilePaths(rawPathFromJson ?? rawPathFromPartial)
    const displayPath = resolvedPath?.path ?? null

    if (fileOp === 'read') {
      if (displayPath === null) {
        if (isStart || !emittedGenericFileOp) {
          emittedGenericFileOp = true
          return sseStatusPayload('assistant.statusReadingFileGeneric')
        }
        return null
      }
      if (emittedPath !== displayPath) {
        emittedPath = displayPath
        return sseStatusPayload('assistant.statusReadingFile', { path: displayPath })
      }
      return null
    }

    const linesFromJson =
      rawJson !== ''
        ? countStreamedJsonFieldLines(
            rawJson,
            fileOp === 'write' ? ['content'] : ['newText', 'new_string'],
          )
        : 0
    const linesFromPartial = countLinesFromPartialArgs(fileOp, partialCall?.arguments ?? null)
    const lines = Math.max(linesFromJson, linesFromPartial)

    // 部分模型（如 mimo 按字母序输出 JSON 键）会先流数百行 `"content"` / `"edits"`、最后才吐 `"path"`：
    // 此时 `displayPath` 尚未出现，但仍必须按步长实时反馈已生成行数，不能一直卡在「正在准备写入文件…」。
    if (displayPath === null) {
      if (lines > 0 && (emittedLines === 0 || lines - emittedLines >= STREAMING_FILE_LINE_STEP)) {
        emittedGenericFileOp = true
        emittedLines = lines
        return sseStatusPayload(
          fileOp === 'write'
            ? 'assistant.statusWritingFileGenericLines'
            : 'assistant.statusEditingFileGenericLines',
          { lines },
        )
      }
      if (isStart || !emittedGenericFileOp) {
        emittedGenericFileOp = true
        return sseStatusPayload(
          fileOp === 'write'
            ? 'assistant.statusWritingFileGeneric'
            : 'assistant.statusEditingFileGeneric',
        )
      }
      return null
    }

    if (lines === 0) {
      if (emittedPath !== displayPath) {
        emittedPath = displayPath
        return sseStatusPayload(
          fileOp === 'write' ? 'assistant.statusWritingFile' : 'assistant.statusEditingFile',
          { path: displayPath },
        )
      }
      return null
    }

    if (
      emittedPath !== displayPath ||
      emittedLines === 0 ||
      lines - emittedLines >= STREAMING_FILE_LINE_STEP
    ) {
      emittedPath = displayPath
      emittedLines = lines
      return sseStatusPayload(
        fileOp === 'write' ? 'assistant.statusWritingFileLines' : 'assistant.statusEditingFileLines',
        { path: displayPath, lines },
      )
    }

    return null
  }

  return {
    onStart(inner, outerMessage) {
      reset()
      return step(inner, outerMessage, true) ?? sseStatusPayload('assistant.statusToolArgsGeneric')
    },
    onDelta(inner, outerMessage) {
      return step(inner, outerMessage, false)
    },
    reset,
  }
}
