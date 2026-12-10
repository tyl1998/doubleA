/**
 * 会话控件（**输入框下方**的一排控件：模型选择器 + 思考档位 + 自动审批 + 更多）
 *
 * 依据：`子方案/聊天主页与信息架构改造.md` §六 + **R4/R5 修订（2026-10-13）**
 *      + `子方案/模型思考力度与输出预算.md` §5.2 / §5.3（P1-27d 控件条收敛）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 承载演化：标题栏一行 → 齿轮 Popover → 标题栏内联 → 输入框下方控件条（R4）→ 模型回到**文字选择器**（R5）
 *          → **收敛到 4 个**（P1-27d：模型 / 思考 / 自动审批 / 更多）
 * ─────────────────────────────────────────────────────────────────────
 * 用户反馈（R4）：这些是**高频操作**，且放在标题栏会和智能体 chip / 消息区抢横向空间（窄屏、
 * 尤其 Code 模式「专注工作区」把对话列压到 360~420px 时，标题栏会挤成一团）。故移到输入框下方。
 * 用户反馈（R5）：**模型不能只给一个图标** —— 用户要一眼知道"现在用的是哪个模型"。
 * 故：模型仍是**文字选择器**（`Select`，显示当前模型名）；其余开关才用图标 + `Tooltip`。
 *
 * P1-27d 的收敛（2026-12-10）：控件条最多 9 个，窄屏挤成一团 ⇒ 默认只露 4 个：
 *   · **模型**（文字选择器）
 *   · **思考档位**（仅当前模型支持思考时出现：有档位用短下拉，仅开/关用灯泡开关）
 *   · **自动审批**（高频且涉及危险操作确认，不能藏）
 *   · **更多**（Popover：记入记忆 / Code 模式 / Skill 覆写）
 * 产物面板的收起/展开移到 `ArtifactPanel` 的 `panel__head`；Code 专注三选一移到
 * `WorkspacePanel` 的 `ws__head`（收起后由 `ChatPage` 头部的还原按钮接回）。
 *
 * ⚠️ **只换承载容器，不换开关的落点与顺序**：各开关的真值 / pending / 落库时机仍由 `ChatPage` 持有
 * （`onConversationCreated` 开流前落地）；本组件**无状态**（除动效用的一次性 `is-pop` 与「更多」开合）。
 *   · `Code 模式` 的判据与第三列**同源**（`showPanel`：只有 TaskAgent 有沙箱、有第三列）。
 */

import {
  BulbOutlined,
  CodeOutlined,
  ExperimentOutlined,
  MoreOutlined,
  RightOutlined,
  SafetyCertificateOutlined,
} from '@ant-design/icons'
import { Popover, Select, Switch, Tag, Tooltip } from 'antd'
import { useState, type ReactNode } from 'react'
import {
  REASONING_LEVEL_KEY,
  type AgentItem,
  type ReasoningChoice,
} from '@doubulea/shared'

import { useT } from '../../app/i18n.js'
import { SkillOverridePanel } from './SkillOverridePanel.js'

export interface ConversationSettingsProps {
  agent: AgentItem | undefined
  conversationId: string | undefined
  /** 本会话选用的模型（`undefined` = 走智能体默认模型） */
  selectedModelId: string | undefined
  onSelectModel: (modelId: string) => void
  /**
   * 缺 Key（「各自 Key」且我未配）的池内模型 id（2026-10-16）。给这些选项标一句「需配 Key」——
   * 让"选了会弹窗"可预期；判据与准入/预检同一份（`modelKeyGuard`），选项**不置灰**
   * （点了会就地弹"去配置"，比一个点不动的灰项有用）。
   */
  keyBlockedModelIds?: ReadonlySet<string>
  /**
   * P1-27：本轮思考档位。`undefined` = 走模型默认档位；`OFF` = 本轮关闭；
   * 其余值 = 模型支持的档位（由 `ChatPage` 在切换模型时回落）。
   */
  reasoningEffort: ReasoningChoice | undefined
  onChangeReasoningEffort: (value: ReasoningChoice | undefined) => void
  autoApprove: boolean
  autoApprovePending: boolean
  onToggleAutoApprove: (enabled: boolean) => void
  memoryExcluded: boolean
  memoryExcludedPending: boolean
  onToggleMemoryExcluded: (excluded: boolean) => void
  codeMode: boolean
  codeModePending: boolean
  onToggleCodeMode: (enabled: boolean) => void
  /** 第三列 / 工作区是否存在（TaskAgent 判据，与 ChatPage 的 `showPanel` 同源） */
  showPanel: boolean
  /** P1-24c-4b：会话设置里的「本会话的 Skill 覆写」；重建出的草稿交给父组件打开审核弹层 */
  onReviewDraft: (draftId: string) => void
}

