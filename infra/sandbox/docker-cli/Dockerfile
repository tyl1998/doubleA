# syntax=docker/dockerfile:1
# ═══════════════════════════════════════════════════════════════════════
# doubulea-sandbox-docker-cli —— docker CLI + buildx 的**独立 OCI 制品**（P1-25b-8）
#
# 依据：实施计划 P1-25b-8 交付 1 / b-5 边界（docker-cli 由**部署模板**按 digest 起，host 只探测）。
#
# 【这个镜像是什么】
#   · `docker:<pin>-cli`（只有 CLI，没有 daemon） + **pin 的 buildx 二进制**；
#   · 非 root（uid 10001）；需要 docker.sock 的组由部署方 `--group-add` 下发；
#   · 默认命令校验 client / buildx 后 `sleep infinity`（部署模板可覆盖为"把二进制拷进共享卷"）。
#
# ⚠️ buildx **不依赖** `docker/buildx-bin` 在线 mirror（本机实测 daocloud 403）：用固定 URL +
#    sha256 校验下载。版本与 sha256 的单一来源是 `infra/sandbox/versions.mjs`（release:build 通过
#    `--build-arg` 注入；下面的默认值与它逐字一致，C16 会核对）。
#
# 【构建】唯一入口 `pnpm release:build -- --only infraDockerCli`（digest 回写 `release.json.infra.dockerCli`）。
# ═══════════════════════════════════════════════════════════════════════

ARG DOCKER_CLI_IMAGE=docker:27.3.1-cli
FROM ${DOCKER_CLI_IMAGE}

ARG BUILDX_VERSION=v0.17.1
ARG BUILDX_SHA256_AMD64=aa7a9778349e1a8ace685e4c51a1d33e7a9b0aa6925d1c625b09cb3800eba696
ARG BUILDX_SHA256_ARM64=de05dccd47932eb9fd6e63781ab29d2b0b2c834bbdd19b51d7ea452b1fe378d3
ARG TARGETARCH

RUN apk add --no-cache ca-certificates curl \
 && arch="${TARGETARCH:-$(uname -m)}" \
 && case "$arch" in \
      amd64|x86_64) buildx_arch=amd64; buildx_sha="$BUILDX_SHA256_AMD64" ;; \
      arm64|aarch64) buildx_arch=arm64; buildx_sha="$BUILDX_SHA256_ARM64" ;; \
      *) echo "不支持的架构：$arch" >&2; exit 1 ;; \
    esac \
 && mkdir -p /usr/local/libexec/docker/cli-plugins \
 && curl -fsSL -o /usr/local/libexec/docker/cli-plugins/docker-buildx \
      "https://github.com/docker/buildx/releases/download/${BUILDX_VERSION}/buildx-${BUILDX_VERSION}.linux-${buildx_arch}" \
 && echo "${buildx_sha}  /usr/local/libexec/docker/cli-plugins/docker-buildx" | sha256sum -c - \
 && chmod 0755 /usr/local/libexec/docker/cli-plugins/docker-buildx \
 && docker --version \
 && docker buildx version

RUN adduser -D -u 10001 -h /home/doubulea -s /sbin/nologin doubulea

COPY selfcheck.sh /usr/local/bin/docker-cli-selfcheck.sh
RUN chmod 0755 /usr/local/bin/docker-cli-selfcheck.sh \
 && /usr/local/bin/docker-cli-selfcheck.sh

USER doubulea
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD docker --version >/dev/null || exit 1

CMD ["sh", "-c", "docker --version && docker buildx version && exec sleep infinity"]