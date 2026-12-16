/**
 * 第三列（工作区 IDE 面板）宽度拖拽（P1-9 · R12；P1-15 · 宽度记忆）
 *
 * 依据：`03` §六 的 hook 纪律（`useMinuteTick.ts` 同款：把"带副作用的时序/手势"收进一个 hook，
 * 让 `ChatPage` 只拿到 `width + 一个 pointerdown`）；`子方案/聊天主页与信息架构改造.md` §七 5
 * （"面板宽度写入 `localStorage`，刷新恢复，替代刷新回默认"）。
 *
 * ⚠️ 宽度只是**客户端选择**，不进 store、不落库：它不影响任何人机共享的真相。
 * 但**要能刷新恢复** ⇒ 存 `localStorage`。键按会话（`storageKey` = 会话 id）——
 * 一个会话的 Code 工作区宽度带到另一个会话是没有道理的（两处文件树 / 编辑器宽度需求不同）。
 *
 * 拖拽时在 `window` 上挂 move/up（而不是元素上），否则指针移出 6px 的把手就丢事件。
 */

import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'

import {
  clampWorkspaceExplorerWidth,
  clampWorkspacePanelWidth,
  shouldCollapseWorkspacePanel,
  workspaceDragReachesChatMin,
  WORKSPACE_EXPLORER_DEFAULT_W,
  WORKSPACE_PANEL_DEFAULT_W,
} from './workspaceModel.js'

export interface WorkspacePanelResize {
  /** 当前面板宽度（px） */
  width: number
  /** 正在拖拽（把手高亮用） */
  dragging: boolean
  /** 绑在左侧把手上的 `onPointerDown` */
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void
  /** 预设宽度（专注态切换时用；内部会夹到合法区间并持久化） */
  setWidth: (width: number) => void
}

function viewportWidth(): number {
  return typeof window === 'undefined' ? 1440 : window.innerWidth
}

/**
 * 计算夹取用的"可用宽度"：优先用**实测的聊天主区容器宽度**（`ChatPage` 用 ResizeObserver 量出来），
 * 否则退回视口宽度。⚠️ 必须用容器宽度而不是视口宽度 —— 聊天主区左侧还有会话栏，
 * 用视口宽度会把面板上限估大、把对话区挤到比最小宽度还窄。
 */
function boxWidthOf(containerWidth: number | undefined): number {
  return containerWidth !== undefined && containerWidth > 0 ? containerWidth : viewportWidth()
}

/** `localStorage` 键前缀（按会话存；改前缀 = 所有人的宽度记忆作废一次，故固定） */
const STORAGE_PREFIX = 'doubulea.wsPanelW:'

function storageKeyOf(key: string | undefined): string | null {
  return key === undefined || key === '' ? null : `${STORAGE_PREFIX}${key}`
}

/** 读回记忆宽度（读不到 / 解析失败 / 越界 ⇒ `null`，由调用方回落到默认值） */
function readStoredWidth(key: string, boxWidth: number): number | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(key)
    if (raw === null) return null
    const value = Number.parseInt(raw, 10)
    if (!Number.isFinite(value)) return null
    return clampWorkspacePanelWidth(value, boxWidth)
  } catch {
    // 隐私模式 / 存储被禁用：读不到就当没有记忆（不抛、不影响对话）
    return null
  }
}

function writeStoredWidth(key: string, width: number): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(key, String(width))
  } catch {
    // 写不进去就算了（记忆是锦上添花，不该因此让拖拽报错）
  }
}