/** Code 模式专注态（纯展示枚举；真值在 `ChatPage`，见那里的 `.chat--focus-*`） */
export type CodeFocus = 'none' | 'workspace' | 'chat'

/**
 * 一枚图标按钮：`active` 高亮 + 点击弹动（`is-pop`，动画结束自动摘掉 ⇒ 每次点击都重放）。
 * 用原生 `<button type="button">`：它住在 `ChatInput` 的 `<form>` 里，**不设 type 会提交表单**。
 */
function ControlButton(props: {
  icon: ReactNode
  label: string
  active?: boolean
  danger?: boolean
  busy?: boolean
  disabled?: boolean
  onClick: () => void
}) {
  const [pop, setPop] = useState(false)
  return (
    <Tooltip title={props.label}>
      <button
        type="button"
        className={
          'composer-control' +
          (props.active === true ? ' is-active' : '') +
          (props.danger === true ? ' is-danger' : '') +
          (props.busy === true ? ' is-busy' : '') +
          (pop ? ' is-pop' : '')
        }
        aria-pressed={props.active ?? false}
        aria-label={props.label}
        disabled={props.disabled ?? false}
        onClick={() => {
          props.onClick()
          setPop(true)
        }}
        onAnimationEnd={() => setPop(false)}
      >
        {props.icon}
      </button>
    </Tooltip>
  )
}

