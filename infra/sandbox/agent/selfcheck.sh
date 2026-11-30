#!/usr/bin/env bash
# =====================================================================
# selfcheck.sh — 沙箱 **agent 制品**的自检（P1-25b-1；设计稿 §5.3「agent-seed / agent-tools」）
#
# 【它从哪里来的】
#   原本这些断言在 v1 `toolkit/selfcheck.sh` 的第 3 节（seed / settings / entrypoint / models.json /
#   mcp-bridge 求值）。P1-25b-1 把 extensions/settings/gen-models 从 base 搬到本制品 ⇒ **原 base
#   断言迁到 agent 构建**（设计稿 §5.3 / 实施计划 b-1 的原话）。工具断言则归 toolbox。
#
# 【它守的硬约束（每一条都有一个"静默故障"作为理由，详见 base/Dockerfile 与 gen-models.mjs 文件头）】
#   ① 种子对 agent **只读**：配置属于制品、不属于会话；
#   ② 种子里**没有 auth.json**：Key 只在容器环境变量里；
#   ③ 种子里**没有 gen-models.mjs**：生成器在 `/opt/pi-tools`（放进来会被 pi 当成配置资源）；
#   ④ 生成器写出的 `models.json` 只含 `${DOUBULEA_LLM_API_KEY}` **引用**、绝不含 Key 明文；
#   ⑤ 没注入 LLM 目标时**不生成**（镜像要能直接手工 run 调试）；
#   ⑥ 扩展能作为 ESM 模块被求值（`default` 是函数）—— 复制成 `.mts` 的理由见 v1 自检的同段注释。
#
# 【跑在什么身份下】agent/Dockerfile 里是 `USER agent` 之后才跑 ⇒ 顺带验非 root 可读可用。
#
# 【在活容器里怎么重跑】
#   docker run --rm -it --entrypoint /opt/agent-selfcheck.sh <agent-ref>
# =====================================================================

set -uo pipefail

failures=0
ok()      { printf '  [ok]   %s\n' "$1"; }
bad()     { printf '  [FAIL] %s\n' "$1" >&2; failures=$((failures + 1)); }
section() { printf '\n== %s ==\n' "$1"; }
indent()  { sed 's/^/         /'; }

check() {
  local label="$1"; shift
  local out
  if out="$("$@" 2>&1)"; then
    ok "$label"
  else
    bad "$label"
  fi
  [ -n "$out" ] && printf '%s\n' "$out" | indent
  return 0
}

SEED_DIR=/opt/pi/agent
TOOLS_DIR=/opt/pi-tools

printf '沙箱 agent 制品自检（P1-25b-1）\n'

# ── 1. agent-seed ──────────────────────────────────────────────────────
section 'agent-seed（extensions / settings）'
check '非 root（镜像默认用户是 agent）' bash -c 'test "$(id -u)" != "0" && id'
check '种子里有 settings.json' bash -c "test -f $SEED_DIR/settings.json && echo ok"
check '种子对 agent 只读（配置放制品里）' bash -c "test ! -w $SEED_DIR && echo ok"
check '种子里没有 auth.json（凭据不落盘）' bash -c "test ! -e $SEED_DIR/auth.json && echo ok"
check '种子里没有 gen-models.mjs（生成器在 /opt/pi-tools）' bash -c "test ! -e $SEED_DIR/gen-models.mjs && echo ok"
check '播种结果里有 settings.json 与桥扩展' \
  bash -c "test -f $SEED_DIR/settings.json && test -f $SEED_DIR/extensions/mcp-bridge/index.ts && test -f $SEED_DIR/extensions/workspace/index.ts && test -f $SEED_DIR/extensions/skills/index.ts && test -f $SEED_DIR/extensions/skills/contract.ts && echo ok"

