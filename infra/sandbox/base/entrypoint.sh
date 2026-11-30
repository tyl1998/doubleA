#!/usr/bin/env bash
# =====================================================================
# entrypoint.sh — 把**只读层里的 pi 配置**种到可写区，再把控制权交给 pi（P0-3-1）
#
# 【为什么必须有这一步 —— 构建期实测出来的，不是设计推演】
#   base 层原先把 `PI_CODING_AGENT_DIR` 直接指向只读的种子目录（`/opt/pi/agent`，
#   root 属主、agent 不可写）。镜像构建时跑 `pi --help` 拿到：
#
#     Warning: Invalid settings file /opt/pi/agent/settings.json:
#              EACCES: permission denied, mkdir '/opt/pi/agent/settings.json.lock'
#
#   ⇒ 两件事同时成立：① pi **读** settings.json 时会先在同目录加一把锁（`settings.json.lock`）；
#      ② 加不上锁时它把整个 settings.json 判成 **invalid 并忽略**（不是"跳过这一项"）。
#   后果是**静默**的：`sessionDir` / `defaultProjectTrust` / `enableInstallTelemetry` 三个键
#   全部不生效 —— 表现会变成"会话写到只读的 agent-dir 里失败""headless 弹信任提示"，
#   而排查方向完全指不到这里。（顺带一条教训：base 层那句 `pi --help > /dev/null`
#   把这条警告**吞掉了**，是在 toolkit 自检里复现才看见的。）
#
#   ⚠️ 因此"配置放只读层"这条（`子方案③` §五 1）的正确落法是**两步**：
#     **只读的种子 + 运行期种到可写区**，而不是"直接把 agent-dir 指到只读目录"。
#     而且这不是可选项：P0-3-3 起 rootfs 就是只读的（`--read-only`），
#     agent-dir 只可能落在 tmpfs 上 —— 播种这一步在那时**必然**存在。
#
# 【语义】
#   PI_AGENT_SEED     = 只读种子（镜像里烤好的那份，agent 不可写）
#   PI_CODING_AGENT_DIR = pi 实际使用的 agent-dir（**必须可写**）
#   两者相同时不做任何拷贝（允许有人故意把 agent-dir 指回种子目录，便于对照实验）。
#
# 【P0-3-4 加的第二步：生成 models.json】
#   模型池地址 / 模型名 / 协议都是**每会话才知道**的（前者来自 Provider 行、后者来自 Agent 行）
#   ⇒ 它们不可能烤在只读种子里，只能在容器启动时生成。生成用 `gen-models.mjs`：
#     · 输入是后端注入的 `DOUBULEA_LLM_*` 环境变量；
#     · **Key 只以 `${DOUBULEA_LLM_API_KEY}` 引用形式落盘**（pi 在请求期自己读环境变量）
#       ⇒ 磁盘上那份 models.json 永远不含 Key（`子方案③` §五 3 硬约束 1）；
#     · 什么都不传时**跳过**（退出码 0）—— 镜像要能直接 `docker run` 起来手工调试。
#   顺序不许动：必须在播种**之后**（种子里的 extensions/ 要先就位）、`exec pi` 之前。
#
# 【P1-25b-1：种子与生成器都不在本镜像里了】
#   设计稿 §5.3 把"高频变化"的东西移出 base：
#     · 种子（settings.json / extensions）→ `agent` 制品，由 host 物化后挂到 `PI_AGENT_SEED`；
#     · 生成器（gen-models.mjs）→ `agent-tools`，物化到 `PI_TOOLS_DIR`（默认 `/opt/pi-tools`）。
#   本脚本仍是 base 的**稳定**部分，只按两个 env 工作。两种"东西不在"的情况**都不能让容器起不来**：
#     ① 种子目录不存在（纯 base 镜像手工 run）⇒ 跳过播种，`exec pi` 照常（pi 会用默认 agent-dir）；
#     ② 生成器不存在（没物化 agent-tools）⇒ 打一行提示、跳过生成。
#   生产路径上两者都由 host 物化好（阶段 b-2 的 `agentBundle`），必须在容器 create 之前到位；
#   "物化失败 / 缺段"由 host 侧的校验负责（不交给本脚本 —— 这里静默继续只是为了让纯 base 镜像
#   可手工 run，不是生产路径的兜底）。
# =====================================================================

set -euo pipefail

SEED_DIR="${PI_AGENT_SEED:-/opt/pi/agent}"
AGENT_DIR="${PI_CODING_AGENT_DIR:-/tmp/pi-agent}"
TOOLS_DIR="${PI_TOOLS_DIR:-/opt/pi-tools}"
GEN_MODELS="$TOOLS_DIR/gen-models.mjs"

if [ "$AGENT_DIR" = "$SEED_DIR" ]; then
  # 对照实验的形态：agent-dir 指回只读种子 ⇒ 不播种、也不生成（写进去必然 EACCES）
  echo "[pi-models] 跳过：PI_CODING_AGENT_DIR 指向只读种子目录（$SEED_DIR），不生成 models.json"
  exec pi "$@"
fi

if [ -d "$SEED_DIR" ]; then
  mkdir -p "$AGENT_DIR"
  # `-a` 保留目录结构与权限、`-n` 不覆盖已存在的文件 ⇒ 幂等（可重入；容器内 agent-dir 本身就
  # 是一次性的，但重入性让"在活容器里手动再跑一次"也安全）。
  cp -an "$SEED_DIR/." "$AGENT_DIR/"
else
  echo "[pi-agent] 跳过播种：种子目录不存在（$SEED_DIR；纯 base 镜像的形态，agent 制品由 host 物化）"
  mkdir -p "$AGENT_DIR"
fi

# ⚠️ 生成器在 agent-tools 制品里（P1-25b-1）；不存在时**不让容器起不来**，只跳过并说明。
if [ -f "$GEN_MODELS" ]; then
  node "$GEN_MODELS"
else
  echo "[pi-models] 跳过：生成器不存在（$GEN_MODELS；agent-tools 由 host 物化）"
fi

exec pi "$@"
