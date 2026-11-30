#!/usr/bin/env bash
# =====================================================================
# selfcheck.sh — 沙箱 **toolbox 制品**的依赖自检（P1-25b-1；设计稿 §5.3 / §12「toolbox 可重定位」）
#
# 【为什么它还在镜像构建里】
#   同 v1 toolkit：运行期不允许安装公共工具 ⇒ "少一个库"**只能在构建期发现**。不在这里红掉，
#   症状就是"派活时模型写 pandas 脚本 → 失败 → 一条含糊的引擎 stderr"（§六 3：不进 SSE）。
#
# 【它守的是 v2 的三条新口径】
#   ① **工具断言归 toolbox**：扩展 / settings / gen-models 的断言已迁到 `agent` 制品，
#      这里不再验 `PI_AGENT_SEED` / `entrypoint` / `models.json`（那些在 agent 构建里验）。
#   ② **可重定位**：host 会把 `/opt/toolbox` 物化到 `{toolboxRoot}/{digest}` 再只读挂到 `/opt/toolbox`
#      （设计稿 §5.3）。所以这里断言的是"工具在**当前 PATH** 与 `/opt/toolbox/bin` 下都能用"，
#      并显式证明 git helper 的 `ProxyCommand` 路径会随 `SANDBOX_TOOLBOX_ROOT` 变化。
#      **python3 自身随 `/opt/toolbox/python` 物化**（standalone CPython + numpy/pandas/openpyxl），
#      不再依赖系统 `/usr` 前缀；jq/git/ssh/rg 仍来自 apt（与 base 同一发行版）。
#   ③ **python 语义保持现状**：`python3` = 3.11 + numpy/pandas/openpyxl；**不含 pip**。
#
# 【跑在什么身份下】toolbox/Dockerfile 里是 `USER agent` 之后才跑它 ⇒ 顺带验非 root 可用。
#
# 【在活容器里怎么重跑】
#   docker run --rm -it --entrypoint /opt/toolbox/selfcheck.sh <toolbox-ref>
#
# ⚠️ 它**不检查网络** —— "两条出口"的取证要靠真容器 + iptables，属 P0-3-3。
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

printf '沙箱 toolbox 自检（P1-25b-1）\n'

# 容器里 `SandboxSpec` 会前置 `/opt/toolbox/bin`；自检也必须按同一 PATH 跑，
# 否则会验到构建阶段残留的系统 python，而不是真正会被物化的那一份。
export PATH="/opt/toolbox/bin:$PATH"

# ── 1. 身份与布局 ───────────────────────────────────────────────────────
section '身份与布局'
check '非 root（镜像默认用户是 agent）' bash -c 'test "$(id -u)" != "0" && id'
check 'toolbox 布局清单存在（/opt/toolbox/toolbox.json）' bash -c 'test -s /opt/toolbox/toolbox.json && echo ok'
check 'toolbox.json 与目录布局一致（prefix=/opt/toolbox、layoutVersion=2、bin 含 python3）' \
  bash -c 'test "$(jq -r .prefix /opt/toolbox/toolbox.json)" = /opt/toolbox && test "$(jq -r .layoutVersion /opt/toolbox/toolbox.json)" = 2 && jq -e ".bin | index(\"python3\")" /opt/toolbox/toolbox.json >/dev/null && echo ok'
for helper in git-credential-doubulea git-ssh-doubulea ssh-proxy-doubulea; do
  check "helper 入口可执行：/opt/toolbox/bin/${helper}.mjs" bash -c "test -x /opt/toolbox/bin/${helper}.mjs && test -f /opt/toolbox/lib/${helper}.mjs && echo ok"
done

# ── 2. 工具（本制品存在的全部意义）──────────────────────────────────────
section '工具'
check 'python3 来自 /opt/toolbox/python（不依赖系统 /usr）' bash -c \
  'case "$(python3 -c "import sys; print(sys.executable)")" in /opt/toolbox/python/*) echo ok ;; *) echo "unexpected: $(python3 -c "import sys; print(sys.executable)")"; exit 1 ;; esac'
check 'python3 版本' bash -c 'python3 -VV'
check 'pandas / numpy / openpyxl 可导入' bash -c \
  'python3 -c "import pandas, numpy, openpyxl; print(\"pandas\", pandas.__version__, \"| numpy\", numpy.__version__, \"| openpyxl\", openpyxl.__version__)"'
