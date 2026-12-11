/**
 * 会话级「思考档位」记忆（P1-27 增量，2026-12-10）
 *
 * 依据：`docs/子方案/模型思考力度与输出预算.md` §3.2 ——「跨刷新记住上次选择」留作后续，
 * 可选 `conversations.reasoning_effort` 或 localStorage。这里选 **localStorage**：
 * 档位是纯客户端选择（每轮 `/chat`、`/regenerate` 都会带上），不需要审计或跨设备同步，
 * 不值得为它新增会话列 + 迁移。
 *
 * 键按会话（`doubulea.reasoning:<conversationId>`）；**新会话态**（还没有 id）用固定的
 * `doubulea.reasoning:new`：用户先选好档位、再发第一条消息时，`ChatPage` 把它搬到新会话键下。
 *
 * 读不到 / 坏值 / 存储被禁用 ⇒ `undefined`（= 走模型默认档位，不打扰用户）。
 */

import { REASONING_LEVELS, type ReasoningChoice } from '@doubulea/shared'

/** 前缀固定：改前缀 = 所有人的档位记忆作废一次 */
const STORAGE_PREFIX = 'doubulea.reasoning:'
/** 新会话态（还没有 conversationId）的键 */
const DRAFT_KEY = 'new'

const VALID_CHOICES: ReadonlySet<string> = new Set(['OFF', ...REASONING_LEVELS])

function storageKeyOf(conversationId: string | undefined): string {
  return `${STORAGE_PREFIX}${conversationId === undefined || conversationId === '' ? DRAFT_KEY : conversationId}`
}

/** 读回某会话上次选的档位（没有 / 坏值 ⇒ `undefined`） */
export function readReasoningEffort(conversationId: string | undefined): ReasoningChoice | undefined {
  if (typeof window === 'undefined') return undefined
  try {
    const raw = window.localStorage.getItem(storageKeyOf(conversationId))
    return raw !== null && VALID_CHOICES.has(raw) ? (raw as ReasoningChoice) : undefined
  } catch {
    // 隐私模式 / 存储被禁用：当没有记忆（不抛、不影响对话）
    return undefined
  }
}

/** 记住某会话的档位；`undefined` = 回到模型默认（删掉这条记忆） */
export function writeReasoningEffort(
  conversationId: string | undefined,
  value: ReasoningChoice | undefined,
): void {
  if (typeof window === 'undefined') return
  try {
    const key = storageKeyOf(conversationId)
    if (value === undefined) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, value)
  } catch {
    // 写不进去就只在本次会话生效（记忆是锦上添花，不该因此让控件报错）
  }
}
