#!/usr/bin/env node
/**
 * verify-chat-home.mjs —— P1-15「聊天主页与信息架构改造」前端**无依赖**验收
 *
 * 跑法：`pnpm verify:chat-home`
 *
 * ─────────────────────────────────────────────────────────────────────
 * 这一档守什么（都是"错了不报错、只是入口跑到别处 / 宽度不对"的一类）
 * ─────────────────────────────────────────────────────────────────────
 *   · **路由映射**：`chatPath` 必须产出规范路径（`/new/:agentId` / `/c/:conversationId`），
 *     `AGENTS_PATH` 必须是 `/agents`（不是 `/`）—— 写错只会"跳到能打开但不对的页面"；
 *   · **跨智能体会话视图**：`conversationItemView` 必须带上会话所属智能体快照（徽标读数）；
 *   · **Code 模式常量**：默认 640 / 下限 560（列宽改错只是"编辑器窄了一点"）；
 *   · **体积口径单一**：`formatSize` 在全仓**不存在**、`formatBytes` 只有一处 `function`；
 *   · **导航权限**：用量统计 `UT` 不再 `adminOnly`（否则非 ADMIN 看不到入口）；
 *   · **源码级守门**：`ConvRail` 存在且不含 `.sort(`；`ChatPage` 不再渲染旧侧栏；
 *     旧 `ConversationSidebar.tsx` 已删除；面板宽度写进了 `localStorage`。
 *   · **R3（2026-10-13）**：单一外壳（`AppShell` / 删 `AppLayout`）、会话栏开关是主区浮层
 *     （`app-shell__toggle`，旧会话栏内按钮已删）、新会话可预置「不记入记忆」、
 *     只读保留会话（Agent 软删）可打开、头部会话控件改为**内联**（不再齿轮 popover）。
 *   · **R4（2026-10-13）**：会话控件（模型 / 自动审批 / 记忆 / Code / 专注 / 产物入口）从标题栏
 *     移到**输入框下方**、用**图标按钮**（`composer-control` + 点击弹动 `is-pop`）；
 *     标题栏右侧改为**设置图标**（直接进编辑智能体）。
 *   · **R5（2026-10-13）**：**模型不能只给一个图标** —— 用户要一眼看到当前模型 ⇒ 模型仍是
 *     **文字选择器**（`Select` / 只读 chip）。
 *   · **R6（2026-10-13）**：窄屏（≤1280）**Code 模式的工作区常驻并排**（不再收成盖住对话的
 *     抽屉）；主区左上角会话栏浮层按钮与标题栏智能体 chip **同高、纵向对齐**。
 *   · **R7（2026-10-13）**：窄屏（≤1280）**非 Code 的产物面板也常驻并排**（与 Code 同款，
 *     按比例收窄），输入框下方那枚「打开产物面板」入口（`composer-control--narrow` +
 *     `onOpenPanel`）与产物抽屉一并删除。
 *   · **F8（2026-10-14）**：新会话态（`conversationId` 尚未生成）开 Code 模式 ⇒ 第三列是
 *     **空工作区占位**（`WorkspacePanelPlaceholder`），**不回落**到产物面板。
 *   · **F9（2026-10-14）**：非 Code 的**产物面板可收起 / 展开**（第三列开关，`panelOpen` ∩ `showPanel`）。
 *   · **H（2026-10-16）**：新建对话前的**模型 Key 预检**（`modelKeyGuard`）—— 池内模型分"能用 / 被 Key
 *     挡住"：**一个能用的都没有**才在 `AgentPicker` 拦（弹窗、不导航）；有能用的就放行，默认模型缺 Key
 *     时自动换一个能用的（优先共享 Key），用户**手动选到**缺 Key 的模型时由 `ChatPage` 选择器弹窗。
 *
 *   · **G（2026-10-13）**：侧边栏分两层 —— 上层「平台功能」（六条直达入口 + `管理 ▸` 就地展开
 *     剩余入口，约 35% 高）、下层「会话」（约 65% 高，分组标题可点击收缩）。
 *
 * ⚠️ 验不到的（归浏览器端测）：进站即聊天主页、平台功能高亮与「管理」展开、会话分组收缩、
 *   会话栏浮层开关、只读保留会话、头部内联控件的实际观感、专注工作区输入框不再冒滚动条。
 */

import { existsSync, readFileSync } from 'node:fs'

// ───────────────────────────── 断言脚手架 ─────────────────────────────

const useColor = process.stdout.isTTY === true
const c = {
  g: useColor ? '\u001b[32m' : '',
  r: useColor ? '\u001b[31m' : '',
  d: useColor ? '\u001b[90m' : '',
  b: useColor ? '\u001b[1m' : '',
  x: useColor ? '\u001b[0m' : '',
}

let passed = 0
let failed = 0