check 'jq 可跑（stdin → json → stdout）' bash -c 'printf "{\"a\":1}\n" | jq -e ".a == 1" > /dev/null && jq --version'
check 'git 可跑' bash -c 'git --version'
# ⚠️ P1-9 · R11：`SSH_KEY` 型 git 凭据靠 `GIT_SSH_COMMAND=ssh …`，缺 ssh 客户端时 `git clone git@…`
#    只会回一句 `ssh: not found`（看着像凭据错，其实是镜像少包）。
check 'ssh 客户端可跑（git over SSH 需要）' bash -c 'ssh -V'
check 'ripgrep 可跑' bash -c 'rg --version | head -n 1'

# 验收场景「分析这份 CSV 出汇总表」的**最小复现**：只 import 成功不够 ——
# `openpyxl` 单独缺一个，`import pandas` 照样绿，而 `to_excel` 才炸。真写一个 xlsx 再读回来（含中文列名）。
if out="$(python3 - <<'PY' 2>&1
import os
import sys
import pandas as pd
import openpyxl

csv_path = '/tmp/selfcheck.csv'
xlsx_path = '/tmp/selfcheck.xlsx'
with open(csv_path, 'w', encoding='utf-8') as fh:
    fh.write('名称,数量\n甲,1.5\n乙,2.5\n')

frame = pd.read_csv(csv_path)
frame['数量'] = frame['数量'] * 2
frame.to_excel(xlsx_path, index=False, engine='openpyxl')
back = pd.read_excel(xlsx_path)
if list(back.columns) != ['名称', '数量'] or len(back) != 2 or float(back['数量'][0]) != 3.0:
    print('roundtrip mismatch: %r' % (back.to_dict('list'),), file=sys.stderr)
    sys.exit(1)
os.remove(csv_path)
os.remove(xlsx_path)
print('pandas %s + openpyxl：csv→汇总→xlsx 往返一致' % pd.__version__)
PY
)"; then
  ok 'CSV → pandas 汇总 → xlsx 往返（验收场景的最小复现）'
else
  bad 'CSV → pandas 汇总 → xlsx 往返（验收场景的最小复现）'
fi
[ -n "$out" ] && printf '%s\n' "$out" | indent

# ── 3. 可重定位（设计稿 §12 的判据；`toolbox:regression` 会在每个 runtime 变体上再跑一遍）────
section '可重定位'
# ① 工具在 `/opt/toolbox/bin` 前置于 PATH 后仍能解析到（这一段模拟容器里 `SandboxSpec` 注入的 PATH）
check '前置 /opt/toolbox/bin 后 python3 / git / jq / rg 仍可用' \
  bash -c 'PATH="/opt/toolbox/bin:$PATH" python3 -VV >/dev/null && PATH="/opt/toolbox/bin:$PATH" git --version >/dev/null && PATH="/opt/toolbox/bin:$PATH" jq --version >/dev/null && PATH="/opt/toolbox/bin:$PATH" rg --version >/dev/null && echo ok'

# ② **反例 + 正例成对**：git-ssh helper 追加的 `ProxyCommand` 路径必须随 `SANDBOX_TOOLBOX_ROOT` 变化，
#    否则"物化到别的根"时它会指向一个不存在的脚本（症状：`git clone git@…` 静默失败）。
#    探针 = `node --check` 之后**静态读源码里的常量表达式**并按当前 env 求值（与运行时同一个表达式，
#    不做任何网络）。三组：
#      · 正例：默认根 ⇒ `/opt/toolbox/bin/ssh-proxy-doubulea.mjs`
#      · 正例：`SANDBOX_TOOLBOX_ROOT=/mnt/tb/<digest>` ⇒ 该根下的同一路径
#      · 反例：把默认根改回硬编码 `/opt/sandbox-git`（v1 取值）⇒ **不得**命中（证明这条探针真的抓得到
#        硬编码缺失 —— 只写正例证明不了探针有效，`06` 的断言纪律 ⑫）
probe_ssh_proxy_path() {
  node -e "
const fs = require('fs')
const src = fs.readFileSync('/opt/toolbox/lib/git-ssh-doubulea.mjs', 'utf8')
const re = /const SSH_PROXY_HELPER_PATH = (.+)\$/m
const m = src.match(re)
if (!m) { console.error('找不到 SSH_PROXY_HELPER_PATH'); process.exit(1) }
let value
try { value = eval(m[1]) } catch (error) { console.error('常量求值失败：' + error.message); process.exit(1) }
process.stdout.write(value)" 2>&1
}
if out="$(env -u SANDBOX_TOOLBOX_ROOT bash -c "$(declare -f probe_ssh_proxy_path); probe_ssh_proxy_path")" \
   && printf '%s\n' "$out" | grep -qF '/opt/toolbox/bin/ssh-proxy-doubulea.mjs'; then
  ok '正例：默认根下 ProxyCommand 指向 /opt/toolbox/bin/ssh-proxy-doubulea.mjs'