# ★ 行为级断言，**反例 + 正例成对**（只写正例证明不了这条探针有效）。
#   pi 读 settings.json 时**先在同目录加锁**（`settings.json.lock`）⇒ 目录不可写时它把整份
#   settings 判为 invalid 并整体忽略（`sessionDir` / `defaultProjectTrust` / `enableInstallTelemetry`
#   全部悄悄不生效）。所以断言"种子当 agent-dir ⇒ 必须报 Invalid settings file"
#   —— 这条直接证明"种子必须只读、运行期要播种到可写区"这个决定是必要且真实成立的。
#   ⚠️ 探针命令就是 `pi --help`（它会读 settings）；别换成 `--version` 之类不读配置的子命令。
out="$(PI_CODING_AGENT_DIR="$SEED_DIR" pi --help 2>&1 || true)"
if printf '%s\n' "$out" | grep -q 'Invalid settings file'; then
  ok '种子对 agent 不可写 ⇒ pi 读它时报 settings 无效（证明种子只读、运行期必须播种到可写区）'
else
  bad '种子当 agent-dir 时 pi 没有报 settings 无效（探针失效 ⇒ 下面 models.json 的断言不可信）'
fi

# ── 2. agent-tools（gen-models）────────────────────────────────────────
section 'agent-tools（gen-models）'
check '生成器就位且语法正确' bash -c "test -x $TOOLS_DIR/gen-models.mjs && node --check $TOOLS_DIR/gen-models.mjs && echo ok"

# ★ 两条硬约束，**反例 + 正例成对**
#   ① 正例：喂一组假目标 ⇒ 生成的 models.json 逐字含 baseUrl/api/model，且 apiKey 是引用；
#   ② 反例（这条才是重点）：**文件里不得出现 Key 明文**（哨兵值一眼能认出来）。
#   ③ 跳过：什么都不喂时**不生成文件**。
sentinel_key='sk-selfcheck-DO-NOT-LEAK-000000000000'
tow_agent=/tmp/selfcheck-agent-tools
rm -rf "$tow_agent"
if out="$(DOUBULEA_LLM_API_KEY="$sentinel_key" \
          DOUBULEA_LLM_BASE_URL='https://models.example.invalid/v1' \
          DOUBULEA_LLM_API='openai-completions' \
          DOUBULEA_LLM_MODEL='selfcheck-model' \
          DOUBULEA_LLM_LABEL='自检模型' \
          PI_CODING_AGENT_DIR="$tow_agent" node $TOOLS_DIR/gen-models.mjs 2>&1)"; then
  ok '正例：生成器在注入 LLM 目标时跑完了（退出码 0）'
else
  bad '正例失败：生成器在注入 LLM 目标时退出码非 0'
  printf '%s\n' "$out" | head -n 3 | indent
fi
models_file="$tow_agent/models.json"
# ⚠️ 本制品基于 **base**（只有 bash / node / pi），**没有 jq**（jq 归 toolbox）⇒ 用 node 断言，
#    否则自检在 agent 镜像里会以 `jq: not found` 静默失败（v1 toolkit 里恰好有 jq，掩盖了这条）。
#    程序里含 `${...}` ⇒ 一律用**单引号**包住（双引号会被 shell 先展开，得到空串）。
if node -e 'const fs = require("node:fs")
const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
const p = j.providers && j.providers.doubulea
const ok = p && p.baseUrl === "https://models.example.invalid/v1" && p.api === "openai-completions" &&
  Array.isArray(p.models) && p.models[0] && p.models[0].id === "selfcheck-model" &&
  p.apiKey === "${DOUBULEA_LLM_API_KEY}"
process.exit(ok ? 0 : 1)' "$models_file" > /dev/null 2>&1; then
  ok 'models.json 逐字含 baseUrl / api / model id，且 apiKey 是 ${DOUBULEA_LLM_API_KEY} 引用'
else
  bad 'models.json 内容不符（baseUrl / api / model id / apiKey 引用之一不对）'
  sed 's/^/         /' "$models_file" 2>/dev/null | head -n 20
fi
if grep -qF "$sentinel_key" "$models_file" 2>/dev/null; then
  bad '反例不成立：models.json 里出现了 Key 明文（硬约束被破坏）'