function it(title, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ${c.g}[PASS]${c.x} ${title}`)
  } catch (error) {
    failed += 1
    console.log(`  ${c.r}[FAIL]${c.x} ${title}`)
    console.log(`         ${c.r}${error instanceof Error ? error.message : String(error)}${c.x}`)
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message)
}
function eq(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message}: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
}
function includes(haystack, needle, message) {
  if (!haystack.includes(needle)) throw new Error(`${message}: 未找到 ${JSON.stringify(needle)}`)
}
function notIncludes(haystack, needle, message) {
  if (haystack.includes(needle)) throw new Error(`${message}: 不该出现 ${JSON.stringify(needle)}`)
}

// ───────────────────────────── 被测模块 ─────────────────────────────

const { chatPath, conversationPath, newConversationPath, AGENTS_PATH, HOME_PATH, safeRedirectTarget } =
  await import('../src/app/paths.ts')
const { isChatHomePath, conversationIdFromPath } = await import('../src/app/paths.ts')
const { conversationItemView, groupConversationViews } = await import('../src/features/chat/conversationList.ts')
const {
  WORKSPACE_PANEL_DEFAULT_W,
  WORKSPACE_PANEL_MIN_W,
  WORKSPACE_PANEL_MAX_W,
  WORKSPACE_CHAT_MIN_W,
  clampWorkspacePanelWidth,
} = await import('../src/features/chat/workspaceModel.ts')
const { formatBytes } = await import('../src/app/format.ts')
const { NAV_ITEMS, visibleNavItems } = await import('../src/app/nav.ts')

const read = (relative) => readFileSync(new URL(relative, import.meta.url), 'utf8')
const src = (relative) => new URL(relative, import.meta.url)

// ───────────────────────────── A 路由映射 ─────────────────────────────

console.log(`\n${c.b}── A 路由映射（§二 新信息架构）──${c.x}`)

it('A1 `chatPath` 有会话 ⇒ `/c/:id`、无会话 ⇒ `/new/:agentId`', () => {
  eq(chatPath('agent-1'), '/new/agent-1', '无会话 ⇒ 新会话态')
  eq(chatPath('agent-1', 'conv-9'), '/c/conv-9', '有会话 ⇒ 定位会话（不再带 agentId）')
  eq(conversationPath('conv-9'), '/c/conv-9', 'conversationPath 是规范构造点')
  eq(newConversationPath('agent-1'), '/new/agent-1', 'newConversationPath 是规范构造点')
})

it('A2 智能体列表搬到 `/agents`（`/` 让给聊天主页）', () => {
  eq(AGENTS_PATH, '/agents', '智能体列表路径')
  eq(HOME_PATH, '/', '首页 = 聊天主页')
  const ag = NAV_ITEMS.find((item) => item.code === 'AG')
  assert(ag !== undefined, '导航里应当有 AG')
  eq(ag.path, AGENTS_PATH, 'AG 指向 /agents（不是 /）')
})

it('A3 特殊字符被编码（不是拼出一个"看着对、打过去 404"的链接）', () => {
  includes(conversationPath('a/b c'), '%2F', '斜杠被编码')
  includes(newConversationPath('a/b c'), '%2F', '斜杠被编码')
})

it('A4 聊天视图判据 `isChatHomePath`：`/`、`/c/:id`、`/new/:agentId`、老深链 ⇒ 真；管理页 ⇒ 假', () => {
  for (const path of ['/', '/c/conv-1', '/new/agent-1', '/chat/agent-1', '/chat/agent-1/conv-1']) {
    eq(isChatHomePath(path), true, `${path} 属于聊天视图`)
  }
  for (const path of ['/agents', '/knowledge', '/mcp', '/tasks', '/artifacts', '/settings/credentials', '/admin/usage']) {
    eq(isChatHomePath(path), false, `${path} 属于页面视图（同一外壳的另一种形态）`)
  }
})

it('A5 `conversationIdFromPath` 从 `/c/:id` 还原会话 id（与 conversationPath 对称、能解编码）', () => {
  eq(conversationIdFromPath('/c/conv-9'), 'conv-9', '正常 id')
  eq(conversationIdFromPath('/c/a%2Fb%20c'), 'a/b c', '解开 encodeURIComponent')
  eq(conversationIdFromPath('/'), undefined, '首页没有会话 id')
  eq(conversationIdFromPath('/new/agent-1'), undefined, '新会话态没有会话 id')
  eq(conversationIdFromPath('/c/'), undefined, '空 id 视为没有')
})

it('A6 `safeRedirectTarget`：校验站内回跳路径，且主动登出仅同账号恢复原页、换号回默认页', () => {
  const loc = (state) => ({ pathname: '/login', search: '', hash: '', key: 'k', state })
  eq(safeRedirectTarget(undefined), HOME_PATH, '无 location ⇒ 默认首页')
  eq(safeRedirectTarget(loc(null), AGENTS_PATH), AGENTS_PATH, '无 state ⇒ 指定 fallback')
  eq(safeRedirectTarget(loc({ from: '//evil.example/x' })), HOME_PATH, '协议相对站外地址被拦下')
  eq(safeRedirectTarget(loc({ from: 'https://evil.example' })), HOME_PATH, '完整站外 URL 被拦下')
  // 页面内回跳（如会话进智能体编辑页）与 RequireAuth 被动拦截：不带 fromUserId ⇒ 直接恢复
  eq(safeRedirectTarget(loc({ from: '/c/conv-9' }), AGENTS_PATH), '/c/conv-9', '会话进编辑页后回原会话')
  eq(safeRedirectTarget(loc({ from: '/knowledge?q=1' }), HOME_PATH, 'user-b'), '/knowledge?q=1', '被动深链任意登录可回')
  // 主动退出登录携带 fromUserId：同账号恢复原页，换账号回默认首页
  eq(
    safeRedirectTarget(loc({ from: '/c/conv-9', fromUserId: 'user-a' }), HOME_PATH, 'user-a'),
    '/c/conv-9',
    '同账号重登 ⇒ 回登出前页面',
  )
  eq(
    safeRedirectTarget(loc({ from: '/c/conv-9', fromUserId: 'user-a' }), HOME_PATH, 'user-b'),
    HOME_PATH,
    '换账号重登 ⇒ 回默认首页（不跳前人私有页）',
  )
  eq(
    safeRedirectTarget(loc({ from: '/admin/users', fromUserId: 'user-a' }), HOME_PATH),
    HOME_PATH,
    '携带 fromUserId 但未提供当前用户 ⇒ 回默认首页',
  )
})

it('A7 会话进智能体编辑回跳 & 主动登出同账号恢复链路接线', () => {
  const chatPage = read('../src/pages/chat/ChatPage.tsx')
  includes(chatPage, 'from: chatPath(agent.id, conversationId)', '会话设置入口携带当前会话路径')
  const agentForm = read('../src/pages/agents/AgentFormPage.tsx')
  includes(agentForm, 'const backTarget = safeRedirectTarget(location, AGENTS_PATH)', '编辑页优先回来源会话、兜底回列表')
  const userMenu = read('../src/app/UserMenu.tsx')
  includes(userMenu, 'fromUserId: user.id', '主动登出记录当前账号与所在页面')
  const loginPage = read('../src/pages/login/LoginPage.tsx')
  includes(loginPage, 'safeRedirectTarget(location, HOME_PATH, authenticated.id)', '登录成功按当前账号匹配回跳')
})

// ───────────────────────────── B 跨智能体会话视图 ─────────────────────────────

console.log(`\n${c.b}── B 跨智能体会话视图（ConvRail 的读数来源）──${c.x}`)

const NOW = new Date('2026-10-12T15:00:00')
const conv = (patch) => ({
  id: 'conv-1',
  agentId: 'agent-1',
  agentName: '报销助手',
  agentType: 'CHATBOT',
  topic: '报销单金额核对',
  status: 'ACTIVE',
  lastMessageAt: '2026-10-12T14:57:00',
  createdAt: '2026-10-12T14:00:00',
  updatedAt: '2026-10-12T14:57:00',
  ...patch,
})

it('B1 视图带上智能体快照（跨智能体列表靠它一屏分清"这条是谁的"）', () => {
  const view = conversationItemView(conv({ agentName: '周报生成', agentType: 'TASK_AGENT' }), NOW, new Set(), 'zh')
  eq(view.agentId, 'agent-1', 'agentId 快照')
  eq(view.agentName, '周报生成', 'agentName 快照（Agent 软删后仍有）')
  eq(view.agentType, 'TASK_AGENT', 'agentType 快照')
})

it('B2 分组契约不变：拼接各组 = 入参原序（一列都不动）', () => {
  const list = [
    conv({ id: 'fresh', topic: null, lastMessageAt: null, createdAt: '2026-10-12T14:30:00', agentId: 'a2' }),
    conv({ id: 'today', lastMessageAt: '2026-10-12T12:00:00', agentId: 'a3' }),
    conv({ id: 'earlier', lastMessageAt: '2026-10-10T11:02:00', agentId: 'a4' }),
  ]
  const groups = groupConversationViews(list, NOW, new Set(['today']), 'zh')
  const flat = groups.flatMap((group) => group.items.map((item) => item.id))
  eq(flat.join('|'), list.map((item) => item.id).join('|'), '拼接顺序 = 入参顺序')
  eq(groups[0].label, '今天', '第一组是今天')
  eq(groups[1].label, '更早', '第二组是更早')
  eq(groups[0].items.find((item) => item.id === 'today').led, 'run', '生成中的那条亮 run 灯')
})

// ───────────────────────────── C Code 模式常量与体积口径 ─────────────────────────────

console.log(`\n${c.b}── C Code 模式列宽 / 体积口径（§七）──${c.x}`)

it('C1 面板默认 640 / 下限 440（顶部按钮不挤；再窄即收起）', () => {
  eq(WORKSPACE_PANEL_DEFAULT_W, 640, '默认宽度')
  eq(WORKSPACE_PANEL_MIN_W, 440, '下限')
  assert(WORKSPACE_PANEL_DEFAULT_W >= WORKSPACE_PANEL_MIN_W, '默认不得低于下限')
})

it('C2 夹取区间仍自洽（拖到极小 ⇒ 抬到下限；拖到极宽 ⇒ 压到 视口−对话最小宽）', () => {
  eq(clampWorkspacePanelWidth(10, 1600), WORKSPACE_PANEL_MIN_W, '低于下限 → 抬到下限')
  eq(clampWorkspacePanelWidth(2000, 1600), 1600 - WORKSPACE_CHAT_MIN_W, '高过上限 → 压到 视口−对话最小宽')
  assert(clampWorkspacePanelWidth(2000, 1600) <= WORKSPACE_PANEL_MAX_W, '不超过绝对上限')
})

it('C3 体积口径唯一：`formatBytes` 到 GB；全仓没有第二份 `formatSize`', () => {
  eq(formatBytes(512), '512 B', 'B')
  eq(formatBytes(2048), '2.0 KB', 'KB')
  eq(formatBytes(5 * 1024 * 1024), '5.0 MB', 'MB')
  eq(formatBytes(1536 * 1024 * 1024), '1.5 GB', 'GB（旧 formatSize 在这里会显示 1536.0 MB）')

  const artifactCard = read('../src/features/chat/ArtifactCard.tsx')
  notIncludes(artifactCard, 'function formatSize', 'ArtifactCard 不该再有第二份体积实现')
  includes(artifactCard, "from '../../app/format.js'", 'ArtifactCard 从公共 util 取 formatBytes')

  // 源码级守门：`function formatBytes` 在全仓**恰好一处**（其余是重导出）
  const workspaceModel = read('../src/features/chat/workspaceModel.ts')
  includes(workspaceModel, 'export { formatBytes }', 'workspaceModel 改为重导出')
  notIncludes(workspaceModel, 'function formatBytes', 'workspaceModel 不该再有实现')
})

// ───────────────────────────── D 导航权限（用量放开） ─────────────────────────────

console.log(`\n${c.b}── D 权限（用量统计登录即可）──${c.x}`)

it('D1 `UT` 不再 adminOnly：MEMBER 也能看到用量统计', () => {
  const ut = NAV_ITEMS.find((item) => item.code === 'UT')
  assert(ut !== undefined, '导航里应当有 UT')
  assert(ut.adminOnly !== true, 'UT 不该再是 ADMIN 专属')
  const memberPaths = visibleNavItems('MEMBER').map((item) => item.path)
  assert(memberPaths.includes(ut.path), 'MEMBER 可见 /admin/usage')
  assert(memberPaths.includes('/agents'), 'MEMBER 可见 /agents')
  const adminPaths = visibleNavItems('ADMIN').map((item) => item.path)
  assert(adminPaths.includes('/admin/users') && adminPaths.includes('/admin/models'), 'ADMIN 两条仍在')
  assert(!memberPaths.includes('/admin/users'), 'MEMBER 不该看到用户管理')
})

// ───────────────────────────── E 源码级守门（结构） ─────────────────────────────

console.log(`\n${c.b}── E 结构守门 ──${c.x}`)

it('E1 聊天主页外壳与跨智能体会话栏存在；旧单智能体侧栏已删除', () => {
  assert(existsSync(src('../src/pages/chat/ChatHomePage.tsx')), 'ChatHomePage.tsx 应当存在')
  assert(existsSync(src('../src/features/chat/ConvRail.tsx')), 'ConvRail.tsx 应当存在')
  assert(existsSync(src('../src/features/chat/AgentPicker.tsx')), 'AgentPicker.tsx 应当存在')
  assert(existsSync(src('../src/features/chat/ConversationSettings.tsx')), 'ConversationSettings.tsx 应当存在')
  assert(!existsSync(src('../src/features/chat/ConversationSidebar.tsx')), '旧 ConversationSidebar.tsx 应当已删除')
})

it('E2 单一外壳：`AppShell` 常驻 `ConvRail`；`ChatHomePage` 只渲染主区；会话栏不许自己排序', () => {
  const appShell = read('../src/app/AppShell.tsx')
  includes(appShell, 'ConvRail', '统一外壳要常驻渲染 ConvRail')
  includes(appShell, 'app-shell', '外壳根节点是 .app-shell')
  includes(appShell, 'isChatHomePath', '主区形态由聊天视图判据决定')
  const chatHome = read('../src/pages/chat/ChatHomePage.tsx')
  includes(chatHome, 'chat-home__main', '聊天视图只占主区')
  notIncludes(chatHome, "features/chat/ConvRail.js'", '会话栏已上移到 AppShell，ChatHomePage 不该再 import ConvRail')
  const convRail = read('../src/features/chat/ConvRail.tsx')
  notIncludes(convRail, '.sort(', '会话栏源码里不该出现 .sort(')
})

it('E2b 路由收敛到一个外壳：`App.tsx` 用 AppShell、不再有 AppLayout 双外壳', () => {
  const app = read('../src/app/App.tsx')
  includes(app, 'AppShell', '路由挂在 AppShell 下')
  notIncludes(app, 'AppLayout', '旧的 AppLayout 双外壳已删除')
  assert(!existsSync(src('../src/app/AppLayout.tsx')), 'AppLayout.tsx 应当已删除')
})

it('E3 ChatPage 头部 = 智能体 chip + 设置图标；会话控件走输入框下方（R4）', () => {
  const chatPage = read('../src/pages/chat/ChatPage.tsx')
  notIncludes(chatPage, 'ConversationSidebar', 'ChatPage 不该再引用旧侧栏')
  includes(chatPage, 'AgentPicker', '头部要有智能体 chip')
  includes(chatPage, 'ConversationSettings', '会话控件仍挂在 ChatPage 上（作为 ChatInput 的 controls）')
  includes(chatPage, 'chat__settings', '头部右侧是设置图标（进编辑智能体）')
  const settings = read('../src/features/chat/ConversationSettings.tsx')
  // P1-27d：控件条收敛为「模型 / 思考 / 自动审批 / 更多」——只有「更多」用 Popover 收低频项
  includes(settings, 'composer-control', 'R4：会话控件是图标按钮')
  includes(settings, 'Popover', '「更多」用 Popover 收低频项')
  includes(settings, 'MoreOutlined', '「更多」入口用 MoreOutlined')
})

it('E4 面板宽度按会话写进 localStorage（刷新恢复）', () => {
  const hook = read('../src/features/chat/useWorkspacePanelResize.ts')
  includes(hook, 'localStorage', '宽度要持久化')
  includes(hook, 'doubulea.wsPanelW:', '键前缀')
})

it('E5 老深链 `/chat/:agentId/:conversationId?` 保留为重定向（不做 404）', () => {
  const app = read('../src/app/App.tsx')
  includes(app, '/chat/:agentId/:conversationId?', '旧路径仍注册')
  includes(app, 'LegacyChatRedirect', '旧路径走重定向')
})

// ───────────────────────────── F R3 修订（2026-10-13） ─────────────────────────────

console.log(`\n${c.b}── F R3 修订（会话栏开关 / 新会话记忆 / 只读保留 / 头部重设计）──${c.x}`)

it('F1 会话栏收起按钮移到主区左上角浮层；旧的会话栏内按钮与图标条态已删', () => {
  const appShell = read('../src/app/AppShell.tsx')
  includes(appShell, 'app-shell__toggle', '浮层开关')
  includes(appShell, 'app-shell--rail-hidden', '整体隐藏态')
  const convRail = read('../src/features/chat/ConvRail.tsx')
  notIncludes(convRail, 'convrail__collapse', '旧的会话栏内收起按钮已删')
})

it('F2 新会话可预置「不记入记忆」（与会话级自动审批同款 preset）', () => {
  const chatPage = read('../src/pages/chat/ChatPage.tsx')
  includes(chatPage, 'memoryExcludedPresetRef', '要有记忆预置 ref')
  includes(chatPage, 'setConversationMemoryExcluded(created.id, true)', '建会话、开流前落地')
  const controls = read('../src/features/chat/MemoryControls.tsx')
  notIncludes(controls, 'disabled={props.conversationId === undefined}', '新会话不再禁用记忆开关')
})

it('F3 只读保留会话（Agent 软删）可打开；不再误报「智能体取不到」', () => {
  const chatHome = read('../src/pages/chat/ChatHomePage.tsx')
  includes(chatHome, 'isConversationReadOnly', '只读判据来自 shared 的唯一函数')
  includes(chatHome, 'readOnly={readOnly}', '把只读态传给 ChatPage')
  const chatPage = read('../src/pages/chat/ChatPage.tsx')
  includes(chatPage, 'agentQuery.isError && !readOnly', '只读保留时不走「打不开」分支')
  includes(chatPage, 'chat__readonly', '输入区换成只读说明')
})

it('F4（R4）会话控件移到输入框下方、用图标按钮；标题栏设置图标进编辑智能体', () => {
  const chatPage = read('../src/pages/chat/ChatPage.tsx')
  includes(chatPage, 'controls={', '会话控件经 `ChatInput` 的 `controls` 槽放到输入框下方')
  includes(chatPage, 'chat__settings', '标题栏右侧是设置图标（直接进编辑智能体）')
  const chatInput = read('../src/features/chat/ChatInput.tsx')
  includes(chatInput, 'composer__controls', 'ChatInput 要有输入框下方控件槽')
  const settings = read('../src/features/chat/ConversationSettings.tsx')
  for (const icon of ['SafetyCertificateOutlined', 'BulbOutlined', 'CodeOutlined']) {
    includes(settings, icon, `控件图标 ${icon}`)
  }
  includes(settings, 'is-pop', '点击要有弹动动效')
})

it('F5（R5）模型是**文字选择器**（不再只给图标）；窄屏产物入口已删除', () => {
  const settings = read('../src/features/chat/ConversationSettings.tsx')
  // R5：用户要一眼看到当前模型 ⇒ 模型走文字 `Select` / 只读文字 chip，**不再是** Thunderbolt 图标
  includes(settings, 'composer-model', '模型是文字选择器 / 只读 chip')
  includes(settings, 'Select', '模型池 ≥2 用下拉')
  notIncludes(settings, 'ThunderboltOutlined', '模型不再只给一枚图标')
  // R7：产物面板窄屏也常驻 ⇒ 不再有「打开产物面板」抽屉入口
  notIncludes(settings, 'composer-control--narrow', '不再有窄屏抽屉入口类')
  notIncludes(settings, 'onOpenPanel', '不再有窄屏抽屉入口回调')
  const chatPage = read('../src/pages/chat/ChatPage.tsx')
  notIncludes(chatPage, 'artifactDrawerOpen', 'ChatPage 不再持有产物抽屉开关')
  notIncludes(chatPage, 'title="产物"', 'ChatPage 不再渲染产物抽屉')
})

it('F6（R6）窄屏第三列常驻并排；行末的会话栏浮层按钮与 chip 对齐', () => {
  const css = read('../src/styles/app.css')
  // R6/R7：窄屏（≤1280）第三列（Code 工作区 / 非 Code 产物面板）一律并排常驻，不再藏
  includes(css, '.chat--with-panel { grid-template-columns: minmax(0, 1fr) minmax(0, 44%); }', '窄屏第三列并排')
  includes(css, '.chat--with-panel .panel { display: flex; }', '窄屏第三列常驻')
  // 浮层开关 32×32、top 12px（与 32px 高的智能体 chip 垂直居中对齐）
  const toggleBlock = css.slice(css.indexOf('.app-shell__toggle {'))
  includes(toggleBlock.slice(0, 400), 'width: 32px;', '浮层开关宽 32（与 chip 同高）')
  includes(toggleBlock.slice(0, 400), 'top: var(--sp-3);', '浮层开关纵向对齐 chip')
})

it('F7（R7）非 Code 的产物面板窄屏也常驻并排；抽屉入口删除', () => {
  const css = read('../src/styles/app.css')
  // 非 Code（`.chat--with-panel` 无 `.chat--code`）与 Code 共用同一条窄屏并排规则
  const media = css.slice(css.indexOf('@media (max-width: 1280px) {', css.indexOf('.ws__status--conflict')))
  const block = media.slice(0, media.indexOf('/* ── 会话侧栏'))
  includes(block, '.chat--with-panel { grid-template-columns: minmax(0, 1fr) minmax(0, 44%); }', '产物面板窄屏并排')
  includes(block, '.chat--with-panel .panel { display: flex; }', '产物面板窄屏常驻')
  // 专注对话仍显式收起（特异度压过并排规则）
  includes(block, '.chat--with-panel.chat--focus-chat .panel { display: none; }', '专注对话收起第三列')
  // 旧的窄屏抽屉入口样式已删
  notIncludes(css, '.composer-control--narrow', '窄屏抽屉入口样式已删')
})

it('F8 新会话态开 Code 模式：第三列 = 空工作区占位（不回落到产物面板）', () => {
  const chatPage = read('../src/pages/chat/ChatPage.tsx')
  // 新会话态（conversationId 尚未生成）第三列必须是工作区占位，而不是 ArtifactPanel
  includes(chatPage, 'WorkspacePanelPlaceholder', 'ChatPage 引用空工作区占位组件')
  includes(chatPage, '<WorkspacePanelPlaceholder', '新会话态渲染空工作区占位')
  // 占位与真面板同壳：`.ws` + 标题「工作区」+ 空态说明
  const panel = read('../src/features/chat/WorkspacePanel.tsx')
  includes(panel, 'export function WorkspacePanelPlaceholder', '导出 WorkspacePanelPlaceholder')
  includes(panel, 'workspace-panel-placeholder', '占位有稳定 testid')
  // P1-23：空态文案已外置为 i18n key（原文案在字典里）；断言改为"走 key 取值"，
  // 中文形态本身由 `verify-i18n` 的字典比对守着（这里不抄第二份真相）。
  includes(panel, "t('workspace.placeholderEmpty')", '空态说明走 i18n key（指向"建会话后才创建工作区"）')
})

it('F9 非 Code 的产物面板可收起 / 展开（P1-27d：开关移到面板头 + 标题栏还原入口）', () => {
  const chatPage = read('../src/pages/chat/ChatPage.tsx')
  // 收起时摘掉 `chat--with-panel`（消息流占满整宽）；第三列渲染由 panelVisible 决定
  includes(chatPage, 'panelOpen', 'ChatPage 持有产物面板展开态')
  includes(
    chatPage,
    'const panelVisible = showPanel && (codeMode || panelOpen)',
    '第三列可见性 = showPanel ∩ (codeMode ∪ panelOpen)',
  )
  includes(chatPage, "panelVisible ? ' chat--with-panel'", '收起时摘掉 chat--with-panel')
  const artifactPanel = read('../src/features/chat/ArtifactPanel.tsx')
  includes(artifactPanel, 'onCollapse', '收起开关在 ArtifactPanel 的 panel__head')
  includes(chatPage, 'onCollapse={() => setPanelOpen(false)}', '把收起回调接到产物面板')
  includes(chatPage, 'setPanelOpen(true)', '标题栏保留展开入口')
  includes(chatPage, 'FolderOpenOutlined', '展开入口用图标按钮')
})

// ───────────────────────────── G 侧边栏两层（2026-10-26 修订） ─────────────────────────────

console.log(`\n${c.b}── G 侧边栏两层（平台功能固定高 / 会话自动占满）──${c.x}`)

it('G1 ConvRail 分两层：上层平台功能、下层会话；旧的「管理」就地手风琴已删', () => {
  const convRail = read('../src/features/chat/ConvRail.tsx')
  includes(convRail, 'convrail__nav', '上层平台功能')
  includes(convRail, 'convrail__convos', '下层会话')
  notIncludes(convRail, 'rail-menu', '旧的 rail-menu 已删')
  // 2026-10-26：管理**不再是就地手风琴** —— 展开态改由浮层持有（`manageOpen`），子项不再塞回本栏
  notIncludes(convRail, 'convrail__nav-item--sub', '不再有"展开后就地插入"的子项类')
})

it('G2 上层直达入口（含 Skill；凭据收进管理）+ 「管理 ▸」向右浮层展开', () => {
  const convRail = read('../src/features/chat/ConvRail.tsx')
  includes(convRail, "['AG', 'KB', 'SK', 'MC', 'TK', 'AH']", '直达入口：智能体/知识库/Skill/MCP/任务/会话产物')
  notIncludes(convRail, "'CR', 'AH'", '我的凭据不再是一级直达入口')
  includes(convRail, 'manageOpen', '「管理」由浮层开关持有')
  includes(convRail, "placement=\"rightTop\"", '「管理」向右展开（不是就地）')
  includes(convRail, 'manageItems', '剩余入口（用量统计 / 我的凭据 / 用户管理 / 模型池 / 出网 / 沙箱实例）')
})

it('G3 会话分组（今天 / 更早）标题可点击收缩', () => {
  const convRail = read('../src/features/chat/ConvRail.tsx')
  includes(convRail, 'collapsedGroups', '分组收缩态')
  includes(convRail, 'convrail__group-caret', '分组标题有收缩箭头')
  includes(convRail, 'toggleGroup', '点标题切换收缩')
})

it('G4 平台功能按内容固定高（不出滑块）；会话为唯一伸缩轴；小高度视口自动切 2 列宫格', () => {
  const css = read('../src/styles/app.css')
  const convRail = read('../src/features/chat/ConvRail.tsx')
  // 上层固定：`flex: 0 0 auto` 且**不再**有滚动（用户口径"顶层功能区固定死，不要有滑块"）
  includes(css, '.convrail__nav {\n  flex: 0 0 auto;', '平台功能固定高')
  includes(css, '.convrail__convos {\n  flex: 1 1 auto;', '会话占满剩余高度')
  notIncludes(css, 'flex: 35 35 0;', '旧的 35% 伸缩比已删')
  // 小高度视口（≤ 820px）：6 个直达项切 3×2 宫格，「管理 ▸」通栏占满两列以释放会话列表高度
  includes(css, '@media (max-height: 820px)', '小高度视口响应式收紧')
  includes(css, 'grid-template-columns: repeat(2, minmax(0, 1fr));', '小高度视口切换 2 列宫格')
  includes(convRail, 'convrail__nav-manage', '管理项带通栏挂点类名')
  includes(css, '.convrail__nav-manage {\n    grid-column: 1 / -1;', '管理项在 2 列宫格下通栏')
})

it('G5 会话历史：卡片样式切换 + 滑块仅 hover 显形', () => {
  const convRail = read('../src/features/chat/ConvRail.tsx')
  includes(convRail, 'toggleRailCardMode', '有"完整 / 省略"卡片样式切换')
  includes(convRail, 'convrail__card-toggle', '切换按钮有稳定类名')
  includes(convRail, "data-mode={cardMode}", '行按卡片样式分叉')
  const css = read('../src/styles/app.css')
  includes(css, '.convrail__convos-body:hover { scrollbar-color: var(--rule-strong) transparent; }', '滑块 hover 才显形')
  includes(css, ".conv[data-mode='compact']", '省略模式样式存在')
})

it('G6 根上裁掉溢出：浮层让文档高 1~2px 时不再冒纵向滚动条把整页挤窄', () => {
  // 2026-10-29 用户反馈「hover ? 时屏幕闪一下、中间列变窄、右边出现整体滚动条」。
  // 实测（1600×950）：hover 前 doc 1600 / 高 950；hover 后 doc 1589 / 高 952 ⇒ 纵向滚动条吞掉 11px。
  // 单屏外壳（`.app-shell` 是 100vh）本来就不该整页滚 ⇒ `html` 与 `body` 都裁掉。
  const base = read('../src/styles/base.css')
  const htmlRule = base.slice(base.indexOf('html {'), base.indexOf('html {') + 200)
  const bodyRule = base.slice(base.indexOf('body {'), base.indexOf('body {') + 200)
  includes(htmlRule, 'overflow: hidden;', 'html 裁掉溢出')
  includes(bodyRule, 'overflow: hidden;', 'body 裁掉溢出（body 的 overflow 会传播到视口）')
  // 视觉真相来源同步（`base.css` 头注释要求两边逐字对齐）
  const designBase = read('../../design/styles/base.css')
  includes(designBase, 'overflow: hidden;', 'design/styles/base.css 同步')
})

it('G7 Mermaid 图表：正文围栏渲染 + 缩放 + 原文，且流式期间只显示源码', () => {
  // 2026-10-29 用户需求：「返回了流程图，能渲染吗（支持放大缩小原文查看）」
  const markdown = read('../src/features/chat/AssistantMarkdown.tsx')
  includes(markdown, "import { MermaidBlock } from './MermaidBlock.js'", '接回点：AssistantMarkdown')
  includes(markdown, "language !== 'mermaid'", '只拦 mermaid 围栏，其它语言原样是 code')
  includes(markdown, 'streaming?: boolean', '有流式标记（流式期间不渲染图表）')
  const message = read('../src/features/chat/AssistantMessage.tsx')
  includes(message, "streaming={view.status === 'streaming'}", 'AssistantMessage 把流式状态传下去')

  const block = read('../src/features/chat/MermaidBlock.tsx')
  // 按需加载：mermaid 必须走动态 import，否则首屏白背几百 KB
  includes(block, "import('mermaid')", 'mermaid 动态 import（独立 chunk）')
  notIncludes(block, "from 'mermaid'", '不得静态 import mermaid')
  includes(block, "securityLevel: 'strict'", '外部输入 ⇒ strict')
  includes(block, 'svgLooksSafe', 'SVG 再过一道自有安全闸')
  // 三件能力：缩放、原文、失败回落
  includes(block, 'MIN_SCALE', '缩放下限')
  includes(block, 'MAX_SCALE', '缩放上限')
  includes(block, 'mermaidSource', '「原文」切换')
  includes(block, 'mermaid-block__source', '源码区')
  includes(block, 'mermaidFailed', '解析失败回落源码并说明')
  // 流式期间不渲染
  includes(block, 'if (streaming || source.trim() ===', '流式 / 空内容不渲染')
  // 样式与 i18n
  const css = read('../src/styles/app.css')
  includes(css, '.mermaid-block__canvas', '画布样式')
  const zh = read('../../shared/src/i18n/messages.zh.ts')
  includes(zh, "'assistant.mermaidZoomIn'", '中文文案')
})

it('G8 围栏代码块可一键复制（Mermaid 块除外，它自带复制源码）', () => {
  // 2026-10-30 用户需求：「聊天窗口渲染的代码块现在可以复制吗」⇒ 加块级复制按钮
  const markdown = read('../src/features/chat/AssistantMarkdown.tsx')
  includes(markdown, 'pre: components?.pre ?? CodeBlock', 'pre 覆盖接进唯一渲染路径')
  const block = read('../src/features/chat/CodeBlock.tsx')
  // 必须从渲染后的 DOM 取文本：`String(children)` 只会得到 [object Object]
  includes(block, 'preRef.current?.textContent', '复制的是 DOM 上的纯文本')
  // ⚠️ 只针对 CodeBlock：AssistantMarkdown 里的 `String(children)` 是给 Mermaid 取围栏源码的，不受此限
  notIncludes(block, 'writeText(String(', '不得从 children 重建字符串')
  includes(block, "querySelector('.mermaid-block')", 'Mermaid 块跳过（避免两个复制按钮）')
  includes(block, 'codeCopyFailed', '复制失败不静默')
  includes(block, 'data-testid="code-copy"', '按钮有稳定 testid')
  const css = read('../src/styles/app.css')
  // 按钮必须在滚动容器外面：装进 `pre` 会跟着横向滚动跑掉
  includes(css, '.md__codeblock { position: relative; }', '相对定位的壳')
  includes(css, '.md__codeblock:hover .md__codecopy', 'hover 才显形')
  const zh = read('../../shared/src/i18n/messages.zh.ts')
  includes(zh, "'assistant.codeCopy'", '中文文案')
})

// ───────────────────────────── H 新建对话模型 Key 预检（2026-10-16） ─────────────────────────────

const { missingModelKeyProviders, partitionPoolModels, isConversationBlocked, pickUsableModelId } =
  await import('../src/features/chat/modelKeyGuard.ts')

/** 造一个只带预检需要的字段的 `ModelOption` 字面量（其余字段它不看） */
function modelOption(id, providerId, providerName, label, mode, hasKey) {
  return { id, providerId, providerName, label, providerCredentialMode: mode, providerUserHasKey: hasKey }
}

it('H1 缺 Key 的「各自 Key」Provider 被识别出来，并按 Provider 归并', () => {
  const models = [
    modelOption('m1', 'p1', '甲', '甲-1', 'PER_USER', false),
    modelOption('m2', 'p1', '甲', '甲-2', 'PER_USER', false),
    modelOption('m3', 'p2', '乙', '乙-1', 'PER_USER', true),
    modelOption('m4', 'p3', '丙', '丙-1', 'SHARED', false),
  ]
  const missing = missingModelKeyProviders(['m1', 'm2', 'm3', 'm4'], models)
  eq(missing.length, 1, '只有 p1 缺 Key')
  eq(missing[0].providerId, 'p1', '命中的 Provider')
  eq(missing[0].providerName, '甲', 'Provider 名')
  eq(missing[0].modelLabels.join('/'), '甲-1/甲-2', '同 Provider 的模型归并到一条')
})

it('H2 都已配置 / 共享 Key / 池内模型不在可选列表 ⇒ 不拦（返回空）', () => {
  const models = [
    modelOption('m1', 'p1', '甲', '甲-1', 'PER_USER', true),
    modelOption('m2', 'p3', '丙', '丙-1', 'SHARED', false),
  ]
  eq(missingModelKeyProviders(['m1', 'm2', 'm9'], models).length, 0, 'm9 不在列表里 ⇒ 跳过')
})

it('H3 AgentPicker 选中智能体时先预检：**一个能用的都没有**才弹窗且不导航', () => {
  const picker = read('../src/features/chat/AgentPicker.tsx')
  includes(picker, 'isConversationBlocked(', '用"有没有能用的模型"当准入判据')
  includes(picker, 'partitionPoolModels(', '先分"能用/被 Key 挡住"')
  includes(picker, 'missingModelKeyProviders(', '弹窗内容用同一判据')
  includes(picker, '<MissingModelKeyModal', '共用同一个弹窗组件')
  const guardAt = picker.indexOf('isConversationBlocked(')
  const onPickAt = picker.indexOf('onPick(agent.id)')
  assert(guardAt >= 0, '要有"没有能用的模型 ⇒ 弹窗"的分支')
  assert(onPickAt > guardAt, '该分支要在 `onPick` 之前 return（不导航 = 不开始对话）')
})

it('H4 ChatPage 兜底（发送前判本次要用的模型）+ 选择器拦截 + 共用一个弹窗', () => {
  const chatPage = read('../src/pages/chat/ChatPage.tsx')
  includes(chatPage, 'missingModelKeyProviders(', '用同一个纯判据')
  includes(chatPage, "conversationId === undefined", '只对**新建**对话（还没建出会话）预检')
  includes(chatPage, '<MissingModelKeyModal', '共用同一个弹窗组件')
  // 选择器换到缺 Key 的模型 ⇒ 不切换、弹窗
  includes(chatPage, 'handleSelectModel', '模型选择器有拦截')
  // 默认模型缺 Key ⇒ 自动换成能用的
  includes(chatPage, 'pickUsableModelId(', '新会话态自动换一个能用的模型')
  assert(
    chatPage.indexOf('handleSelectModel = useCallback') < chatPage.indexOf('onSelectModel={handleSelectModel}'),
    '选择器要接拦截后的回调，不是裸 setSelectedModelId',
  )
})

it('H5 弹窗「去配置」跳「我的凭据」的 Provider 分区，「取消」只关弹窗', () => {
  const modal = read('../src/features/chat/MissingModelKeyModal.tsx')
  includes(modal, 'credentialsSectionPath', '「去配置」跳「我的凭据」的 Provider 分区（2026-10-16 分区后）')
  includes(modal, 'onCancel={onClose}', '取消只关弹窗（"不建会话/不切换"由调用方拦截）')
})

it('H6 准入与"挑一个能用的"：有能用的就放行，默认缺 Key 时优先挑共享 Key 的模型', () => {
  const shared1 = modelOption('m1', 'p1', '甲', '甲-1', 'SHARED', false)
  const perUserNoKey = modelOption('m2', 'p2', '乙', '乙-1', 'PER_USER', false)
  const perUserHasKey = modelOption('m3', 'p3', '丙', '丙-1', 'PER_USER', true)
  const models = [shared1, perUserNoKey, perUserHasKey]

  const partition = partitionPoolModels(['m1', 'm2', 'm3'], models)
  eq(partition.usableModelIds.join(','), 'm1,m3', '能用：共享 + 各自(我已配)')
  eq(partition.blockedModelIds.join(','), 'm2', '被挡：各自(我未配)')
  eq(isConversationBlocked(partition), false, '有能用的 ⇒ 放行')
  eq(isConversationBlocked(partitionPoolModels(['m2'], models)), true, '一个能用的都没有 ⇒ 拦')

  eq(pickUsableModelId(['m1', 'm2'], models, () => 0), 'm1', '优先共享 Key')
  eq(pickUsableModelId(['m2', 'm3'], models, () => 0), 'm3', '没有共享则退而挑"我已配"的')
  eq(pickUsableModelId(['m2'], models, () => 0), null, '一个能用的都没有 ⇒ null')
})

// ───────────────────────────── 结论 ─────────────────────────────

console.log('')
if (failed === 0) {
  console.log(`${c.g}${c.b}✅ 聊天主页前端验收通过（P1-15）：${passed} 项全通过${c.x}`)
  console.log(`${c.d}   ⚠️ 浏览器可见路径（进站即聊天主页 / 平台功能高亮 + 管理展开 / 会话分组收缩 / 会话栏浮层开关 / 只读保留会话 / 输入框下图标控件 + 点击动效 / 专注工作区不挤）由用户人工端测${c.x}`)
  process.exit(0)
} else {
  console.log(`${c.r}${c.b}❌ 聊天主页前端验收未通过：${failed} 项失败 / ${passed} 项通过${c.x}`)
  process.exit(1)
}