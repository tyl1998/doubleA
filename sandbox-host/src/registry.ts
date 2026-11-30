/**
 * registry 通路（P1-25b-2；设计稿 §3.3「host 拉镜像的网络通路」/ b 文件级清单
 * 「`sandbox-host/src/registry.ts` + `HOST_ALLOWED_REGISTRIES` / 只读 token 注入」）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * host 是**唯一**执行 `docker pull` 的地方 ⇒ 它怎么到 registry 必须写得死
 * ─────────────────────────────────────────────────────────────────────
 *   · **直连白名单**（推荐）：registry 域名必须在 `HOST_ALLOWED_REGISTRIES` 里，host 不直连公网；
 *   · **经控制面代理**（registry 只在控制面侧可达）：`GET {HOST_REGISTRY_PROXY_URL}/{repo}/manifests/{digest}`
 *     由控制面流式转发 —— 那属于**验证制品是否存在 / 读平台覆盖**，本文件负责拼 URL；
 *     `docker` 自己的 pull 仍走直连（`docker pull` 不接受"先 GET 再落盘"的形态，见 §3.3 的通路表）。
 *
 * ★ 本文件**不做任何判断之外的 IO**：它产出"该不该拉 / 拉哪个引用 / 怎么鉴权 / 用哪个通路"，
 *   真 `docker pull` 在 `artifacts/puller.ts`。分开的理由：回归脚本要在**没有 docker、
 *   没有网络**的机器上逐条验"白名单 / 前缀 / 反射"这些判据。
 *
 * ⚠️ 凭据只读：host 的 registry 账号**只**覆盖制品仓库前缀，与 builder / release 的写凭据分离（§9）。
 */

import { digestDirName, imageRefWithDigest, isContainerDigest } from '@doubulea/shared'

/** registry 主机（`host` 或 `host:port`）—— 与 `config.ts#registryHostSchema` 同形，这里是纯字符串判据 */
export function isRegistryHost(value: string): boolean {
  const trimmed = value.trim()
  if (trimmed === '') return false
  if (/[/@\s]/u.test(trimmed)) return false
  const [hostPart, portPart, ...rest] = trimmed.split(':')
  if (rest.length > 0) return false
  if (hostPart === undefined || hostPart === '') return false
  if (portPart !== undefined && !/^[0-9]{1,5}$/u.test(portPart)) return false
  return /^[A-Za-z0-9.\-_]+$/u.test(hostPart)
}

/**
 * 把 `repo` 拆成 `{registry, path}`。
 *
 * 规则（与 docker 自己的解析一致，**只取第一段**当 registry）：
 *   · `registry.example.com/doubulea/sandbox-toolbox` ⇒ `{registry:'registry.example.com', path:'doubulea/sandbox-toolbox'}`；
 *   · `doubulea/sandbox-toolbox`（无 registry）⇒ `{registry:undefined, path:...}`；
 *   · `localhost:5000/x` ⇒ registry 是 `localhost:5000`（**第一段带端口或点** 才算 registry，
 *     与 docker 的 "first segment contains '.' or ':' or is localhost" 规则同款）。
 */
export function splitRepoRef(repo: string): { registry: string | undefined; path: string } {
  const segments = repo.split('/')
  const first = segments[0] ?? ''
  const looksLikeRegistry = segments.length > 1 && (first.includes('.') || first.includes(':') || first === 'localhost')
  if (!looksLikeRegistry) return { registry: undefined, path: repo }
  return { registry: first, path: segments.slice(1).join('/') }
}

/** 一次拉取的**判定结果**（`ok:false` 时 `reason` 给人看，不抛） */
export type RegistryPullTarget =
  | {
      ok: true
      /** `{repo}@{digest}` —— 交给 `docker pull` 的引用 */
      ref: string
      repo: string
      digest: string
      registry: string | undefined
      path: string
      /** `docker login` 的凭据（空 = 匿名） */
      auth: { username: string; password: string } | undefined
      /** 验证通路：`direct` = 直连白名单；`proxy` = 控制面流式代理（仅验证） */
      via: 'direct' | 'proxy'
      /** 代理通路下验证 manifest 的 URL（`via=proxy` 时非空） */
      proxyManifestUrl: string | undefined
    }
  | {
      ok: false
      reason: 'invalid-digest' | 'missing-repo' | 'registry-not-allowed' | 'registry-unparseable'
      detail: string
    }

/**
 * 判定"能不能拉这个制品、拉哪个引用、用哪个通路"（**纯函数**）。
 *
 * @param input.repo         `release.json.build.repos` 给出的镜像仓库（可含 registry 前缀）
 * @param input.digest       top digest（`sha256:<64 hex>`）
 * @param input.registries   配置（白名单 / 只读凭据）
 * @param input.proxy        控制面代理（给了它 ⇒ 用它能做 §3.3 的第二条通路验证）
 */
