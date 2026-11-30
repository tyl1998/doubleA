/**
 * 运行环境选择器的**纯投影**（P1-25c-4）—— 环境列表 / 状态 / 选中后的动作。
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §7.4（`canBuild` = builder 在线；未安装标可构建；
 *       选中环境即构建）与实施计划 P1-25c-4。
 *
 * 为什么抽成纯函数：这几条判据错了**不会报错**，只会安静地误导用户：
 *   · 把"没装"说成"已就绪" ⇒ 选中后开流 409；
 *   · 没有 builder 时仍把未安装项画成可点 ⇒ 点了只得到一句"构建失败"；
 *   · `none` 与"空环境"重复列出 ⇒ 用户以为有两个不同的空环境。
 */

import { SANDBOX_VARIANT_EMPTY, type SandboxInstanceRuntimeItem, type SandboxRuntimeCatalogItem } from '@doubulea/shared'

/** 安装态只分两种；「能不能构建」是能力，不是状态 */
export type RuntimeChoiceState = 'installed' | 'pending'

export interface RuntimeChoice {
  id: string
  label: string
  state: RuntimeChoiceState
  /** `pending` 时是否有在线 builder（决定点击是构建还是只提示）；`installed` 时无意义 */
  canBuild: boolean
  /** 已安装该变体的 host（`installed` 时有意义） */
  hosts: string[]
  /** 目录来源（legacy 本机探测 = `local`） */
  source: 'release' | 'dynamic' | 'local'
}

/** 单项目录项 → 安装态（未安装 = 待安装，与 builder 在不在线无关） */
export function runtimeChoiceStateOf(installed: boolean): RuntimeChoiceState {
  return installed ? 'installed' : 'pending'
}

/**
 * 合并"控制面目录"与"实例心跳/本机探测"（两种后端都覆盖）。
 *
 * `catalog` 是新后端（host 模式）给的**全集**；`instances[]` 是旧后端的能力并集。
 * 同一个 id 两处都出现时以"已安装"为准（并合并 host / 实例名）。
 */
export function mergeRuntimeChoices(input: {
  catalog?: readonly SandboxRuntimeCatalogItem[]
  instances?: readonly SandboxInstanceRuntimeItem[]
  canBuild: boolean
}): RuntimeChoice[] {
  const byId = new Map<string, RuntimeChoice>()
  const add = (choice: RuntimeChoice): void => {
    const existing = byId.get(choice.id)
    if (existing === undefined) {
      byId.set(choice.id, choice)
      return
    }
    const hosts = [...new Set([...existing.hosts, ...choice.hosts])].sort((left, right) => left.localeCompare(right))
    const installed = existing.state === 'installed' || choice.state === 'installed'
    const rank = { release: 0, dynamic: 1, local: 2 } as const
    byId.set(choice.id, {
      ...existing,
      hosts,
      state: runtimeChoiceStateOf(installed),
      canBuild: existing.canBuild || choice.canBuild,
      source: rank[existing.source] <= rank[choice.source] ? existing.source : choice.source,
    })
  }
  for (const item of input.catalog ?? []) {
    if (item.id === SANDBOX_VARIANT_EMPTY) continue
    add({
      id: item.id,
      label: item.label,
      state: runtimeChoiceStateOf(item.installed),
      canBuild: item.buildable,
      hosts: [...item.hosts],
      source: item.source,
    })
  }
  for (const instance of input.instances ?? []) {
    for (const entry of instance.runtimes) {
      if (entry.id === SANDBOX_VARIANT_EMPTY) continue
      add({
        id: entry.id,
        label: entry.label,
        state: 'installed',
        canBuild: input.canBuild,
        hosts: [instance.instanceId],
        source: 'local',
      })
    }
  }
  return [...byId.values()].sort((left, right) => left.id.localeCompare(right.id))
}

/** 点击一项时该做什么（installed ⇒ 直接选用；pending 有 builder ⇒ 先构建；否则只提示） */
export function runtimeChoiceAction(choice: RuntimeChoice): 'select' | 'build' | 'blocked' {
  if (choice.state === 'installed') return 'select'
  return choice.canBuild ? 'build' : 'blocked'
}