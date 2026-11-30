# syntax=docker/dockerfile:1
# ═══════════════════════════════════════════════════════════════════════
# doubulea-sandbox-relay —— 沙箱出口②（容器 → 控制面）的**独立 OCI 制品**（P1-25b-8）
#
# 依据：实施计划 P1-25b-8 交付 1 / b-5 的边界（relay 由**部署模板**按 digest 起、host 只探测）。
#
# 【这个镜像是什么】
#   · node 22 slim + `sandbox-relay.mjs`（裸 TCP 双向转发，目标由 `RELAY_TARGET_*` 固定）；
#   · 不做鉴权（身份校验在后端 `x-sandbox-token`）；不对已建立连接设 idle 超时。
#
# 【构建】唯一入口 `pnpm release:build -- --only infraRelay`（digest 回写 `release.json.infra.relay`）。
# ═══════════════════════════════════════════════════════════════════════

ARG NODE_IMAGE=node:22-bookworm-slim
FROM ${NODE_IMAGE}

ENV RELAY_LISTEN_HOST=0.0.0.0 \
    RELAY_LISTEN_PORT=13001 \
    RELAY_TARGET_HOST=host.docker.internal

RUN apt-get update \
 && apt-get install -y --no-install-recommends tini ca-certificates \
 && rm -rf /var/lib/apt/lists/*

RUN groupadd --gid 10001 doubulea \
 && useradd --uid 10001 --gid 10001 --create-home --shell /usr/sbin/nologin doubulea

WORKDIR /app
COPY sandbox-relay.mjs /app/sandbox-relay.mjs
COPY selfcheck.sh /usr/local/bin/relay-selfcheck.sh

# 构建期自检：监听 → 转发 → 断连重试（本机回环，不依赖外网 / 不依赖 docker daemon）
RUN chmod 0755 /usr/local/bin/relay-selfcheck.sh /app/sandbox-relay.mjs \
 && /usr/local/bin/relay-selfcheck.sh

USER doubulea
EXPOSE 13001
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD node -e "const net = require('node:net'); const port = Number(process.env.RELAY_LISTEN_PORT || 13001); const socket = net.connect({ host: '127.0.0.1', port }, () => { socket.end(); process.exit(0) }); socket.on('error', () => process.exit(1)); setTimeout(() => process.exit(1), 2000)"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "/app/sandbox-relay.mjs"]