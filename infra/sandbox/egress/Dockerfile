# syntax=docker/dockerfile:1
# ═══════════════════════════════════════════════════════════════════════
# doubulea-sandbox-egress —— 沙箱出口①的**独立 OCI 制品**（P1-25b-8）
#
# 依据：实施计划 P1-25b-8 交付 1 / 设计稿 §5.1（侧车是独立制品，"改它不重建 host"）/
#      §9（策略由控制面下发、代理 5s 热重载）。
#
# 【这个镜像是什么】
#   · node 22 slim + `egress-proxy.mjs` + tini；
#   · 策略文件挂载点固定 `/run/doubulea-egress/policy.json`（host 写、本容器只读挂载）；
#   · **初始无策略即 deny ['*']**（v2 语义；策略到齐后 ≤5s 热重载生效）。
#
# 【构建】唯一入口 `pnpm release:build -- --only infraEgress`（digest 回写 `release.json.infra.egress`）。
#   ⚠️ 不要手敲 `docker build` 后声称已发布 —— 全链路只认 top digest。
# ═══════════════════════════════════════════════════════════════════════

ARG NODE_IMAGE=node:22-bookworm-slim
FROM ${NODE_IMAGE}

ENV EGRESS_PORT=3128 \
    EGRESS_LISTEN_HOST=0.0.0.0 \
    EGRESS_POLICY_FILE=/run/doubulea-egress/policy.json \
    EGRESS_POLICY_REFRESH_MS=5000

# tini：`docker stop` 的 SIGTERM 能直达 node；ca-certificates：CONNECT 到上游的 TLS 不在本进程，
# 但审计 / 后续扩展可能需要 —— 保留与 host 镜像一致的最小基线。
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini ca-certificates \
 && rm -rf /var/lib/apt/lists/*

RUN groupadd --gid 10001 doubulea \
 && useradd --uid 10001 --gid 10001 --create-home --shell /usr/sbin/nologin doubulea \
 && install -d -o doubulea -g doubulea -m 0755 /run/doubulea-egress

WORKDIR /app
COPY egress-proxy.mjs /app/egress-proxy.mjs
COPY selfcheck.sh /usr/local/bin/egress-selfcheck.sh

# 构建期自检：无策略 ⇒ 全拒；写策略后 ≤5s 热重载生效（**不依赖外网**，只看 /healthz 的判定状态）
RUN chmod 0755 /usr/local/bin/egress-selfcheck.sh /app/egress-proxy.mjs \
 && /usr/local/bin/egress-selfcheck.sh

USER doubulea
EXPOSE 3128
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD node -e "fetch('http://127.0.0.1:3128/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "/app/egress-proxy.mjs"]