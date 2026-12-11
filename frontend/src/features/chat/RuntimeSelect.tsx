/**
 * 会话运行环境选择器（P1-17a × P1-14 多机）—— 工作区头部一个**按钮**，点开是**按实例列出环境的弹窗**。
 *
 * 依据：`docs/子方案/Code模式工作区.md` §五之二 2（有就提供、没有就按需构建）、
 *      `docs/子方案/沙箱多机部署.md` §八 4（实例能力来自心跳）。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么改成"一个按钮 + 弹窗"（2026-10-19 用户反馈）
 * ─────────────────────────────────────────────────────────────────────
 * 旧形态在头部并排放了**两个**下拉（"在哪台实例" + "哪个运行时"），用户要先理解"实例"和"环境"
 * 是两个正交维度 —— 但产品语义上它们其实是一件事：**"这个会话在哪台机器、以什么环境跑"**。
 * 现在收成一个入口，弹窗里**以实例为第一层**：
 *   · 顶部：自动（按负载选择）—— 不选实例时的默认；
 *   · 下面：每台在线实例一张卡（繁忙度、地址、已有的环境标签）；
 *   · 卡片里的环境点一下就"选它"；**没有要的环境** ⇒ 卡片内提供"构建该环境"（需要那台能构建）。
 * 选择的结果仍是两个值（实例 + 运行时），由调用方落到 `POST /:id/instance` 与 `POST /:id/runtime`。
 *
 * ⚠️ 构建是**长任务**：启动拿 `buildId`、轮询进度（路径里带实例 id，任务只存在于那台），可取消。
 * ⚠️ 选中运行时 = **建容器时用哪份镜像**，下次派活生效；依赖在运行期装（P1-17b）。
 */

import { CloudServerOutlined, DownOutlined, PlusOutlined } from '@ant-design/icons'
import { App, AutoComplete, Button, Checkbox, Modal, Progress, Radio, Tag, Tooltip, Typography } from 'antd'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  SANDBOX_BUILD_PHASE_KEY,
  sandboxSelectionFromVariantId,
  sandboxVariantIdFromSelection,
  sandboxVariantLabel,
} from '@doubulea/shared'
import type { SandboxBuildJob, SandboxInstanceRuntimeItem, SandboxRuntimeSelection } from '@doubulea/shared'

import { useT, type Translate } from '../../app/i18n.js'
import {
  cancelSandboxBuildJob,
  fetchSandboxBuildJob,
  sandboxRuntimesQueryKey,
  startSandboxBuild,
  useSandboxRuntimes,
} from '../../api/sandbox.js'
import { mergeRuntimeChoices, runtimeChoiceAction, type RuntimeChoice } from './runtimeSelectModel.js'

/** 构建任务查询 key（按 `buildId`） */
const buildJobQueryKey = (buildId: string | null) => ['sandbox-build-job', buildId] as const

/**
 * 构建进度那一行：`phase` 的译文 + `detail`（组件名 / RUN 概要）由**前端**拼成人话。
 *
 * ⚠️ 不再读 `phaseLabel`（已废弃，仅为"新后端 + 旧前端"的灰度期保留）。
 * `detail` 为空（或旧后端没给）时只显示阶段名 —— **不要**产出 `(null)`。
 */
function buildPhaseText(job: SandboxBuildJob | undefined, t: Translate): string | null {
  if (job === undefined) return null
  const phase = t(SANDBOX_BUILD_PHASE_KEY[job.phase])
  const detail = job.detail
  if (detail === undefined || detail === null || detail === '') return phase
  return t('runtime.buildPhaseWithDetail', { phase, detail })
}

/** 繁忙度：槽位占用率 → 文案（没有负载快照 ⇒ "繁忙度未知"，不假装 0%） */
function busyText(item: SandboxInstanceRuntimeItem, t: Translate): string {
  const load = item.load
  if (load === null) return t('runtime.busyUnknown')
  if (load.slotsTotal <= 0) return t('runtime.busyUnknown')
  const ratio = Math.round((load.slotsUsed / load.slotsTotal) * 100)
  const queue = load.queueDepth > 0 ? t('runtime.busyQueue', { depth: load.queueDepth }) : ''
  return t('runtime.busy', {
    used: load.slotsUsed,
    total: load.slotsTotal,
    percent: ratio,
    queue,
  })
}