export function resolveRegistryPullTarget(input: {
  repo: string | undefined
  digest: string
  registries: { allowed: readonly string[]; username?: string | undefined; password?: string | undefined }
  proxy?: { url: string; token?: string | undefined } | undefined
}): RegistryPullTarget {
  if (!isContainerDigest(input.digest)) {
    return { ok: false, reason: 'invalid-digest', detail: `不是合法的 top digest：${input.digest}` }
  }
  const repo = input.repo?.trim() ?? ''
  if (repo === '') {
    return {
      ok: false,
      reason: 'missing-repo',
      detail: '没有 repo：调用方必须给出完整仓库名（`release.json.build.repos`；缺省时用 HOST_ARTIFACT_REPO_PREFIX 拼好再传进来）',
    }
  }
  const { registry, path } = splitRepoRef(repo)
  if (path === '') return { ok: false, reason: 'registry-unparseable', detail: `repo 只有 registry 没有仓库名：${repo}` }

  // 白名单判据：**有 registry 段** ⇒ 必须逐字命中白名单；**没有** ⇒ 只有配了前缀（= 私有 registry 的简写）
  // 且白名单为空时才允许（本机 registry / 匿名拉取）。这一条防的是"把 repo 写成裸名绕过白名单"。
  const allowed = registry !== undefined && input.registries.allowed.includes(registry)
  const anonymousLocal = registry === undefined && input.registries.allowed.length === 0
  /**
   * 白名单外的仓库**仍然可以走控制面代理**（设计稿 §3.3 通路表的第二行）。
   *
   * ⚠️ 判据是"有 registry 段 + 配了代理"，**不是**"白名单为空"：白名单是"我可以直连"的清单，
   *    代理是"我直连不到就走控制面"。把两者混成一条（只有白名单为空才走代理）会让
   *    "白名单里只有内网 registry、制品却在另一个仓库"这种最常见的情况直接失败。
   */
  const viaProxy = !allowed && registry !== undefined && input.proxy !== undefined
  if (!allowed && !anonymousLocal && !viaProxy) {
    return {
      ok: false,
      reason: 'registry-not-allowed',
      detail:
        registry === undefined
          ? `repo 没有 registry 段（${repo}），而 HOST_ALLOWED_REGISTRIES 非空 —— 不在白名单外发起 TLS（§3.3）`
          : `registry ${registry} 不在 HOST_ALLOWED_REGISTRIES（${input.registries.allowed.join(', ') || '空'}）里`,
    }
  }

  const auth =
    input.registries.username === undefined || input.registries.password === undefined
      ? undefined
      : { username: input.registries.username, password: input.registries.password }
  const via: 'direct' | 'proxy' = allowed ? 'direct' : 'proxy'
  const proxyManifestUrl =
    input.proxy === undefined || !viaProxy
      ? undefined
      : `${input.proxy.url.replace(/\/+$/u, '')}/${path}/manifests/${input.digest}`

  return {
    ok: true,
    ref: imageRefWithDigest(repo, input.digest),
    repo,
    digest: input.digest,
    registry,
    path,
    auth,
    via,
    proxyManifestUrl,
  }
}

/**
 * `RepoDigests` / `RepoDigests`-like 列表里找**本仓库**的 digest（同仓库优先）。
 *
 * 为什么不直接取第一条：同一镜像可能被打了多个 repo 标签（`doubulea/sandbox-base` 与
 * `registry.local/doubulea/sandbox-base`），取错那条会让"验签后的 digest"与"实际装的镜像"不是一件事。
 *
 * ⚠️ **不做大小写归一**（`imageDigest.ts` 同口径）：digest 的 hex 是小写，但 repo 路径可以是混合大小写；
 *    大小写不同就是不同的仓库，不猜。
 */
export function pickRepoDigest(repoDigests: readonly string[] | undefined, repo: string): string | undefined {
  if (repoDigests === undefined || repoDigests.length === 0) return undefined
  const wanted = `${repo}@`
  for (const entry of repoDigests) {
    if (entry.startsWith(wanted)) {
      const digest = entry.slice(wanted.length)
      if (isContainerDigest(digest)) return digest
    }
  }
  return undefined
}

/**
 * 制品仓库的**规范化键**（GC 引用计数与 `catalog` 上报共用）。
 *
 * 为什么不是直接用 `repo`：`registry.example.com/a/b` 与 `example.com:443/a/b` 指向同一个仓库，
 * 而 GC 若把它们当两个键就会**多留一份字节**（不致命）或**删掉别人在用的目录**（致命）。
 * 所以这里只做**保守归一**：去掉默认端口 `:443` / `:80`、其余逐字保留（大小写也不动）。
 */
export function registryRepoKey(repo: string): string {
  const { registry, path } = splitRepoRef(repo.trim())
  if (registry === undefined) return path
  const normalized = registry.replace(/:(?:443|80)$/u, '')
  return `${normalized}/${path}`
}

/** 制品在宿主上的**目录名**（`{toolboxRoot}/{digestDir}`）—— 单一来源在 `shared#digestDirName` */
export function artifactDirName(digest: string): string {
  return digestDirName(digest)
}