else
  ok '反例成立：models.json 里没有 Key 明文（只有引用）'
fi
rm -rf "$tow_agent"
skip_agent=/tmp/selfcheck-agent-tools-skip
rm -rf "$skip_agent"
if out="$(env -u DOUBULEA_LLM_API_KEY -u DOUBULEA_LLM_BASE_URL -u DOUBULEA_LLM_API -u DOUBULEA_LLM_MODEL \
            PI_CODING_AGENT_DIR="$skip_agent" node $TOOLS_DIR/gen-models.mjs 2>&1)" \
   && [ ! -e "$skip_agent/models.json" ]; then
  ok '未注入 LLM 目标时不生成 models.json（手工 run 的形态仍然可用）'
else
  bad '未注入 LLM 目标时生成了 models.json，或生成器退出码非 0'
  printf '%s\n' "$out" | head -n 3 | indent
fi
rm -rf "$skip_agent"

# ── 3. 扩展可作 ESM 求值 ───────────────────────────────────────────────
section '扩展 ESM 求值'
# 为什么复制成 `.mts`：agent-dir 下没有 package.json，Node 的类型擦除会按 CJS 解释 `.ts`，
# 而扩展是 ESM 写法（`export default`）⇒ 直接 import 原路径会以一个**与扩展无关**的错失败。
# 裸包名（`typebox` 等）按目录向上解析 node_modules；`/opt/pi/agent/extensions/...` 下没有 ⇒
# 临时目录旁软链 pi 自带的 node_modules（pi 运行期用自己的解析加载扩展，解析面等价）。
for bridge in mcp-bridge workspace skills; do
  bridge_dir="/tmp/selfcheck-${bridge}"
  bridge_copy="$bridge_dir/index.mts"
  rm -rf "$bridge_dir"
  mkdir -p "$bridge_dir"
  pi_modules="$(npm root -g 2>/dev/null)/@earendil-works/pi-coding-agent/node_modules"
  if [ -d "$pi_modules" ]; then
    ln -s "$pi_modules" "$bridge_dir/node_modules"
  else
    bad "找不到 pi 的 node_modules（$pi_modules）⇒ 无法解析扩展的依赖（${bridge}）"
  fi
  # ⚠️ 复制**整个扩展目录**（只拷 index.ts 时 skills 的 `./contract.js` 会解析失败）：
  #    再把相对 import 的 `.js` 改成 `.ts` —— Node 22 的类型擦除**不会**把 `./contract.js`
  #    映射到 `contract.ts`（实测 Node 22.23 直接报 Cannot find module），而镜像里的源码
  #    都是 `.ts`。这个改写只发生在自检的临时副本里，制品本身不动。
  cp "$SEED_DIR/extensions/${bridge}/"*.ts "$bridge_dir/"
  mv "$bridge_dir/index.ts" "$bridge_copy"
  for copied in "$bridge_dir"/*.mts "$bridge_dir"/*.ts; do
    [ -e "$copied" ] || continue
    sed -i "s#from '\(\./[^']*\)\.js'#from '\1.ts'#g" "$copied"
  done
  if out="$(node --no-warnings -e "
import('$bridge_copy').then((m) => {
  if (typeof m.default !== 'function') { console.error('default 不是函数'); process.exit(1) }
  console.log('default export: function')
}).catch((e) => { console.error(String((e && e.message) || e)); process.exit(1) })
" 2>&1)"; then
    ok "${bridge} 扩展可作 ESM 求值（default 是函数）"
  else
    bad "${bridge} 扩展可作 ESM 求值（default 是函数）"
  fi
  [ -n "$out" ] && printf '%s\n' "$out" | indent
  rm -rf "$bridge_dir"
done

# ── 汇总 ───────────────────────────────────────────────────────────────
if [ "$failures" -ne 0 ]; then
  printf '\n[FATAL] agent 制品自检未通过：%d 项（详见上方 [FAIL]）\n' "$failures" >&2
  exit 1
fi
printf '\n[OK] agent 制品自检全部通过\n'