export function useWorkspacePanelResize(
  enabled: boolean,
  storageKey?: string,
  containerWidth?: number,
  /** 拖到下限以内时收起工作区（`ChatPage` 传 `setCodeFocus('chat')`） */
  onCollapse?: () => void,
  /** 拖到对话区最小宽度时收起左侧会话栏（给面板继续变宽腾空间） */
  onChatMinReached?: () => void,
): WorkspacePanelResize {
  const key = storageKeyOf(storageKey)
  const boxWidth = boxWidthOf(containerWidth)
  const [width, setWidth] = useState(() => {
    const stored = key === null ? null : readStoredWidth(key, boxWidth)
    return stored ?? clampWorkspacePanelWidth(WORKSPACE_PANEL_DEFAULT_W, boxWidth)
  })
  const [dragging, setDragging] = useState(false)
  const startRef = useRef({ x: 0, width: 0 })
  /** 回调放 ref：拖拽 effect 不因调用方每次渲染换个箭头函数而重建 */
  const onCollapseRef = useRef(onCollapse)
  onCollapseRef.current = onCollapse
  const onChatMinReachedRef = useRef(onChatMinReached)
  onChatMinReachedRef.current = onChatMinReached
  /** 本次拖拽已触发收起（收起后到底前不再重复调用 / 不再改宽度） */
  const collapsedRef = useRef(false)
  /** 本次拖拽已因"对话区到最小宽度"收过会话栏（只收一次） */
  const chatMinSqueezedRef = useRef(false)

  // 换会话 ⇒ 换记忆键，把该会话记下的宽度读回来（没有则回默认）
  useEffect(() => {
    if (key === null) return
    const stored = readStoredWidth(key, boxWidth)
    if (stored !== null) setWidth(stored)
    // 只在键变化时重读：拖拽期间的 setWidth 不该被这条 effect 覆盖
  }, [key])

  // 容器变窄 / 变宽 ⇒ 把当前宽度重新夹回合法区间（否则面板会吃掉对话区，或宽度越界）
  useEffect(() => {
    setWidth((current) => clampWorkspacePanelWidth(current, boxWidth))
  }, [boxWidth])

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (!enabled) return
      event.preventDefault()
      startRef.current = { x: event.clientX, width }
      collapsedRef.current = false
      chatMinSqueezedRef.current = false
      setDragging(true)
    },
    [enabled, width],
  )

  /** 预设宽度（专注态切换时调用）：夹到合法区间后写入，随后的持久化 effect 会记住它 */
  const setWidthClamped = useCallback(
    (next: number) => {
      setWidth(clampWorkspacePanelWidth(next, boxWidth))
    },
    [boxWidth],
  )

  // 拖拽期间：向左拖 ⇒ 变宽（把手在面板左缘）
  useEffect(() => {
    if (!dragging) return
    const onMove = (event: PointerEvent): void => {
      if (collapsedRef.current) return
      const delta = startRef.current.x - event.clientX
      const next = startRef.current.width + delta
      // 拖到下限以内 ⇒ 直接收起（不再夹在下限，否则把手看起来像卡住）
      if (shouldCollapseWorkspacePanel(next)) {
        collapsedRef.current = true
        setDragging(false)
        onCollapseRef.current?.()
        return
      }
      // 对话区已被压到最小宽 ⇒ 先收起左侧会话栏，腾出的宽度让面板继续跟随指针（只触发一次；
      // 容器宽度下一帧由 ResizeObserver 更新，后续 move 才会真的放宽上限）
      if (!chatMinSqueezedRef.current && workspaceDragReachesChatMin(next, boxWidth)) {
        chatMinSqueezedRef.current = true
        onChatMinReachedRef.current?.()
      }
      setWidth(clampWorkspacePanelWidth(next, boxWidth))
    }
    const onUp = (): void => setDragging(false)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [dragging, boxWidth])

  // 拖拽结束 ⇒ 记下这次宽度（按会话）
  useEffect(() => {
    if (dragging || key === null) return
    writeStoredWidth(key, width)
  }, [dragging, key, width])

  return { width, dragging, onPointerDown, setWidth: setWidthClamped }
}

export interface ExplorerResize {
  /** 当前资源管理器宽度（px） */
  width: number
  /** 正在拖拽（把手高亮用） */
  dragging: boolean
  /** 绑在资源管理器右侧把手上的 `onPointerDown` */
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void
}

/** `localStorage` 键前缀（按会话存资源管理器宽度；改前缀 = 记忆作废一次，故固定） */
const EXPLORER_STORAGE_PREFIX = 'doubulea.wsExplorerW:'

function explorerKeyOf(key: string | undefined): string | null {
  return key === undefined || key === '' ? null : `${EXPLORER_STORAGE_PREFIX}${key}`
}

function readStoredExplorerWidth(key: string): number | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(key)
    if (raw === null) return null
    const value = Number.parseInt(raw, 10)
    if (!Number.isFinite(value)) return null
    return clampWorkspaceExplorerWidth(value, viewportWidth())
  } catch {
    return null
  }
}

function writeStoredExplorerWidth(key: string, width: number): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(key, String(width))
  } catch {
    // 写不进去就算了（记忆锦上添花）
  }
}

/**
 * 工作区内「资源管理器 ↔ 编辑器」分隔的拖拽宽度（按会话持久化）。
 *
 * 与第三列面板宽度同款纪律：只是客户端选择，不进 store / 不落库，但要能刷新恢复。
 * 把手在资源管理器**右缘** ⇒ 向右拖 = 变宽（与面板把手方向相反）。
 */
export function useWorkspaceExplorerResize(enabled: boolean, storageKey?: string): ExplorerResize {
  const key = explorerKeyOf(storageKey)
  const [width, setWidth] = useState(() => {
    const stored = key === null ? null : readStoredExplorerWidth(key)
    return stored ?? clampWorkspaceExplorerWidth(WORKSPACE_EXPLORER_DEFAULT_W, viewportWidth())
  })
  const [dragging, setDragging] = useState(false)
  const startRef = useRef({ x: 0, width: 0 })

  // 换会话 ⇒ 换记忆键，把该会话记下的宽度读回来（没有则回默认）
  useEffect(() => {
    if (key === null) return
    const stored = readStoredExplorerWidth(key)
    if (stored !== null) setWidth(stored)
  }, [key])

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (!enabled) return
      event.preventDefault()
      startRef.current = { x: event.clientX, width }
      setDragging(true)
    },
    [enabled, width],
  )

  // 拖拽期间：向右拖 ⇒ 变宽（把手在资源管理器右缘）
  useEffect(() => {
    if (!dragging) return
    const onMove = (event: PointerEvent): void => {
      const delta = event.clientX - startRef.current.x
      setWidth(clampWorkspaceExplorerWidth(startRef.current.width + delta, viewportWidth()))
    }
    const onUp = (): void => setDragging(false)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [dragging])

  // 拖拽结束 ⇒ 记下这次宽度（按会话）
  useEffect(() => {
    if (dragging || key === null) return
    writeStoredExplorerWidth(key, width)
  }, [dragging, key, width])

  // 视口变窄时把当前宽度重新夹回合法区间
  useEffect(() => {
    const onResize = (): void => setWidth((current) => clampWorkspaceExplorerWidth(current, viewportWidth()))
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  return { width, dragging, onPointerDown }
}