export interface RuntimeSelectProps {
  /** 当前会话的运行时变体 id（自由字符串；空串 = 空环境） */
  runtime: string
  pending: boolean
  /**
   * 选中运行时的回调。`ready` = 所选实例上**已有**该环境镜像（`true`）/ 没有（`false`，需构建）。
   * ⚠️ 调用方拿到的是"目标实例 + 运行时"的意图，落点与运行时由它分别下发。
   */
  onSelect: (runtime: string, ready: boolean) => void
  /** 用户点名的实例（`null` = 自动） */
  preferredInstance?: string | null
  onPreferredInstanceChange?: (instanceId: string | null) => void
  /** 构建任务的归属键（P1-25c-4；新会话还没有 conversationId，但 agentId 一直有） */
  agentId?: string
  conversationId?: string
}

export function RuntimeSelect({
  runtime,
  pending,
  onSelect,
  preferredInstance = null,
  onPreferredInstanceChange,
  agentId,
  conversationId,
}: RuntimeSelectProps) {
  const { t } = useT()
  // 走上下文里的 message：静态 `message` 拿不到 ConfigProvider 主题，且与页面反馈通道口径不一致
  const { message } = App.useApp()
  const query = useSandboxRuntimes()
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  /** 弹窗里**尚未提交**的实例选择（确认时才下发；`null` = 自动） */
  const [draftInstance, setDraftInstance] = useState<string | null>(preferredInstance)
  /** 正在构建的目标实例（决定构建上下文来自哪张卡） */
  const [buildTarget, setBuildTarget] = useState<string | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [checked, setChecked] = useState<Record<string, boolean>>({})
  const [versions, setVersions] = useState<Record<string, string>>({})
  const [buildId, setBuildId] = useState<string | null>(null)
  /** 构建弹窗**只是查看进度**（从列表里点"查看"进来的）：不参与"构建开始即打开"的联动 */
  const [buildBuilding, setBuildBuilding] = useState(false)
  const intentAppliedRef = useRef(false)
  /** 构建日志的滚动位置：用户往上翻看时不强行拉回底部（控制台习惯） */
  const buildLogRef = useRef<HTMLPreElement | null>(null)
  const buildLogStickToBottomRef = useRef(true)
  const [buildingVariant, setBuildingVariant] = useState<string | null>(null)
  const [buildInstanceId, setBuildInstanceId] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)
  const [canceling, setCanceling] = useState(false)

  const data = query.data
  const instances = data?.instances ?? []
  const languages = data?.languages ?? []
  const canBuild = data?.canBuild === true
  const hostMode = data?.execution === 'host'
  /**
   * **可选环境**（P1-25c-4）：控制面目录（`catalog`）优先，旧后端回退到实例并集。
   * 标签只表达安装态：`installed`（已就绪，直接选用）/ `pending`（待安装）；是否有 builder 是能力，
   * 只体现在可点性和 tooltip 上。
   */
  const choices = useMemo(
    () => mergeRuntimeChoices({ catalog: data?.catalog, instances, canBuild }),
    [data?.catalog, instances, canBuild],
  )
  const autoBuildable = instances.find((item) => item.canBuild)?.instanceId ?? null
  const buildAvailable = canBuild || autoBuildable !== null
  const selected = instances.find((item) => item.instanceId === preferredInstance)

  useEffect(() => {
    // host 模式的落点由控制面决定（`preferredInstance` 可能被自动落点写成某台 host），
    // 弹窗里只有"自动"一张卡 ⇒ 重开时必须回到自动选中，否则看起来像选择丢了。
    if (open) setDraftInstance(hostMode ? null : preferredInstance)
  }, [open, preferredInstance, hostMode])

  useEffect(() => {
    // 正在构建时用户关掉了对话框（遮罩 / 取消）⇒ 不强行拉回，进度仍可从列表里再点开
    if (buildId === null) {
      setPickerOpen(false)
      setBuildBuilding(false)
    }
  }, [buildId])

  const jobQuery = useQuery({
    queryKey: buildJobQueryKey(buildId),
    // 任务只存在于**发起它的那台**：轮询路径里带上实例 id，网关据此点名路由
    queryFn: () => fetchSandboxBuildJob(buildId as string, buildInstanceId),
    enabled: buildId !== null,
    refetchInterval: (q) => {
      const status = q.state.data?.status
      return status === undefined || status === 'running' ? 1500 : false
    },
  })
  const job: SandboxBuildJob | undefined = jobQuery.data

  useEffect(() => {
    const node = buildLogRef.current
    if (node === null || !buildLogStickToBottomRef.current) return
    node.scrollTop = node.scrollHeight
  }, [job?.log])

  const resetPicker = (): void => {
    setChecked({})
    setVersions({})
  }

  // 终态收口：成功 ⇒ 刷新列表 + 选用（落点=构建的实例）+ 关弹窗；失败/取消 ⇒ 提示
  useEffect(() => {
    if (job === undefined) return
    if (job.status === 'succeeded') {
      message.success(
        job.instanceId === null
          ? t('runtime.readyOkBuilder', { label: job.label })
          : t('runtime.readyOk', { label: job.label, instance: job.instanceId }),
      )
      void queryClient.invalidateQueries({ queryKey: sandboxRuntimesQueryKey })
      setPickerOpen(false)
      setBuildBuilding(false)
      resetPicker()
      setBuildId(null)
      setBuildingVariant(null)
      setBuildInstanceId(null)
      setBuildTarget(null)
      // v2 的构建任务在 builder 上跑（`instanceId=null`）：不要因此把用户点名的实例清掉。
      if (job.instanceId !== null) onPreferredInstanceChange?.(job.instanceId)
      // 切换成功 / 失败的提示由 onSelect（handleSelectRuntime）统一给；这里不提前报“已切换”，
      // 也不重复弹第二次成功提示。
      onSelect(job.variant, true)
    } else if (job.status === 'failed') {
      message.error(
        job.instanceId === null
          ? t('runtime.buildFailedPlain', { reason: job.error ?? t('runtime.unknownError') })
          : t('runtime.buildFailedWithInstance', {
              instance: job.instanceId,
              reason: job.error ?? t('runtime.unknownError'),
            }),
      )
      setBuildId(null)
      setBuildingVariant(null)
      setBuildInstanceId(null)
    } else if (job.status === 'canceled') {
      message.info(t('runtime.buildCanceled'))
      setBuildId(null)
      setBuildingVariant(null)
      setBuildInstanceId(null)
    }
  }, [job, onSelect, onPreferredInstanceChange, queryClient])

  const selection: SandboxRuntimeSelection[] = useMemo(
    () =>
      languages
        .filter((lang) => checked[lang.language] === true)
        .map((lang) => ({ language: lang.language, version: (versions[lang.language] ?? lang.defaultVersion).trim() }))
        .filter((sel) => sel.version !== ''),
    [languages, checked, versions],
  )
  const pickedVariant = sandboxVariantIdFromSelection(selection)

  /**
   * 启动一次构建（**选中即构建**也走这里；不要求先点"构建并选用"）。
   *
   * `target` 在 host 模式下恒为 `null`：任务在 builder 上跑，落点由控制面调度；legacy 模式仍可点名实例。
   */
  const runBuild = (components: readonly SandboxRuntimeSelection[], target: string | null): void => {
    if (components.length === 0 || starting || buildId !== null) return
    setStarting(true)
    startSandboxBuild([...components], { targetInstanceId: target, agentId, conversationId })
      .then((started) => {
        setBuildingVariant(started.variant)
        setBuildInstanceId(started.instanceId)
        setBuildId(started.buildId)
        if (started.instanceId !== null && started.instanceId !== target && started.status === 'failed') {
          message.warning(
            t('runtime.buildMismatch', { actual: started.instanceId, target: target ?? t('runtime.builderAuto') }),
          )
        }
      })
      .catch((error: unknown) => {
        // 启动失败不能留下“构建中 / 查看进度”的假状态；表单保留，用户可以直接重试。
        setBuildingVariant(null)
        setBuildInstanceId(null)
        message.error(
          t('runtime.buildStartFailed', { detail: error instanceof Error ? error.message : String(error) }),
        )
      })
      .finally(() => setStarting(false))
  }

  const doBuild = (): void => {
    if (selection.length === 0 || starting) return
    runBuild(selection, buildTarget)
  }

  /** 点一个环境：已就绪 ⇒ 直接选用；未就绪 ⇒ 选中即构建（P1-25c-4）；没有 builder ⇒ 明确提示 */
  const selectChoice = (choice: RuntimeChoice): void => {
    const action = runtimeChoiceAction(choice)
    if (action === 'select') {
      // 选中即提交并关掉弹窗 —— 否则它会压在"构建进度"弹窗下面，看起来像两种风格打架的叠层
      setDraftInstance(null)
      setOpen(false)
      onSelect(choice.id, true)
      return
    }
    if (action === 'blocked') {
      message.warning(t('runtime.builderOffline'))
      return
    }
    if (action === 'build') {
      // 一次只跟踪一个构建：已有构建时不再覆盖 `buildId` / `buildingVariant`，直接打开当前进度。
      if (buildId !== null) {
        if (buildingVariant !== null && buildingVariant !== choice.id) message.warning(t('runtime.buildBusy'))
        setOpen(false)
        openBuildProgress()
        return
      }
      if (starting) {
        message.warning(t('runtime.buildBusy'))
        return
      }
      const selectionOfChoice = sandboxSelectionFromVariantId(choice.id)
      if (selectionOfChoice === undefined || selectionOfChoice.length === 0) {
        message.error(t('runtime.buildStartFailed', { detail: choice.id }))
        return
      }
      setBuildTarget(hostMode ? null : autoBuildable)
      setOpen(false)
      // 让等待 buildId 的那一拍也显示用户刚选的组合（而不是空白表单）。
      setChecked(Object.fromEntries(selectionOfChoice.map((item) => [item.language, true])))
      setVersions(Object.fromEntries(selectionOfChoice.map((item) => [item.language, item.version])))
      setPickerOpen(true)
      runBuild(selectionOfChoice, hostMode ? null : autoBuildable)
    }
  }

  const doCancel = (): void => {
    if (buildId === null || canceling) return
    setCanceling(true)
    cancelSandboxBuildJob(buildId, buildInstanceId)
      .catch((error: unknown) =>
        message.error(t('runtime.cancelFailed', { detail: error instanceof Error ? error.message : String(error) })),
      )
      .finally(() => setCanceling(false))
  }

  const building = buildId !== null
  const buildPlace = job?.instanceId ?? buildInstanceId ?? null
  const progressPercent = Math.round((job?.progress ?? 0) * 100)
  /**
   * 列表里那张卡片上的环境**就是**本次构建产物 / 正在构建的那个：
   * 选中它已无意义（选它只会再开一次只看进度的弹窗），卡片上直接给"查看进度"。
   */
  const buildingKey = buildingVariant !== null && buildPlace !== null ? `${buildPlace}:${buildingVariant}` : null
  const isBuildingHere = (where: string | null, variantId: string): boolean =>
    buildingKey !== null && buildingKey === `${where ?? ''}:${variantId}`

  const openBuild = (instanceId: string | null): void => {
    setBuildTarget(instanceId)
    resetPicker()
    setPickerOpen(true)
  }

  /** 打开只看进度的构建弹窗（构建在别的卡片下进行时，从那一行进来） */
  const openBuildProgress = (): void => {
    setBuildBuilding(true)
    setPickerOpen(true)
  }

  /** 只看进度的那一屏：显示的是进行中的那次构建，不提供"换组件重新构建" */
  const showProgressOnly = buildBuilding && building

  /**
   * 构建成功后把"构建的运行时"下发给调用方。
   *
   * 现在**选中环境会立刻关掉列表弹窗**，新会话态的实例预置是排在"运行时"之前落地的
   * （见 `ChatPage#onConversationCreated`），所以运行时一变、落点就必须按新运行时重挑，
   * 否则用户"选了环境"却仍落在只有旧环境的那台。延迟一拍让落点先落地，之后再提交运行时。
   */
  useEffect(() => {
    if (conversationId !== undefined) return
    if (runtime === '' || intentAppliedRef.current) return
    intentAppliedRef.current = true
    const timer = window.setTimeout(() => onSelect(runtime, true), 0)
    return () => window.clearTimeout(timer)
  }, [conversationId, runtime, onSelect])

  const confirm = (): void => {
    setOpen(false)
    // 实例变化 → 先下发落点（后端可能 409：已被钉在别台 / 离线 / 缺能力，文案由它给）。
    // host 模式下实例列表为空、落点由调度器决定 ⇒ 不在这里下发（避免无谓的 /instance 409）。
    if (!hostMode && draftInstance !== preferredInstance) {
      onPreferredInstanceChange?.(draftInstance)
      // 只改了落点（没点环境）时也要说一声：改落点同样是"下次派活生效"
      if (conversationId !== undefined) {
        message.success(t('chat.instancePinned', { id: draftInstance ?? t('runtime.auto') }))
      }
    }
  }

  /** 按钮上显示"在哪台 · 什么环境"（没有选择时是"自动"） */
  const summary = hostMode ? t('runtime.auto') : `${preferredInstance ?? t('runtime.auto')}`
  const envLabel = runtime === '' ? t('runtime.emptyEnv') : sandboxVariantLabel(runtime)
  /**
   * 点名了实例，但它不在 `instances` 里（未就绪被后端滤掉 / 已离线）：
   * 这时弹窗里没有任何一张卡是选中的，用户会以为"选择丢了"—— 如实说出来。
   */
  const missingInstance = !hostMode && preferredInstance !== null && selected === undefined

  return (
    <>
      <Tooltip title={hostMode ? t('runtime.selectTooltipHost') : t('runtime.selectTooltip')}>
        <Button
          size="small"
          className={`ws-env-trigger${runtime !== '' ? ' is-configured' : ''}`}
          icon={pending ? undefined : <CloudServerOutlined className="ws-env-trigger__icon" />}
          loading={pending}
          onClick={() => setOpen(true)}
        >
          <span className={`ws-env-trigger__dot${missingInstance ? ' is-warn' : ''}`} aria-hidden="true" />
          <span className="ws-env-trigger__host">{summary}</span>
          <span className="ws-env-trigger__sep" aria-hidden="true" />
          <span className="ws-env-trigger__runtime">{envLabel}</span>
          <DownOutlined className="ws-env-trigger__caret" aria-hidden="true" />
        </Button>
      </Tooltip>

      {/* ── ① 选实例 + 选环境（按实例列卡片）────────────────────────────── */}
      <Modal
        title={t('runtime.modalTitle')}
        open={open}
        width={640}
        onCancel={() => setOpen(false)}
        onOk={confirm}
        okText={t('common.ok')}
        okButtonProps={{ loading: pending }}
      >
        <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
          {hostMode ? t('runtime.modalLeadHost') : t('runtime.modalLead')}
          {selected === undefined || selected.known ? null : t('runtime.modalLeadUnknown')}
        </Typography.Paragraph>
        {missingInstance ? (
          <Typography.Paragraph type="warning" style={{ marginBottom: 8 }}>
            {t('runtime.missingInstancePrefix')}
            <strong>{preferredInstance}</strong>
            {t('runtime.missingInstanceSuffix')}
          </Typography.Paragraph>
        ) : null}
<Radio.Group
            value={hostMode ? '' : draftInstance ?? ''}
          onChange={(event) => setDraftInstance(event.target.value === '' ? null : String(event.target.value))}
          style={{ display: 'block' }}
        >
          <div className="ws-env-list">
            <div
              className={`ws-env-card ws-env-card--auto${hostMode || draftInstance === null ? ' is-selected' : ''}`}
              data-testid="ws-env-auto"
              onClick={() => setDraftInstance(null)}
            >
              <Radio value="" />
              <div className="ws-env-card__body">
                <div className="ws-env-card__title">{hostMode ? t('runtime.autoCardTitleHost') : t('runtime.autoCardTitle')}</div>
                <div className="ws-env-card__meta">{hostMode ? t('runtime.autoCardMetaHost') : t('runtime.autoCardMeta')}</div>
                <div className="ws-env-card__envs">
                  <Tag
                    color={runtime === '' ? 'blue' : undefined}
                    style={{ cursor: 'pointer' }}
                    onClick={(event) => {
                      event.stopPropagation()
                      setDraftInstance(null)
                      setOpen(false)
                      onSelect('', true)
                    }}
                  >
                    {t('runtime.emptyEnvFull')}
                  </Tag>
                  {buildingVariant !== null && buildPlace === null ? (
                    <Button size="small" type="link" loading onClick={openBuildProgress}>
                      {t('runtime.viewBuildProgress', { label: sandboxVariantLabel(buildingVariant) })}
                    </Button>
                  ) : null}
                  {choices.map((choice) => {
                    const buildingChoice = buildingVariant === choice.id
                    return (
                      <Tooltip
                        key={choice.id}
                        title={
                          buildingChoice
                            ? t('runtime.buildRunningTag')
                            : choice.state === 'pending'
                              ? choice.canBuild
                                ? `${t('runtime.buildableTag')} · ${t('runtime.selectBuildNote')}`
                                : `${t('runtime.unbuildableTag')} · ${t('runtime.builderOffline')}`
                              : choice.hosts.length > 0
                                ? t('runtime.environmentsIn', {
                                    instances: choice.hosts.join(t('runtime.listSeparator')),
                                  })
                                : t('runtime.installedTag')
                        }
                      >
                        <Tag
                          color={
                            runtime === choice.id || buildingChoice
                              ? 'blue'
                              : choice.state === 'installed'
                                ? undefined
                                : 'orange'
                          }
                          style={{ cursor: choice.state === 'pending' && !choice.canBuild ? 'not-allowed' : 'pointer' }}
                          onClick={(event) => {
                            event.stopPropagation()
                            if (buildingChoice) {
                              setOpen(false)
                              openBuildProgress()
                              return
                            }
                            selectChoice(choice)
                          }}
                        >
                          {choice.label} ·{' '}
                          {buildingChoice
                            ? t('runtime.building')
                            : choice.state === 'installed'
                              ? t('runtime.installedTag')
                              : t('runtime.pendingTag')}
                        </Tag>
                      </Tooltip>
                    )
                  })}
                  {choices.length === 0 && instances.length > 0 ? (
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {t('runtime.allEmptyOnly')}
                    </Typography.Text>
                  ) : null}
                  {choices.length === 0 && hostMode ? (
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {t('runtime.catalogEmpty')}
                    </Typography.Text>
                  ) : null}
                  <Tooltip
                    title={
                      !buildAvailable
                        ? t('runtime.noBuildableInstance')
                        : hostMode
                          ? t('runtime.builderAuto')
                          : autoBuildable === null
                            ? t('runtime.builderAuto')
                            : t('runtime.autoPickBuildable', { instance: autoBuildable })
                    }
                  >
                    <Button
                      size="small"
                      type="link"
                      icon={<PlusOutlined />}
                      disabled={!buildAvailable}
                      onClick={(event) => {
                        event.stopPropagation()
                        if (buildAvailable) openBuild(hostMode ? null : autoBuildable)
                      }}
                    >
                      {t('runtime.buildNewEnv')}
                    </Button>
                  </Tooltip>
                </div>
                {runtime !== '' && !choices.some((entry) => entry.id === runtime) ? (
                  <Typography.Text type="warning" style={{ fontSize: 12 }}>
                    {t('runtime.noneHasEnv', { env: envLabel })}
                  </Typography.Text>
                ) : null}
                {!canBuild && choices.some((choice) => choice.state === 'pending') ? (
                  <Typography.Text type="warning" style={{ fontSize: 12 }}>
                    {t('runtime.noBuilderCatalog')}
                  </Typography.Text>
                ) : null}
              </div>
            </div>
            {instances.map((item) => {
              const has = item.runtimes.some((entry) => entry.id === runtime)
              // ★ 未就绪（节点自检失败）的实例**可见但不可选**：后端已把它从列表里滤掉，
              //   这里再挡一次只为兜住缓存里的旧数据（选择器不应该给出一个"能用但其实用不了"的选项）
              const unavailable = item.ready === false
              return (
                <div
                  key={item.instanceId}
                  className={`ws-env-card${draftInstance === item.instanceId ? ' is-selected' : ''}${unavailable ? ' is-disabled' : ''}`}
                  data-testid={`ws-env-instance-${item.instanceId}`}
                >
                  <Radio value={item.instanceId} disabled={unavailable} />
                  <div className="ws-env-card__body">
                    <div className="ws-env-card__title">
                      {t('runtime.instanceLabel', { id: item.instanceId })}
                      <Typography.Text type="secondary" style={{ fontSize: 12, marginLeft: 8 }}>
                        {item.advertiseAddr}
                      </Typography.Text>
                    </div>
                    <div className="ws-env-card__meta">
                      {unavailable
                        ? t('runtime.notReady', {
                            missing: item.missing.join(t('runtime.listSeparator')) || t('runtime.notReadyDefault'),
                          })
                        : busyText(item, t)}
                    </div>
                    <div className="ws-env-card__envs">
                      {/* 空环境（`none`）恒可选：它是目录之外的独立入口，不触发构建 */}
                      <Tag
                        color={runtime === '' && draftInstance === item.instanceId ? 'blue' : undefined}
                        style={{ cursor: 'pointer' }}
                          onClick={() => {
                            setDraftInstance(item.instanceId)
                            setOpen(false)
                            onSelect('', true)
                          }}
                        >
                          {t('runtime.emptyEnv')}
                      </Tag>
                      {/* 这台正在构建：环境还没进列表 ⇒ 直接给"查看进度"，而不是一片空白 */}
                      {buildingVariant !== null && buildPlace === item.instanceId ? (
                        <Button size="small" type="link" loading onClick={openBuildProgress}>
                          {t('runtime.viewBuildProgress', { label: sandboxVariantLabel(buildingVariant) })}
                        </Button>
                      ) : null}
                      {item.known ? (
                        <>
                          {item.runtimes.length === 0 ? (
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                              {t('runtime.noExtraRuntime')}
                            </Typography.Text>
                          ) : null}
                          {item.runtimes.map((entry) => {
                            const inProgress = isBuildingHere(item.instanceId, entry.id)
                            return (
                              <Tooltip
                                key={entry.id}
                                title={inProgress ? t('runtime.buildRunningTag') : undefined}
                              >
                                <Tag
                                  color={inProgress ? 'orange' : runtime === entry.id ? 'blue' : undefined}
                                  style={{ cursor: inProgress ? 'default' : 'pointer' }}
                                  onClick={() => {
                                    if (inProgress) return
                                    setDraftInstance(item.instanceId)
                                    setOpen(false)
                                    onSelect(entry.id, true)
                                  }}
                                >
                                  {entry.label}
                                </Tag>
                              </Tooltip>
                            )
                          })}
                        </>
                      ) : (
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                          {t('runtime.capabilityUnknown')}
                        </Typography.Text>
                      )}
                      <Tooltip
                        title={
                          canBuild || item.canBuild
                            ? t('runtime.buildHereTooltip')
                            : t('runtime.cannotBuildTooltip')
                        }
                      >
                        <Button
                          size="small"
                          type="link"
                          icon={<PlusOutlined />}
                          disabled={!canBuild && !item.canBuild}
                          onClick={() => openBuild(item.instanceId)}
                        >
                          {t('runtime.buildNewEnv')}
                        </Button>
                      </Tooltip>
                    </div>
                    {runtime !== '' && item.known && !has && draftInstance === item.instanceId ? (
                      <Typography.Text type="warning" style={{ fontSize: 12 }}>
                        {t('runtime.thisLacksEnv', { env: envLabel })}
                      </Typography.Text>
                    ) : null}
                  </div>
                </div>
              )
            })}
            {instances.length === 0 && !hostMode ? (
              <Typography.Text type="secondary">
                {query.isLoading ? t('runtime.loadingInstances') : t('runtime.noOnlineInstance')}
              </Typography.Text>
            ) : null}
          </div>
        </Radio.Group>
      </Modal>

      {/*
        ── ② 构建运行时镜像 ────────────────────────────────────────────────
        与 ① 同一视觉语言（卡片列表），且**不会叠在 ① 上面**：选中环境时 ① 立即关闭，
        这里只作为单独的一层出现（构建进度 / 勾选语言）。
        ⚠️ 构建进行中时**允许关闭**（等价于"收起到后台"）：进度仍在轮询，成功照样选用并提示；
           要中止构建请点卡片里的「取消构建」—— 关窗不等于取消。
      */}
      <Modal
        title={
          building
            ? t('runtime.buildProgressTitle', { variant: sandboxVariantLabel(buildingVariant ?? '') })
            : hostMode
              ? t('runtime.buildModalTitleIdleBuilder')
              : t('runtime.buildModalTitleIdle', { instance: buildTarget ?? t('runtime.notSelected') })
        }
        open={pickerOpen}
        width={building ? 'min(1040px, 94vw)' : 560}
        style={building ? { top: 24 } : undefined}
        onCancel={() => {
          setPickerOpen(false)
          setBuildBuilding(false)
        }}
        onOk={showProgressOnly ? () => setPickerOpen(false) : doBuild}
        okText={building ? t('common.close') : starting ? t('runtime.starting') : t('runtime.buildAndUse')}
        okButtonProps={{ disabled: !building && (selection.length === 0 || starting) }}
        confirmLoading={!building && starting}
        footer={
          building
            ? [
                <Button key="hide-build" onClick={() => setPickerOpen(false)}>
                  {t('runtime.hideBuildProgress')}
                </Button>,                <Button key="cancel-build" danger loading={canceling} onClick={doCancel}>
                  {t('runtime.cancelBuild')}
                </Button>,
              ]
            : undefined
        }
      >
        {building ? (
          <div className="ws-env-list">
            <div className="ws-env-card is-selected">
              <div className="ws-env-card__body">
                <div className="ws-env-card__title">
                  {sandboxVariantLabel(buildingVariant ?? '')}
                  <Tag color="orange" style={{ marginLeft: 8 }}>
                    {t('runtime.building')}
                  </Tag>
                </div>
                <div className="ws-env-card__meta">
                  {buildPlace === null ? t('runtime.builderAuto') : t('runtime.instanceLabel', { id: buildPlace })}
                  {buildTarget !== null && job?.instanceId !== null && job?.instanceId !== undefined && job.instanceId !== buildTarget ? (
                    <>
                      {' · '}
                      {t('runtime.buildMismatchTag', { target: buildTarget })}
                    </>
                  ) : null}
                </div>
                <Progress percent={progressPercent} status="active" style={{ marginTop: 4, marginBottom: 0 }} />
                <div className="ws-env-card__meta">
                  {buildPhaseText(job, t) ?? t('runtime.building')} · {t('runtime.buildingHint')}
                </div>
                {job !== undefined && job.log !== '' ? (
                  <div style={{ marginTop: 8 }}>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {t('runtime.buildLogLabel')}
                    </Typography.Text>
                    <pre
                      ref={buildLogRef}
                      onScroll={(event) => {
                        const el = event.currentTarget
                        buildLogStickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
                      }}
                      style={{
                        margin: '6px 0 0',
                        padding: '12px 14px',
                        height: 'min(52vh, 520px)',
                        minHeight: 220,
                        overflow: 'auto',
                        borderRadius: 8,
                        border: '1px solid rgba(255,255,255,0.14)',
                        background: '#0b1020',
                        color: '#d6e2ff',
                        fontFamily: "'SFMono-Regular', Menlo, Consolas, 'Liberation Mono', monospace",
                        fontSize: 12.5,
                        lineHeight: 1.55,
                        whiteSpace: 'pre-wrap',
                        wordBreak: 'break-word',
                        tabSize: 2,
                      }}
                    >
                      {job.log}
                    </pre>
                  </div>
                ) : (
                  <div style={{ marginTop: 8 }}>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {t('runtime.buildLogLabel')}
                    </Typography.Text>
                    <pre
                      ref={buildLogRef}
                      style={{
                        margin: '6px 0 0',
                        padding: '12px 14px',
                        height: 120,
                        overflow: 'auto',
                        borderRadius: 8,
                        border: '1px solid rgba(255,255,255,0.14)',
                        background: '#0b1020',
                        color: 'rgba(214,226,255,0.6)',
                        fontFamily: "'SFMono-Regular', Menlo, Consolas, 'Liberation Mono', monospace",
                        fontSize: 12.5,
                        lineHeight: 1.55,
                      }}
                    >
                      {t('runtime.buildLogWaiting')}
                    </pre>
                  </div>
                )}
              </div>
            </div>
          </div>
        ) : (
          <>
            <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
              {hostMode ? (
                t('runtime.buildWillRunBuilder')
              ) : (
                <>
                  {t('runtime.buildWillRunPrefix')}
                  <Tag color="blue">{buildTarget ?? t('runtime.notSelected')}</Tag>
                  {t('runtime.buildWillRunSuffix')}
                </>
              )}
            </Typography.Paragraph>
            {languages.map((lang) => {
              const on = checked[lang.language] === true
              return (
                <div key={lang.language} className="ws-env-card ws-env-card--lang">
                  <Checkbox
                    checked={on}
                    onChange={(event) => {
                      const next = event.target.checked
                      setChecked((prev) => ({ ...prev, [lang.language]: next }))
                      setVersions((prev) =>
                        prev[lang.language] === undefined ? { ...prev, [lang.language]: lang.defaultVersion } : prev,
                      )
                    }}
                  >
                    {lang.label}
                  </Checkbox>
                  {on ? (
                    <AutoComplete
                      size="small"
                      style={{ width: 160, marginLeft: 'auto' }}
                      value={versions[lang.language] ?? lang.defaultVersion}
                      options={lang.suggestions.map((value) => ({ value }))}
                      placeholder={lang.hint}
                      onChange={(value: string) => setVersions((prev) => ({ ...prev, [lang.language]: value }))}
                    />
                  ) : (
                    <Typography.Text type="secondary" style={{ fontSize: 12, marginLeft: 'auto' }}>
                      {lang.hint}
                      {lang.baseVersion != null
                        ? t(lang.baseVersionSource === 'toolbox' ? 'runtime.baseVersionToolbox' : 'runtime.baseVersion', {
                            version: lang.baseVersion,
                          })
                        : ''}
                    </Typography.Text>
                  )}
                </div>
              )
            })}
            <div style={{ marginTop: 12 }}>
              {t('runtime.willBuild')}
              <Tag color="blue">{sandboxVariantLabel(pickedVariant)}</Tag>
              {selection.length === 0 ? (
                <Typography.Text type="secondary">{t('runtime.noLanguagePicked')}</Typography.Text>
              ) : null}
            </div>
          </>
        )}
      </Modal>
    </>
  )
}
