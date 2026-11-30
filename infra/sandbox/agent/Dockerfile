# 沙箱 agent 制品（P1-25b-1）—— 依据 `docs/子方案/沙箱制品与部署解耦.md` §5.1 / §5.3
#
# ⚠️ 同 base/toolbox：**刻意不写 `# syntax=docker/dockerfile:1`**（未用 BuildKit 独有语法；
#    理由详见 base/Dockerfile 头部）。
# ═══════════════════════════════════════════════════════════════════════════
# 【这一层装什么（两段，设计稿 §5.3）】
#   · **agent-seed** = pi 的 extensions / settings（原 base 的 `/opt/pi/agent` 只读种子）
#                     → host 物化后挂到容器 `/opt/pi/agent`（`PI_AGENT_SEED`）；
#   · **agent-tools** = `gen-models.mjs` 等运行期生成器
#                     → host 物化后放到容器 **`/opt/pi-tools`**（**不能**落进 `/opt/pi/agent`：
#                       那里是 pi 的配置目录，放进去会被 pi 当成配置资源扫描）。
#   两段都烤在本镜像里（`/opt/pi/agent` 与 `/opt/pi-tools`），由 host 的 `agentBundle` 分别
#   `docker cp` 物化（阶段 b-2 实现）；base 的 `entrypoint.sh` 只认 `/opt/pi-tools/gen-models.mjs`。
#
# 【为什么从 base 里搬出来】
#   base 从"策略稳定"的系统层退化成"一改扩展就重建全部 runtime 变体"的放大器（设计稿 §2）。
#   拆出来后：改扩展 = 只重发本制品；容器复用判据里 `doubulea.agent` 记本制品 digest。
#
# 【为什么 FROM base 而不是 FROM scratch】
#   本层要在**构建期**真跑 `node --check`、`pi --help`、generator 的正反例自检（同 v1 的
#   toolkit 自检口径：构建期红掉比运行期静默便宜）。那需要 base 里的 node / pi。
#   ⚠️ 本层**不装任何系统包**（apt 一行都没有）—— 工具在 toolbox 制品里。
#
# ⚠️ 不要手敲 docker build：`BASE_IMAGE` 由 `release/lib/sandbox-plan.mjs` 注入为
#    `{baseRepo}@{baseDigest}`。
# ═══════════════════════════════════════════════════════════════════════════

ARG BASE_IMAGE
FROM ${BASE_IMAGE}

USER root

# ── 1. agent-seed（extensions / settings）───────────────────────────────
#   三条刻意的决定（与 v1 base 第 5 节一致）：
#   ① **根属主 + 0755/0644 ⇒ agent 可读不可写**：种子属于制品、不属于会话；
#   ② **里面没有 `auth.json`**：模型 Key 一律走容器环境变量注入；
#   ③ **没有 gen-models.mjs**：生成器属于 agent-tools（`/opt/pi-tools`），见第 2 节。
COPY pi-agent/ /opt/pi/agent/
RUN set -eux; \
    chown -R root:root /opt/pi/agent; \
    find /opt/pi/agent -type d -exec chmod 0755 {} +; \
    find /opt/pi/agent -type f -exec chmod 0644 {} +; \
    test -f /opt/pi/agent/settings.json; \
    test -f /opt/pi/agent/extensions/mcp-bridge/index.ts; \
    test -f /opt/pi/agent/extensions/workspace/index.ts; \
    test -f /opt/pi/agent/extensions/skills/index.ts; \
    test -f /opt/pi/agent/extensions/skills/contract.ts; \
    test ! -e /opt/pi/agent/gen-models.mjs; \
    test ! -e /opt/pi/agent/auth.json

# ── 2. agent-tools（gen-models 等）─────────────────────────────────────
#   ⚠️ 放 `/opt/pi-tools`（**不是** `/opt/pi/agent`）：后者是 agent-dir 的种子，往里放东西会被
#   播种进运行期 agent-dir，让 pi 把我们的脚本当成它的配置资源。base 的 `entrypoint.sh`
#   已改为调用 `/opt/pi-tools/gen-models.mjs`（P1-25b-1）。
COPY tools/ /opt/pi-tools/
RUN set -eux; \
    chown -R root:root /opt/pi-tools; \
    find /opt/pi-tools -type f -exec chmod 0755 {} +; \
    node --check /opt/pi-tools/gen-models.mjs; \
    test -f /opt/pi-tools/gen-models.mjs

# ── 3. 自检脚本（构建期真跑；也能在活容器里重跑）────────────────────────
COPY selfcheck.sh /opt/agent-selfcheck.sh
RUN set -eux; chmod 0755 /opt/agent-selfcheck.sh

USER agent

# 末步：**agent 制品自检** —— 种子可读不可写、扩展可作 ESM 求值、generator 正反例成对。
RUN /opt/agent-selfcheck.sh