else
  bad '正例失败：默认根下 ProxyCommand 没有指向 /opt/toolbox/bin/ssh-proxy-doubulea.mjs'
  printf '%s\n' "$out" | head -n 3 | indent
fi
custom_root='/mnt/toolbox/selfcheck-digest'
if out="$(SANDBOX_TOOLBOX_ROOT="$custom_root" bash -c "$(declare -f probe_ssh_proxy_path); probe_ssh_proxy_path")" \
   && printf '%s\n' "$out" | grep -qF "$custom_root/bin/ssh-proxy-doubulea.mjs"; then
  ok '正例：SANDBOX_TOOLBOX_ROOT 覆盖后 ProxyCommand 跟着换根（物化到 {digest} 目录也成立）'
else
  bad '正例失败：SANDBOX_TOOLBOX_ROOT 覆盖后 ProxyCommand 没有跟着换根'
  printf '%s\n' "$out" | head -n 3 | indent
fi
v1_root='/opt/sandbox-git'
if out="$(SANDBOX_TOOLBOX_ROOT="$custom_root" bash -c "$(declare -f probe_ssh_proxy_path); probe_ssh_proxy_path")" \
   && printf '%s\n' "$out" | grep -qF "${v1_root}/"; then
  bad "反例不成立：覆盖根之后 ProxyCommand 仍落在 v1 的 ${v1_root}（硬编码没拆掉）"
else
  ok "反例成立：覆盖根之后 ProxyCommand 不落在 v1 的 ${v1_root}"
fi

# ③ 负向：没有代理地址时 ssh proxy 助手必须**非 0 退出并说明原因**（绝不静默"连上了"的假象）
if out="$(env -u SANDBOX_SSH_PROXY_URL -u HTTPS_PROXY -u https_proxy -u HTTP_PROXY -u http_proxy \
            /opt/toolbox/bin/ssh-proxy-doubulea.mjs example.invalid 22 2>&1)"; then
  bad '反例不成立：没有代理地址时 ssh proxy 助手居然退出码 0'
else
  if printf '%s\n' "$out" | grep -q 'no proxy configured'; then
    ok '反例成立：没有代理地址 ⇒ 助手非 0 退出并说明原因'
  else
    bad '反例不成立：退出码非 0 但没说明"没有代理配置"'
    printf '%s\n' "$out" | head -n 3 | indent
  fi
fi
# ④ 行为级负向：没有后端 env 时 credential helper 必须**安静退出**（绝不吐半截凭据）
check 'credential helper 无后端 env 时安静退出（不输出任何凭据）' \
  bash -c 'out="$(printf "protocol=https\nhost=x\n" | env -u SANDBOX_BACKEND_URL -u SANDBOX_TOKEN /opt/toolbox/bin/git-credential-doubulea.mjs get)"; test -z "$out" && echo ok'

# ── 4. 与 v1 一致的负向约束 ─────────────────────────────────────────────
section '负向约束'
# ⚠️ 本制品**刻意不装 pip**：pip 只在 python runtime 层（v1 的这条断言语义不变）。
check 'toolbox 制品刻意没有 pip（pip 只在 python runtime 层）' \
  bash -c '! command -v pip >/dev/null && ! command -v pip3 >/dev/null && ! python3 -m pip --version >/dev/null 2>&1 && echo ok'

# ── 汇总 ───────────────────────────────────────────────────────────────
if [ "$failures" -ne 0 ]; then
  printf '\n[FATAL] toolbox 自检未通过：%d 项（详见上方 [FAIL]）\n' "$failures" >&2
  exit 1
fi
printf '\n[OK] toolbox 自检全部通过\n'
