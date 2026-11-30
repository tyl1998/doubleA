/**
 * 沙箱 host 管理接口（P1-25b-7）
 *
 * | 端点 | 成功响应的 `data` |
 * |------|------------------|
 * | `GET  /api/admin/sandbox/hosts` | `SandboxHostsResult`（注册值 + 摘流标记 + 控制面期望制品） |
 * | `GET  /api/admin/sandbox/hosts/:hostId` | `SandboxHostDetail`（实时 health / sidecars / artifacts） |
 * | `POST /api/admin/sandbox/hosts/:hostId/drain` | `SandboxHostDrainResult`（写 / 清摘流标记） |
 * | `POST /api/admin/sandbox/hosts/:hostId/bootstrap` | `SandboxHostBootstrapResult`（逐项补拉结果） |
 *
 * 权限：**仅 ADMIN**。注册值仍由各 host 心跳写入；唯一的两个写操作是「摘流」与「补拉制品」——
 * 前者只写 `sandbox:host-drain:{hostId}`（控制面调度读它），后者只经 host API 拉取制品。
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
  SandboxHostBootstrapResult,
  SandboxHostDetail,
  SandboxHostDrainResult,
  SandboxHostsResult,
  SandboxObservabilityResult,
} from '@doubulea/shared'

import { request } from './client.js'

export const SANDBOX_HOSTS_QUERY_KEY = ['sandbox-hosts'] as const
export const SANDBOX_OBSERVABILITY_QUERY_KEY = ['sandbox-observability'] as const

function hostDetailKey(hostId: string): readonly unknown[] {
  return [...SANDBOX_HOSTS_QUERY_KEY, hostId]
}

export function fetchSandboxHosts(): Promise<SandboxHostsResult> {
  return request<SandboxHostsResult>('/api/admin/sandbox/hosts')
}

/**
 * P1-25f-3 观测聚合（仅 ADMIN，只读）：契约偏斜 / 容量队列 / egress 滞后 / 构建审计。
 *
 * 后端有 10s 缓存 + 单飞；页面 15s 一刷即可（比列表略慢，避免把 host / builder 调用推高）。
 */
export function useSandboxObservability(refetchIntervalMs = 15_000) {
  return useQuery({
    queryKey: SANDBOX_OBSERVABILITY_QUERY_KEY,
    queryFn: () => request<SandboxObservabilityResult>('/api/admin/sandbox/observability'),
    refetchInterval: refetchIntervalMs,
  })
}

/** 列表 10s 一刷（与实例页同量级：host 上下线受 `3 × 心跳` 约束，刷得更快也看不到更新的事实） */
export function useSandboxHosts(refetchIntervalMs = 10_000) {
  return useQuery({
    queryKey: SANDBOX_HOSTS_QUERY_KEY,
    queryFn: fetchSandboxHosts,
    refetchInterval: refetchIntervalMs,
  })
}

/** 单台实时明细：只在展开那一行时挂载（`enabled` 由页面传） */
export function useSandboxHostDetail(hostId: string, options: { enabled: boolean }) {
  return useQuery({
    queryKey: hostDetailKey(hostId),
    queryFn: () => request<SandboxHostDetail>(`/api/admin/sandbox/hosts/${encodeURIComponent(hostId)}`),
    enabled: options.enabled,
    refetchInterval: options.enabled ? 15_000 : false,
  })
}

/** 摘流 / 恢复：写完后立刻重拉列表（"还没生效"的窗口尽量缩小，热路径仍由下次心跳决定） */
export function useSetSandboxHostDrained() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: { hostId: string; drained: boolean }) =>
      request<SandboxHostDrainResult>(`/api/admin/sandbox/hosts/${encodeURIComponent(input.hostId)}/drain`, {
        method: 'POST',
        body: { drained: input.drained },
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: SANDBOX_HOSTS_QUERY_KEY })
    },
  })
}

/** 补拉制品：结果面板自持；成功后刷新列表与明细（host 重新自检后 `ready` 会变） */
export function useBootstrapSandboxHost() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (hostId: string) =>
      request<SandboxHostBootstrapResult>(`/api/admin/sandbox/hosts/${encodeURIComponent(hostId)}/bootstrap`, {
        method: 'POST',
      }),
    onSuccess: (_result, hostId) => {
      void queryClient.invalidateQueries({ queryKey: SANDBOX_HOSTS_QUERY_KEY })
      void queryClient.invalidateQueries({ queryKey: hostDetailKey(hostId) })
    },
  })
}