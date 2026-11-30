/**
 * CLI 参数解析（`--k v` / `--k=v` / 布尔开关 / 位置参数）—— `release/**` 共用
 *
 * 与 `infra/scripts/*.mjs` 的写法一致（零依赖、不引 yargs）。**未知参数一律报错**：
 * `release:build` 的参数是"发布动作的输入"（registry / 平台 / 私钥路径），
 * 悄悄忽略一个拼错的 `--registy` 会产出一份推到默认仓库的 manifest。
 */

/**
 * @param {string[]} argv          `process.argv.slice(2)`
 * @param {Record<string, 'string'|'string[]'|'boolean'>} spec  允许的参数名 → 类型
 * @param {{positional?: number}} [options]
 */
export function parseArgs(argv, spec, options = {}) {
  const values = {}
  const positional = []
  const errors = []
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    // pnpm 12 passes the script separator through verbatim, so the documented
    // `pnpm release:build -- --release ...` arrives as a leading `--`. Release
    // scripts take no positional args -> drop only that leading separator and
    // keep POSIX end-of-options semantics for every later `--`.
    if (index === 0 && token === '--') continue
    if (token === '--') {
      positional.push(...argv.slice(index + 1))
      break
    }
    if (!token.startsWith('--')) {
      positional.push(token)
      continue
    }
    const body = token.slice(2)
    const eq = body.indexOf('=')
    const name = eq >= 0 ? body.slice(0, eq) : body
    const kind = spec[name]
    if (kind === undefined) {
      errors.push(`未知参数 --${name}（可用：${Object.keys(spec).sort().join(' / ')}）`)
      continue
    }
    if (kind === 'boolean') {
      if (eq >= 0) {
        const inline = body.slice(eq + 1)
        if (inline !== 'true' && inline !== 'false') errors.push(`--${name} 只接受 true / false，收到 ${inline}`)
        values[name] = inline !== 'false'
      } else {
        values[name] = true
      }
      continue
    }
    const value = eq >= 0 ? body.slice(eq + 1) : argv[(index += 1)]
    if (value === undefined) {
      errors.push(`--${name} 缺少值`)
      continue
    }
    if (kind === 'string[]') {
      values[name] = [...(values[name] ?? []), ...value.split(',').map((item) => item.trim()).filter((item) => item !== '')]
    } else {
      values[name] = value
    }
  }
  if (options.positional !== undefined && positional.length > options.positional) {
    errors.push(`多余的参数：${positional.slice(options.positional).join(' ')}`)
  }
  return { values, positional, errors }
}

/** 把值转成正整数（非法 ⇒ 默认值 + 一条警告文案） */
export function positiveInt(value, fallback, label) {
  if (value === undefined || value === '') return { value: fallback, warning: undefined }
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed <= 0) return { value: fallback, warning: `${label} 不是正整数：${value}（用默认 ${fallback}）` }
  return { value: parsed }
}
