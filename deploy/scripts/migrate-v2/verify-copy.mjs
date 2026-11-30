#!/usr/bin/env node
/**
 * verify-copy.mjs —— v1 具名卷 → 宿主 bind 目录的**拷贝校验**（P1-25e-2；设计稿 §10.2 第 1 步）
 *
 * 用法（由 `lib.sh#mig_copy_volume` / `mig_verify_volume_targets` 在 backend 镜像里跑）：
 *   node verify-copy.mjs /from /to
 *
 * 判据（与设计稿逐字对齐：**文件数 / 字节数**；另加逐文件 size 与 symlink 目标）：
 *   · `/from`（卷根，即旧卷 `_data`）里的每一个相对路径，在 `/to` 必须存在；
 *   · 普通文件 size 必须相等，符号链接的 link target 必须相等；
 *   · 目录 / 特殊文件只校验类型存在（不递归统计目录大小）。
 *
 * 允许 `/to` 比 `/from` 多文件：第 1 步是"拷进 `{WORKSPACE_ROOT}/{conversationId}`"，
 * 该目录可能已有 P1-9 之后的新路径（此时属于**合并**，多出来的是合法内容），
 * 但源卷里的任何一项都不能丢。多余项只统计并打印几条，不判失败。
 *
 * 退出码：0 = 源卷内容全部到位；1 = 有缺失 / 尺寸不符 / 读失败。
 * 只读，不写任何文件；输出是给人看的（CLI 验收脚本，走 stdout）。
 */

import { lstat, readdir, readlink } from 'node:fs/promises'
import { join } from 'node:path'

const options = { source: '', target: '', verbose: false }
for (const arg of process.argv.slice(2)) {
  if (arg === '--verbose' || arg === '-v') options.verbose = true
  else if (options.source === '') options.source = arg
  else if (options.target === '') options.target = arg
  else {
    console.error(`未知参数：${arg}`)
    process.exit(2)
  }
}
if (options.source === '' || options.target === '') {
  console.error('用法：node verify-copy.mjs <source> <target> [--verbose]')
  process.exit(2)
}

/** 递归列出目录；相对路径统一用 `/` 分隔（两个路径都在 Linux 容器里，等价于 path.sep） */
async function walk(root) {
  const entries = []
  const visit = async (relative) => {
    const absolute = relative === '' ? root : join(root, relative)
    const stat = await lstat(absolute)
    if (stat.isDirectory()) {
      const children = await readdir(absolute)
      children.sort()
      for (const child of children) await visit(relative === '' ? child : `${relative}/${child}`)
      return
    }
    const entry = { relative, kind: 'other', size: stat.size, link: null }
    if (stat.isFile()) entry.kind = 'file'
    else if (stat.isSymbolicLink()) {
      entry.kind = 'link'
      entry.link = await readlink(absolute)
    }
    entries.push(entry)
  }
  await visit('')
  return entries
}

const sourceEntries = await walk(options.source)
const targetEntries = await walk(options.target)
const targetByPath = new Map(targetEntries.map((entry) => [entry.relative, entry]))

let sourceBytes = 0
let sourceFiles = 0
let targetBytes = 0
const missing = []
const mismatched = []
const sourcePaths = new Set()

for (const entry of sourceEntries) {
  sourcePaths.add(entry.relative)
  if (entry.kind === 'file') {
    sourceFiles += 1
    sourceBytes += entry.size
  }
  const target = targetByPath.get(entry.relative)
  if (target === undefined) {
    missing.push(entry.relative)
    continue
  }
  if (target.kind !== entry.kind) {
    mismatched.push(`${entry.relative}：类型 ${entry.kind} ≠ ${target.kind}`)
    continue
  }
  if (entry.kind === 'file') {
    targetBytes += target.size
    if (target.size !== entry.size) {
      mismatched.push(`${entry.relative}：${entry.size}B ≠ ${target.size}B`)
    }
  } else if (entry.kind === 'link' && target.link !== entry.link) {
    mismatched.push(`${entry.relative}：link ${entry.link ?? '-'} ≠ ${target.link ?? '-'}`)
  }
}

const extra = targetEntries.filter((entry) => !sourcePaths.has(entry.relative))

console.log(JSON.stringify({
  source: options.source,
  target: options.target,
  sourceEntries: sourceEntries.length,
  sourceFiles,
  sourceBytes,
  targetEntries: targetEntries.length,
  copiedBytes: targetBytes,
  extraEntries: extra.length,
  missing: missing.slice(0, 20),
  missingTotal: missing.length,
  mismatched: mismatched.slice(0, 20),
  mismatchedTotal: mismatched.length,
}, null, 2))

if (options.verbose) {
  for (const line of missing) console.log(`  [missing] ${line}`)
  for (const line of mismatched) console.log(`  [mismatch] ${line}`)
  for (const entry of extra.slice(0, 20)) console.log(`  [extra] ${entry.relative}`)
}

if (missing.length > 0 || mismatched.length > 0) process.exit(1)