export function ConversationSettings(props: ConversationSettingsProps) {
  const { t } = useT()
  const { agent } = props
  const [overridesOpen, setOverridesOpen] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)

  // 池里有 2 个及以上模型才给选择器（否则只有默认模型、没有可选项；与改造前同判据）
  const modelPool = agent !== undefined && agent.modelId !== null && agent.models.length >= 2
  const currentModelId = props.selectedModelId ?? agent?.modelId ?? ''
  const currentModel = agent?.models.find((model) => model.modelId === currentModelId)
  const currentModelLabel = currentModel?.modelLabel ?? agent?.modelId ?? t('conversationSettings.defaultModel')

  // P1-27：只有当前模型声明支持思考时才画控件；档位集合为空 = 只给「开 / 关」开关
  const reasoningModel = currentModel?.supportsReasoning === true ? currentModel : undefined
  const reasoningDefaultLabel =
    reasoningModel?.reasoningEffort === null || reasoningModel?.reasoningEffort === undefined
      ? t('conversationSettings.reasoningDefault')
      : t('conversationSettings.reasoningDefaultNamed', {
          level: t(REASONING_LEVEL_KEY[reasoningModel.reasoningEffort]),
        })

  return (
    <div className="composer-controls" data-testid="conversation-settings">
      {/* 模型：**文字选择器**（R5：用户要一眼看到当前模型，不能只给图标）。
          池 ≥2 用下拉；只有 1 个（或未绑定 / 不可用）时退化成文字读数。 */}
      {agent === undefined ? null : agent.modelId === null ? (
        <Tag className="tag--danger" title={t('conversationSettings.unboundTip')}>
          {t('conversationSettings.unbound')}
        </Tag>
      ) : agent.modelAvailable === false ? (
        <Tag className="tag--danger" title={t('conversationSettings.unavailableTip')}>
          {t('conversationSettings.unavailable')}
        </Tag>
      ) : modelPool ? (
        <Select
          size="small"
          className="composer-model"
          value={currentModelId}
          onChange={props.onSelectModel}
          options={agent.models.map((m) => ({
            value: m.modelId,
            label: !m.available
              ? t('conversationSettings.modelDisabled', { label: m.modelLabel })
              : props.keyBlockedModelIds?.has(m.modelId) === true
                ? t('conversationSettings.modelNeedKey', { label: m.modelLabel })
                : m.modelLabel,
            disabled: !m.available,
          }))}
          title={t('conversationSettings.poolTip')}
        />
      ) : (
        <span className="composer-model-chip" title={t('conversationSettings.currentModel', { label: currentModelLabel })}>
          {currentModelLabel}
        </span>
      )}

      {/* 出网范围（P1-16a）**不在会话里配**（2026-10-14 用户定案）：统一在平台「出网策略」页配置。 */}

      {/* P1-27：思考档位。有档位 = 短下拉（默认 / 关闭 / 支持的档位）；空档位 = 仅开/关开关。 */}
      {reasoningModel === undefined ? null : reasoningModel.reasoningLevels.length === 0 ? (
        <ControlButton
          icon={<BulbOutlined />}
          active={props.reasoningEffort !== 'OFF'}
          label={
            props.reasoningEffort === 'OFF'
              ? t('conversationSettings.reasoningOffTip')
              : t('conversationSettings.reasoningOnTip')
          }
          onClick={() => props.onChangeReasoningEffort(props.reasoningEffort === 'OFF' ? undefined : 'OFF')}
        />
      ) : (
        <Select<ReasoningChoice | ''>
          size="small"
          className="composer-reasoning"
          value={props.reasoningEffort ?? ''}
          title={t('conversationSettings.reasoningSelectTip')}
          aria-label={t('conversationSettings.reasoning')}
          options={[
            { value: '', label: reasoningDefaultLabel },
            { value: 'OFF', label: t('conversationSettings.reasoningOff') },
            ...reasoningModel.reasoningLevels.map((level) => ({
              value: level,
              label: t(REASONING_LEVEL_KEY[level]),
            })),
          ]}
          onChange={(next) => props.onChangeReasoningEffort(next === '' ? undefined : next)}
        />
      )}

      <ControlButton
        icon={<SafetyCertificateOutlined />}
        active={props.autoApprove}
        busy={props.autoApprovePending}
        disabled={props.autoApprovePending}
        label={
          props.conversationId === undefined
            ? t('conversationSettings.autoApproveTipNew')
            : t('conversationSettings.autoApproveTipExisting')
        }
        onClick={() => props.onToggleAutoApprove(!props.autoApprove)}
      />

      {/* 低频项收进「更多」：记入记忆 / Code 模式 / Skill 覆写（P1-27d） */}
      <Popover
        trigger="click"
        placement="topLeft"
        open={moreOpen}
        onOpenChange={setMoreOpen}
        content={
          <div className="composer-more">
            <div className="composer-more__row">
              <span>
                <BulbOutlined /> {t('conversationSettings.moreMemory')}
              </span>
              <Switch
                size="small"
                checked={!props.memoryExcluded}
                loading={props.memoryExcludedPending}
                disabled={props.memoryExcludedPending}
                onChange={(checked) => props.onToggleMemoryExcluded(!checked)}
              />
            </div>
            {props.showPanel ? (
              <div className="composer-more__row">
                <span>
                  <CodeOutlined /> {t('conversationSettings.moreCodeMode')}
                </span>
                <Switch
                  size="small"
                  checked={props.codeMode}
                  loading={props.codeModePending}
                  disabled={props.codeModePending}
                  onChange={(checked) => props.onToggleCodeMode(checked)}
                />
              </div>
            ) : null}
            {props.conversationId === undefined ? null : (
              <button
                type="button"
                className="composer-more__row composer-more__action"
                onClick={() => {
                  setMoreOpen(false)
                  setOverridesOpen(true)
                }}
              >
                <span>
                  <ExperimentOutlined /> {t('skillOverride.entry')}
                </span>
                <RightOutlined className="composer-more__chevron" />
              </button>
            )}
          </div>
        }
      >
        <button
          type="button"
          className="composer-control"
          aria-label={t('conversationSettings.more')}
          title={t('conversationSettings.more')}
        >
          <MoreOutlined />
        </button>
      </Popover>

      <SkillOverridePanel
        conversationId={props.conversationId}
        open={overridesOpen}
        onClose={() => setOverridesOpen(false)}
        onReviewDraft={props.onReviewDraft}
      />
    </div>
  )
}
