#!/bin/sh
# docker-cli 制品自检（P1-25b-8）：client 与 buildx 都必须可用（**不需要** docker daemon）。
set -eu

fail() { printf 'docker-cli selfcheck: %s\n' "$1" >&2; exit 1; }

docker --version >/dev/null 2>&1 || fail 'docker CLI 不可用'
docker buildx version >/dev/null 2>&1 || fail 'docker buildx 插件不可用'

test -x /usr/local/libexec/docker/cli-plugins/docker-buildx || fail 'buildx 插件不在 /usr/local/libexec/docker/cli-plugins'

printf 'docker-cli selfcheck: ok（%s；%s）\n' "$(docker --version)" "$(docker buildx version)"