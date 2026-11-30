/**
 * 沙箱 host（`/admin/sandbox-hosts`，**ADMIN**）—— "v2 执行面现在有哪些 host、各自能不能接活"
 *
 * 依据：`docs/子方案/沙箱制品与部署解耦.md` §四（`sandbox:host` 注册值 / 管理页）/
 *       §3.3（Host API）/ §9（egress revision 滞后）/ 实施计划 P1-25b-7；
 *       契约 `shared/src/sandboxHost.ts`；接口 `api/sandboxHosts.ts`。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 本页是执行面唯一的运维视图
 * ─────────────────────────────────────────────────────────────────────
 * 本页看的是 **v2** 的 `sandbox:host:*`（控制面调度 / 制品 / 侧车）。旧的
 * `/admin/sandbox-instances`（控制面注册表）随 P1-25e-4 退役。
 *
 * ⚠️ **只读列表 + 两个受控写操作**：
 *   · 摘流 → 写 `sandbox:host-drain:{hostId}`（只挡新会话；已钉住的继续，**不等于下线**）；
 *   · 补拉制品 → 逐项调 host 的制品接口（**只拉取**；`ready` / 运行时列表要等 host 重启后自检才变）。
 *   列表本身只读注册值；明细才实时打 host（health / sidecars / artifacts），三块各自可失败。
 */

import { Alert, Button, Modal, Space, Table, Tabs, Tag, Tooltip, Typography, type TableColumnsType } from 'antd'
import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'

import type {
  HostArtifactKind,
  HostBootstrapStepState,
  Locale,
  MessageKey,
  SandboxBuildAuditJob,
  SandboxBuildAuditView,
  SandboxCapacityHostItem,
  SandboxCapacityView,
  SandboxContractBuilderItem,
  SandboxContractHostItem,
  SandboxContractSkewVerdict,
  SandboxContractsView,
  SandboxEgressHostItem,
  SandboxEgressView,
  SandboxHostBootstrapResult,
  SandboxHostBootstrapStep,
  SandboxHostCatalogView,
  SandboxHostDetail,
  SandboxHostItem,
} from '@doubulea/shared'

import {
  SANDBOX_HOSTS_QUERY_KEY,
  SANDBOX_OBSERVABILITY_QUERY_KEY,
  useBootstrapSandboxHost,
  useSandboxHostDetail,
  useSandboxHosts,
  useSandboxObservability,
  useSetSandboxHostDrained,
} from '../../api/sandboxHosts.js'
import { EmptyState, ErrorState, TableSkeleton } from '../../components/ListStates.js'
import { useT, type Translate } from '../../app/i18n.js'
import { localeTag } from '../../app/locale.js'
import {
  ageText,
  artifactVerdictLabel,
  bootstrapSummary,
  buildAuditStatusLabel,
  buildAuditSummary,
  buildDurationText,
  buildPhaseLabel,
  capacityRatioText,
  capacityText,
  contractSkewVerdictLabel,
  contractVersionsText,
  drainActionView,
  egressLagView,
  egressLagVerdictLabel,
  failedStepText,
  hostArtifactView,
  hostSidecarStatusLabel,
  observabilitySummary,
  observabilitySummaryItems,
  runtimeArtifactText,
  sandboxHostState,
  sandboxHostStateLabel,
  type SandboxHostArtifactView,
  type SandboxHostState,
} from './sandboxHostsModel.js'

const STATE_COLOR: Record<SandboxHostState, string> = {
  online: 'green',
  stale: 'red',
}

const ARTIFACT_KIND_KEY = {
  runtime: 'label.hostArtifactKind.runtime',
  toolbox: 'label.hostArtifactKind.toolbox',
  agent: 'label.hostArtifactKind.agent',
  egress: 'label.hostArtifactKind.egress',
  relay: 'label.hostArtifactKind.relay',
  dockerCli: 'label.hostArtifactKind.dockerCli',
  host: 'label.hostArtifactKind.host',
} as const satisfies Record<HostArtifactKind, MessageKey>

function artifactCellText(view: SandboxHostArtifactView, t: Translate, locale: Locale): string {
  return [
    `${t('sandboxHost.artifact.toolbox')} ${artifactVerdictLabel(view.toolbox, locale)}`,
    `${t('sandboxHost.artifact.agent')} ${artifactVerdictLabel(view.agent, locale)}`,
    `${t('sandboxHost.artifact.runtime')} ${runtimeArtifactText(view)}`,
  ].join(' · ')
}

function artifactCellTooltip(view: SandboxHostArtifactView, t: Translate): string {
  const lines: string[] = []
  if (view.missingRuntimes.length > 0) {
    lines.push(t('sandboxHost.artifact.missingTooltip', { list: view.missingRuntimes.join(t('common.listSeparator')) }))
  }
  if (view.mismatchedRuntimes.length > 0) {
    lines.push([t('sandboxHost.artifact.mismatch'), view.mismatchedRuntimes.join(t('common.listSeparator'))].join(t('common.listSeparator')))
  }
  return lines.length === 0 ? '' : lines.join(' · ')
}

function columnsFor(args: {
  now: number
  offlineAfterSec: number
  catalog: SandboxHostCatalogView | undefined
  t: Translate
  locale: Locale
}): TableColumnsType<SandboxHostItem> {
  const { t } = args
  return [
    {
      title: t('sandboxHost.colHost'),
      dataIndex: 'hostId',
      render: (_, item) => (
        <div className="kb-cell__stack">
          <span className="kb-cell__name">{item.hostId}</span>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {item.hostApiUrl}
          </Typography.Text>
        </div>
      ),
    },
    {
      title: t('sandboxHost.colStatus'),
      key: 'state',
      width: 190,
      render: (_, item) => {
        const view = sandboxHostState(item, { now: args.now, offlineAfterSec: args.offlineAfterSec })
        return (
          <Space size={4} wrap>
            <Tag color={STATE_COLOR[view.state]}>{sandboxHostStateLabel(view.state, args.locale)}</Tag>
            {item.ready ? (
              <Tag color="green">{t('sandboxHost.readyTag')}</Tag>
            ) : (
              <Tooltip title={t('sandboxHost.notReadyTooltip', { detail: item.detail ?? t('sandboxHost.unknown') })}>
                <Tag color="orange">{t('sandboxHost.notReadyTag')}</Tag>
              </Tooltip>
            )}
            {item.drained && (
              <Tooltip title={t('sandboxHost.drainedTooltip')}>
                <Tag color="default">{t('sandboxHost.drainedTag')}</Tag>
              </Tooltip>
            )}
          </Space>
        )
      },
    },
    { title: t('sandboxHost.colPlatform'), dataIndex: 'hostPlatform', width: 140 },
    {
      title: t('sandboxHost.colCapacity'),
      key: 'capacity',
      width: 130,
      align: 'right',
      render: (_, item) => <span className="ratio">{capacityText(item)}</span>,
    },
    {
      title: t('sandboxHost.colQueue'),
      key: 'queue',
      width: 80,
      align: 'right',
      render: (_, item) => <span className="num">{item.capacity.queueDepth}</span>,
    },
    {
      title: t('sandboxHost.colArtifacts'),
      key: 'artifacts',
      width: 280,
      render: (_, item) => {
        if (args.catalog === undefined) return <span className="ratio">{t('sandboxHost.unknown')}</span>
        const view = hostArtifactView(item, args.catalog)
        const tooltip = artifactCellTooltip(view, t)
        const text = <span className="ratio">{artifactCellText(view, t, args.locale)}</span>
        return tooltip === '' ? text : <Tooltip title={tooltip}>{text}</Tooltip>
      },
    },
    {
      title: t('sandboxHost.colHeartbeat'),
      key: 'heartbeat',
      width: 110,
      align: 'right',
      render: (_, item) => {
        const age = Math.max(0, args.now - item.heartbeatAt)
        return (
          <Tooltip title={`${t('sandboxHost.heartbeatTooltip')} · ${new Date(item.heartbeatAt).toLocaleTimeString(localeTag(args.locale))}`}>
            <span className="ratio">{ageText(age)}</span>
          </Tooltip>
        )
      },
    },
    {
      title: t('sandboxHost.colManage'),
      key: 'manage',
      width: 170,
      render: (_, item) => (
        <Space size={4} wrap>
          <DrainButton item={item} />
        </Space>
      ),
    },
  ]
}

export function SandboxHostsPage() {
  const { t, locale } = useT()
  const queryClient = useQueryClient()
  const query = useSandboxHosts()
  const [now, setNow] = useState(() => Date.now())
  const data = query.data

  /** 心跳年龄要随时间走（不能卡在上一次响应的快照上）；1s 只重算本地读数，不打接口 */
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [])

  const refresh = (): void => {
    setNow(Date.now())
    void query.refetch()
    void queryClient.invalidateQueries({ queryKey: SANDBOX_OBSERVABILITY_QUERY_KEY })
  }

  return (
    <>
      <div className="page__head">
        <div>
          <h1>{t('sandboxHost.title')}</h1>
          <p className="page__lead">
            {t('sandboxHost.leadPrefix')}
            <code>sandbox:host:*</code>
            {t('sandboxHost.leadMid')}
            <code>sandbox:host-drain:*</code>
            {t('sandboxHost.leadMid2')}
            <code>release.json</code>
            {t('sandboxHost.leadTail')}
          </p>
        </div>
        <Button onClick={refresh} loading={query.isFetching}>
          {t('sandboxHost.refresh')}
        </Button>
      </div>

      {data?.error != null && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 'var(--sp-5)' }}
          message={t('sandboxHost.readFailed')}
          description={<Typography.Text code>{data.error}</Typography.Text>}
        />
      )}

      <ObservabilityPanel now={now} />

      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 'var(--sp-5)' }}
        message={t('sandboxHost.aboutTitle')}
        description={
          <ul style={{ margin: 0, paddingInlineStart: 20 }}>
            <li>{t('sandboxHost.aboutHeartbeat')}</li>
            <li>
              <strong>{t('sandboxHost.aboutDrainStrong')}</strong>
              {t('sandboxHost.aboutDrain')}
            </li>
            <li>
              <strong>{t('sandboxHost.aboutBootstrapStrong')}</strong>
              {t('sandboxHost.aboutBootstrap')}
            </li>
            <li>
              <strong>{t('sandboxHost.aboutCatalogStrong')}</strong>
              {t('sandboxHost.aboutCatalog')}
            </li>
          </ul>
        }
      />

      {data !== undefined && data.catalog.available === false && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 'var(--sp-5)' }}
          message={t('sandboxHost.artifact.unknown')}
          description={<Typography.Text code>{data.catalog.error ?? t('sandboxHost.unknown')}</Typography.Text>}
        />
      )}

      <section className="card">
        {query.isPending ? (
          <div style={{ padding: 'var(--sp-4)' }}>
            <TableSkeleton rows={3} />
          </div>
        ) : query.isError ? (
          <div style={{ padding: 'var(--sp-4)' }}>
            <ErrorState
              title={t('sandboxHost.listLoadFailed')}
              error={query.error}
              retrying={query.isFetching}
              onRetry={refresh}
            />
          </div>
        ) : data !== undefined && data.hosts.length === 0 ? (
          <div style={{ padding: 'var(--sp-4)' }}>
            <EmptyState title={t('sandboxHost.emptyTitle')} lead={t('sandboxHost.emptyLead')} />
          </div>
        ) : (
          <Table<SandboxHostItem>
            rowKey="hostId"
            size="middle"
            columns={columnsFor({
              now,
              offlineAfterSec: data?.offlineAfterSec ?? 60,
              catalog: data?.catalog,
              t,
              locale,
            })}
            dataSource={data?.hosts ?? []}
            loading={false}
            pagination={{ pageSize: 20, showSizeChanger: false, hideOnSinglePage: true }}
            expandable={{
              expandedRowRender: (item) => <HostDetail host={item} catalog={data?.catalog} />,
            }}
            scroll={{ x: 1300 }}
          />
        )}
      </section>
    </>
  )
}

/**
 * 观测面板（P1-25f-3）：顶部摘要条 + 四块只读视图。
 *
 * ⚠️ 全部读数来自 `GET /api/admin/sandbox/observability`；本组件**不发任何写请求**，
 *    也不在这里拼中文 —— 文案函数与派生逻辑都在 `sandboxHostsModel.ts`。
 */
function ObservabilityPanel({ now }: { now: number }) {
  const { t, locale } = useT()
  const query = useSandboxObservability()
  const data = query.data

  if (query.isPending) {
    return (
      <section className="card" style={{ marginBottom: 'var(--sp-5)' }} data-testid="sandbox-observability">
        <div style={{ padding: 'var(--sp-4)' }}>
          <TableSkeleton rows={2} />
        </div>
      </section>
    )
  }
  if (query.isError || data === undefined) {
    return (
      <section className="card" style={{ marginBottom: 'var(--sp-5)' }} data-testid="sandbox-observability">
        <div style={{ padding: 'var(--sp-4)' }}>
          <ErrorState
            title={t('sandboxObservability.loadFailed')}
            error={query.error}
            retrying={query.isFetching}
            onRetry={() => void query.refetch()}
          />
        </div>
      </section>
    )
  }

  const summary = observabilitySummary(data)
  const items = observabilitySummaryItems(summary, locale)
  const gc = data.artifactGc

  return (
    <section className="card" style={{ marginBottom: 'var(--sp-5)' }} data-testid="sandbox-observability">
      <div className="card__head">
        <div className="card__title">{t('sandboxObservability.title')}</div>
        <div className="card__head-right">
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {t('sandboxObservability.updatedAt', {
              time: new Date(data.generatedAt).toLocaleTimeString(localeTag(locale)),
              sec: data.cacheTtlSec,
            })}
          </Typography.Text>
          <Button size="small" onClick={() => void query.refetch()} loading={query.isFetching}>
            {t('sandboxObservability.refresh')}
          </Button>
        </div>
      </div>
      <div className="card__body">
        <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 'var(--sp-3)', fontSize: 12 }}>
          {t('sandboxObservability.lead')}
        </Typography.Text>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
            gap: 'var(--sp-3)',
            marginBottom: 'var(--sp-4)',
          }}
        >
          {items.map((item) => (
            <div key={item.key} style={{ border: '1px solid var(--rule)', borderRadius: 8, padding: 'var(--sp-3)' }}>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {item.label}
              </Typography.Text>
              <div
                style={{
                  fontSize: 20,
                  fontWeight: 600,
                  fontVariantNumeric: 'tabular-nums',
                  color: item.alert ? 'var(--danger)' : undefined,
                }}
              >
                {item.value}
              </div>
            </div>
          ))}
        </div>

        {gc !== null && (
          <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 'var(--sp-3)', fontSize: 12 }}>
            {gc.running
              ? t('sandboxObservability.gc.running', { sec: gc.intervalSec })
              : t('sandboxObservability.gc.stopped')}
            {' · '}
            {gc.lastRunAt === null
              ? t('sandboxObservability.gc.never')
              : t('sandboxObservability.gc.lastRun', {
                  time: new Date(gc.lastRunAt).toLocaleString(localeTag(locale)),
                })}
          </Typography.Text>
        )}

        <Tabs
          size="small"
          className="obs-tabs"
          items={[
            {
              key: 'contracts',
              label: t('sandboxObservability.tab.contracts'),
              children: <ContractsPanel view={data.contracts} />,
            },
            {
              key: 'capacity',
              label: t('sandboxObservability.tab.capacity'),
              children: <CapacityPanel view={data.capacity} />,
            },
            {
              key: 'egress',
              label: t('sandboxObservability.tab.egress'),
              children: <EgressPanel view={data.egress} />,
            },
            {
              key: 'builds',
              label: t('sandboxObservability.tab.builds'),
              children: <BuildAuditPanel view={data.buildAudit} now={now} />,
            },
          ]}
        />
      </div>
    </section>
  )
}

function verdictColor(verdict: SandboxContractSkewVerdict | 'lagging'): string {
  if (verdict === 'ok') return 'green'
  if (verdict === 'unknown') return 'default'
  return 'red'
}

interface ContractRow {
  key: string
  subject: string
  online: boolean
  expected: string
  actual: string
  verdict: SandboxContractSkewVerdict
  error: string | null
}

function contractRows(view: SandboxContractsView, t: Translate): ContractRow[] {
  const expectedHost = view.expected === null ? t('sandboxObservability.none') : String(view.expected.hostApi)
  const expectedBuilder = view.expected === null ? t('sandboxObservability.none') : String(view.expected.buildApi)
  const actualText = (actual: number | null): string =>
    actual === null ? t('sandboxObservability.unknown') : String(actual)
  const hosts = view.hosts.map((host: SandboxContractHostItem) => ({
    key: `host:${host.hostId}`,
    subject: host.hostId,
    online: host.online,
    expected: expectedHost,
    actual: actualText(host.actual),
    verdict: host.verdict,
    error: host.error,
  }))
  const builders = view.builders.map((builder: SandboxContractBuilderItem) => ({
    key: `builder:${builder.builderId}`,
    subject: builder.builderId,
    online: builder.online,
    expected: expectedBuilder,
    actual: actualText(builder.actual),
    verdict: builder.verdict,
    error: builder.error,
  }))
  return [...hosts, ...builders]
}

function ContractsPanel({ view }: { view: SandboxContractsView }) {
  const { t, locale } = useT()
  const rows = contractRows(view, t)
  const columns: TableColumnsType<ContractRow> = [
    {
      title: t('sandboxObservability.contracts.colSubject'),
      key: 'subject',
      render: (_, row) => (
        <Space size={4}>
          <span className="kb-cell__name">{row.subject}</span>
          {!row.online && <Tag color="red">{t('sandboxObservability.contracts.offline')}</Tag>}
        </Space>
      ),
    },
    { title: t('sandboxObservability.contracts.colExpected'), dataIndex: 'expected', width: 120 },
    {
      title: t('sandboxObservability.contracts.colActual'),
      key: 'actual',
      width: 160,
      render: (_, row) =>
        row.error === null ? (
          <span className="num">{row.actual}</span>
        ) : (
          <Tooltip title={row.error}>
            <span className="num">{row.actual}</span>
          </Tooltip>
        ),
    },
    {
      title: t('sandboxObservability.contracts.colVerdict'),
      key: 'verdict',
      width: 100,
      render: (_, row) => <Tag color={verdictColor(row.verdict)}>{contractSkewVerdictLabel(row.verdict, locale)}</Tag>,
    },
  ]

  return (
    <div className="obs-panel">
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {t('sandboxObservability.contracts.note')}
      </Typography.Text>
      {!view.available && (
        <Alert
          type="warning"
          showIcon
          message={t('sandboxObservability.contracts.unavailable')}
          description={view.error === null ? undefined : <Typography.Text code>{view.error}</Typography.Text>}
        />
      )}
      <Space size={16} wrap>
        <Typography.Text>
          <strong>{t('sandboxObservability.contracts.expected')}</strong>:{' '}
          {view.expected === null ? t('sandboxObservability.unknown') : contractVersionsText(view.expected, locale)}
        </Typography.Text>
        <Typography.Text>
          <strong>{t('sandboxObservability.contracts.implemented')}</strong>:{' '}
          {contractVersionsText(view.implemented, locale)}
        </Typography.Text>
      </Space>
      <Table<ContractRow>
        rowKey="key"
        size="small"
        columns={columns}
        dataSource={rows}
        pagination={false}
        locale={{ emptyText: t('sandboxObservability.none') }}
        scroll={{ x: 620 }}
      />
    </div>
  )
}

function CapacityPanel({ view }: { view: SandboxCapacityView }) {
  const { t } = useT()
  const columns: TableColumnsType<SandboxCapacityHostItem> = [
    { title: t('sandboxObservability.capacity.colHost'), dataIndex: 'hostId' },
    {
      title: t('sandboxObservability.capacity.colState'),
      key: 'state',
      width: 220,
      render: (_, host) => (
        <Space size={4} wrap>
          <Tag color={host.online ? 'green' : 'red'}>
            {host.online ? t('sandboxObservability.capacity.online') : t('sandboxObservability.capacity.offline')}
          </Tag>
          {!host.ready && <Tag color="orange">{t('sandboxObservability.capacity.notReady')}</Tag>}
          {host.drained && <Tag>{t('sandboxObservability.capacity.drained')}</Tag>}
        </Space>
      ),
    },
    {
      title: t('sandboxObservability.capacity.colSlots'),
      key: 'slots',
      width: 130,
      align: 'right',
      render: (_, host) => <span className="ratio">{capacityRatioText(host.slotsUsed, host.slotsTotal)}</span>,
    },
    {
      title: t('sandboxObservability.capacity.colQueue'),
      key: 'queue',
      width: 90,
      align: 'right',
      render: (_, host) => <span className="num">{host.queueDepth}</span>,
    },
    {
      title: t('sandboxObservability.capacity.colContainers'),
      key: 'containers',
      width: 100,
      align: 'right',
      render: (_, host) =>
        host.containers === null ? (
          <Tooltip title={host.error ?? ''}>
            <span className="ratio">{t('sandboxObservability.unknown')}</span>
          </Tooltip>
        ) : (
          <span className="num">{host.containers}</span>
        ),
    },
    {
      title: t('sandboxObservability.capacity.colDisk'),
      key: 'disk',
      width: 180,
      render: (_, host) =>
        host.diskFreeBytes === null && host.diskUsedBytes === null ? (
          <span className="ratio">{t('sandboxObservability.unknown')}</span>
        ) : (
          <span className="ratio">
            {bytesText(host.diskFreeBytes)} / {bytesText(host.diskUsedBytes)}
          </span>
        ),
    },
    {
      title: t('sandboxObservability.capacity.colDetail'),
      key: 'detail',
      width: 180,
      render: (_, host) => <Typography.Text type="secondary">{host.detail ?? t('sandboxObservability.none')}</Typography.Text>,
    },
  ]

  return (
    <div className="obs-panel">
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {t('sandboxObservability.capacity.note')}
      </Typography.Text>
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {t('sandboxObservability.capacity.summary', {
          online: view.summary.online,
          offline: view.summary.offline,
          notReady: view.summary.notReady,
          drained: view.summary.drained,
        })}
      </Typography.Text>
      {view.error !== null && (
        <Alert type="warning" showIcon message={t('sandboxHost.readFailed')} description={<Typography.Text code>{view.error}</Typography.Text>} />
      )}
      <Table<SandboxCapacityHostItem>
        rowKey="hostId"
        size="small"
        columns={columns}
        dataSource={view.hosts}
        pagination={false}
        locale={{ emptyText: t('sandboxObservability.none') }}
        scroll={{ x: 900 }}
      />
    </div>
  )
}

function EgressPanel({ view }: { view: SandboxEgressView }) {
  const { t, locale } = useT()
  const columns: TableColumnsType<SandboxEgressHostItem> = [
    { title: t('sandboxObservability.egress.colHost'), dataIndex: 'hostId' },
    {
      title: t('sandboxObservability.egress.colExpected'),
      key: 'expected',
      width: 160,
      render: (_, host) =>
        host.expectedRevision === null
          ? t('sandboxObservability.egress.noExpected')
          : t('sandboxObservability.egress.expectedValue', { revision: host.expectedRevision }),
    },
    {
      title: t('sandboxObservability.egress.colApplied'),
      key: 'applied',
      width: 120,
      render: (_, host) =>
        host.appliedRevision === null
          ? t('sandboxObservability.unknown')
          : t('sandboxObservability.egress.expectedValue', { revision: host.appliedRevision }),
    },
    {
      title: t('sandboxObservability.egress.colLag'),
      key: 'lag',
      width: 140,
      render: (_, host) => {
        const lag = egressLagView(host.expectedRevision, host.appliedRevision)
        return (
          <Space size={4}>
            <Tag color={verdictColor(lag.verdict)}>{egressLagVerdictLabel(lag.verdict, locale)}</Tag>
            {lag.verdict === 'lagging' && lag.lag !== null && (
              <span className="num">{t('sandboxObservability.egress.lagValue', { lag: lag.lag })}</span>
            )}
          </Space>
        )
      },
    },
    {
      title: t('sandboxObservability.egress.colSidecar'),
      key: 'sidecar',
      width: 140,
      render: (_, host) => (
        <Tooltip title={host.sidecarDetail ?? host.error ?? ''}>
          <Tag color={host.sidecarStatus === 'running' ? 'green' : host.sidecarStatus === 'unknown' ? 'default' : 'orange'}>
            {hostSidecarStatusLabel(host.sidecarStatus, locale)}
          </Tag>
        </Tooltip>
      ),
    },
  ]

  return (
    <div className="obs-panel">
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {t('sandboxObservability.egress.note')}
      </Typography.Text>
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {t('sandboxObservability.egress.summary', {
          ok: view.okCount,
          lagging: view.laggingCount,
          unknown: view.unknownCount,
        })}
      </Typography.Text>
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {view.expectedRevision === null
          ? t('sandboxObservability.egress.noExpected')
          : t('sandboxObservability.egress.expectedValue', { revision: view.expectedRevision })}
        {view.pushedAt === null ? '' : ` · ${new Date(view.pushedAt).toLocaleString(localeTag(locale))}`}
      </Typography.Text>
      <Table<SandboxEgressHostItem>
        rowKey="hostId"
        size="small"
        columns={columns}
        dataSource={view.hosts}
        pagination={false}
        locale={{ emptyText: t('sandboxObservability.none') }}
        scroll={{ x: 820 }}
      />
    </div>
  )
}

function BuildAuditPanel({ view, now }: { view: SandboxBuildAuditView; now: number }) {
  const { t, locale } = useT()
  const summary = buildAuditSummary(view.jobs, now)
  const columns: TableColumnsType<SandboxBuildAuditJob> = [
    {
      title: t('sandboxObservability.builds.colId'),
      key: 'id',
      width: 110,
      render: (_, job) => <Typography.Text code>{job.id.slice(0, 8)}</Typography.Text>,
    },
    {
      title: t('sandboxObservability.builds.colVariant'),
      key: 'variant',
      width: 180,
      render: (_, job) => (
        <div className="kb-cell__stack">
          <span className="kb-cell__name">{job.variant}</span>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {job.label}
          </Typography.Text>
        </div>
      ),
    },
    {
      title: t('sandboxObservability.builds.colStatus'),
      key: 'status',
      width: 120,
      render: (_, job) => (
        <Tag color={job.status === 'succeeded' ? 'green' : job.status === 'failed' ? 'red' : job.status === 'running' ? 'blue' : 'default'}>
          {buildAuditStatusLabel(job.status, locale)}
        </Tag>
      ),
    },
    {
      title: t('sandboxObservability.builds.colPhase'),
      key: 'phase',
      width: 140,
      render: (_, job) => buildPhaseLabel(job.phase, locale),
    },
    {
      title: t('sandboxObservability.builds.colProgress'),
      key: 'progress',
      width: 80,
      align: 'right',
      render: (_, job) => <span className="num">{Math.round(job.progress * 100)}%</span>,
    },
    { title: t('sandboxObservability.builds.colBuilder'), dataIndex: 'builderId', width: 150 },
    {
      title: t('sandboxObservability.builds.colPlatforms'),
      key: 'platforms',
      width: 180,
      render: (_, job) => (
        <span className="ratio">
          {job.platforms.length === 0 ? t('sandboxObservability.none') : job.platforms.join(t('common.listSeparator'))}
          {job.partial ? ` · ${t('sandboxObservability.builds.partial')}` : ''}
        </span>
      ),
    },
    {
      title: t('sandboxObservability.builds.colDigest'),
      key: 'digest',
      width: 130,
      render: (_, job) =>
        job.imageDigest === null ? (
          <span className="ratio">{t('sandboxObservability.builds.noDigest')}</span>
        ) : (
          <Tooltip title={job.imageDigest}>
            <Typography.Text code>{shortDigest(job.imageDigest)}</Typography.Text>
          </Tooltip>
        ),
    },
    {
      title: t('sandboxObservability.builds.colError'),
      key: 'error',
      width: 220,
      render: (_, job) =>
        job.error === null ? (
          <span className="ratio">{t('sandboxObservability.none')}</span>
        ) : (
          <Tooltip title={job.error}>
            <Typography.Text type="danger" ellipsis style={{ maxWidth: 200 }}>
              {job.error}
            </Typography.Text>
          </Tooltip>
        ),
    },
    {
      title: t('sandboxObservability.builds.colStarted'),
      key: 'started',
      width: 100,
      render: (_, job) => (job.startedAt === null ? t('sandboxObservability.none') : new Date(job.startedAt).toLocaleTimeString(localeTag(locale))),
    },
    {
      title: t('sandboxObservability.builds.colFinished'),
      key: 'finished',
      width: 100,
      render: (_, job) => (job.finishedAt === null ? t('sandboxObservability.none') : new Date(job.finishedAt).toLocaleTimeString(localeTag(locale))),
    },
  ]

  return (
    <div className="obs-panel">
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {t('sandboxObservability.builds.note')}
      </Typography.Text>
      {view.error !== null && (
        <Alert type="warning" showIcon message={t('sandboxObservability.builds.loadFailed')} description={<Typography.Text code>{view.error}</Typography.Text>} />
      )}
      <Space size={12} wrap>
        <Tag color="green">{`${t('sandboxObservability.buildStatus.succeeded')} ${String(summary.succeeded)}`}</Tag>
        <Tag color="red">{`${t('sandboxObservability.buildStatus.failed')} ${String(summary.failed)}`}</Tag>
        <Tag color="blue">{`${t('sandboxObservability.buildStatus.running')} ${String(summary.running)}`}</Tag>
        <Tag>{`${t('sandboxObservability.buildStatus.queued')} ${String(summary.queued)}`}</Tag>
        <Tag>{`${t('sandboxObservability.buildStatus.canceled')} ${String(summary.canceled)}`}</Tag>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {t('sandboxObservability.builds.window', { hours: summary.windowHours, limit: summary.limit })}
        </Typography.Text>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {summary.averageSuccessMs === null
            ? t('sandboxObservability.builds.noDuration')
            : t('sandboxObservability.builds.average', {
                duration: buildDurationText(summary.averageSuccessMs),
                samples: summary.durationSamples,
              })}
        </Typography.Text>
      </Space>
      <Table<SandboxBuildAuditJob>
        rowKey="id"
        size="small"
        tableLayout="fixed"
        columns={columns}
        dataSource={view.jobs}
        pagination={false}
        locale={{ emptyText: t('sandboxObservability.none') }}
        scroll={{ x: 1500 }}
      />
    </div>
  )
}

function DrainButton({ item }: { item: SandboxHostItem }) {
  const { t, locale } = useT()
  const mutation = useSetSandboxHostDrained()
  const view = drainActionView(item, locale)
  const confirm = (): void => {
    Modal.confirm({
      title: view.confirmTitle,
      content: view.confirmBody,
      okText: view.drained ? t('sandboxHost.action.resumeLabel') : t('sandboxHost.action.drainLabel'),
      okButtonProps: view.drained ? {} : { danger: true },
      cancelText: t('common.cancel'),
      onOk: () => mutation.mutateAsync({ hostId: item.hostId, drained: !view.drained }),
    })
  }
  return (
    <>
      <Button
        size="small"
        type={view.drained ? 'primary' : 'default'}
        danger={!view.drained}
        loading={mutation.isPending}
        onClick={confirm}
        data-testid={`host-drain-${item.hostId}`}
      >
        {view.actionLabel}
      </Button>
      {mutation.isError && (
        <Tooltip title={mutation.error instanceof Error ? mutation.error.message : String(mutation.error)}>
          <Typography.Text type="danger" style={{ fontSize: 12 }}>
            {t('sandboxHost.failed')}
          </Typography.Text>
        </Tooltip>
      )}
    </>
  )
}

/**
 * 展开行：实时明细 + 补拉制品。
 *
 * ⚠️ 明细是**运行时**读（health / sidecars / artifacts），不是注册值快照；所以这里单独 15s 轮询，
 *    与列表的 10s 解耦（列表刷一次要打 Redis，明细刷一次要打 host，成本不同）。
 */
function HostDetail({ host, catalog }: { host: SandboxHostItem; catalog: SandboxHostCatalogView | undefined }) {
  const { t, locale } = useT()
  const queryClient = useQueryClient()
  const detail = useSandboxHostDetail(host.hostId, { enabled: true })
  const bootstrap = useBootstrapSandboxHost()
  const [result, setResult] = useState<SandboxHostBootstrapResult | undefined>(undefined)

  const runBootstrap = (): void => {
    Modal.confirm({
      title: t('sandboxHost.action.bootstrapTitle', { id: host.hostId }),
      content: t('sandboxHost.action.bootstrapDesc'),
      okText: t('sandboxHost.action.bootstrapLabel'),
      cancelText: t('common.cancel'),
      onOk: () =>
        bootstrap.mutateAsync(host.hostId).then((value) => {
          setResult(value)
          void queryClient.invalidateQueries({ queryKey: SANDBOX_HOSTS_QUERY_KEY })
        }),
    })
  }

  const artifactsView = catalog === undefined ? undefined : hostArtifactView(host, catalog)
  const summary = result === undefined ? undefined : bootstrapSummary(result.steps)

  return (
    <div data-testid={`host-detail-${host.hostId}`} style={{ padding: 'var(--sp-2) var(--sp-3)' }}>
      <Space size={8} style={{ marginBottom: 8 }} wrap>
        <Button size="small" type="primary" loading={bootstrap.isPending} onClick={runBootstrap} data-testid={`host-bootstrap-${host.hostId}`}>
          {bootstrap.isPending ? t('sandboxHost.bootstrap.running') : t('sandboxHost.action.bootstrapLabel')}
        </Button>
        {artifactsView !== undefined && (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {artifactCellText(artifactsView, t, locale)}
          </Typography.Text>
        )}
      </Space>

      {bootstrap.isError && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 8 }}
          message={t('sandboxHost.bootstrap.actionFailed')}
          description={bootstrap.error instanceof Error ? bootstrap.error.message : String(bootstrap.error)}
        />
      )}

      {result !== undefined && summary !== undefined && (
        <Alert
          type={summary.failed === 0 ? 'success' : 'warning'}
          showIcon
          style={{ marginBottom: 8 }}
          message={`${t('sandboxHost.bootstrap.title')} · ${
            summary.failed === 0
              ? t('sandboxHost.bootstrap.allReady', { ready: summary.ready })
              : t('sandboxHost.bootstrap.partial', { failed: summary.failed, skipped: summary.skipped })
          }`}
          description={
            <>
              {summary.skipped > 0 && <div>{t('sandboxHost.bootstrap.skippedNote')}</div>}
              {summary.failed > 0 && <div>{t('sandboxHost.bootstrap.failedNote', { items: failedStepText(result.steps, locale) })}</div>}
              <BootstrapStepList steps={result.steps} />
            </>
          }
        />
      )}

      {detail.isPending ? (
        <TableSkeleton rows={2} />
      ) : detail.isError ? (
        <ErrorState
          title={t('sandboxHost.detail.failed')}
          error={detail.error}
          retrying={detail.isFetching}
          onRetry={() => void detail.refetch()}
        />
      ) : (
        <HostDetailBody detail={detail.data} />
      )}
    </div>
  )
}

function HostDetailBody({ detail }: { detail: SandboxHostDetail }) {
  const { t, locale } = useT()
  return (
    <div style={{ display: 'grid', gap: 'var(--sp-3)' }}>
      <section>
        <Typography.Text strong>{t('sandboxHost.detail.health')}</Typography.Text>
        {detail.errors.health !== null ? (
          <Alert
            type="warning"
            showIcon
            style={{ marginTop: 4 }}
            message={t('sandboxHost.detail.errorBlock', { error: detail.errors.health })}
          />
        ) : detail.health === null ? (
          <Typography.Text type="secondary"> {t('sandboxHost.detail.noData')}</Typography.Text>
        ) : (
          <Space size={6} wrap style={{ marginTop: 4 }}>
            <Tag>{t('sandboxHost.detail.version', { version: detail.health.version })}</Tag>
            <Tag color={detail.health.ready ? 'green' : 'orange'}>
              {detail.health.ready ? t('sandboxHost.readyTag') : t('sandboxHost.notReadyTag')}
            </Tag>
            <Tag>{t('sandboxHost.detail.containers', { count: detail.health.containerCount })}</Tag>
            <Tag>
              {t('sandboxHost.detail.disk', {
                free: bytesText(detail.health.diskFreeBytes),
                used: bytesText(detail.health.diskUsedBytes),
              })}
            </Tag>
            <Tag>
              {detail.health.egressRevision === undefined || detail.health.egressRevision === null
                ? t('sandboxHost.detail.egressUnknown')
                : t('sandboxHost.detail.egressRevision', { revision: detail.health.egressRevision })}
            </Tag>
          </Space>
        )}
      </section>

      <section>
        <Typography.Text strong>{t('sandboxHost.detail.sidecars')}</Typography.Text>
        {detail.errors.sidecars !== null ? (
          <Alert
            type="warning"
            showIcon
            style={{ marginTop: 4 }}
            message={t('sandboxHost.detail.errorBlock', { error: detail.errors.sidecars })}
          />
        ) : detail.sidecars === null ? (
          <Typography.Text type="secondary"> {t('sandboxHost.detail.noData')}</Typography.Text>
        ) : (
          <ul style={{ margin: '4px 0 0', paddingInlineStart: 18 }}>
            {detail.sidecars.sidecars.map((sidecar) => (
              <li key={sidecar.artifact}>
                <Typography.Text>{t(ARTIFACT_KIND_KEY[sidecar.artifact])}</Typography.Text>
                <Typography.Text type="secondary">
                  {' '}
                  — {hostSidecarStatusLabel(sidecar.status, locale)} ·{' '}
                  {sidecar.managed ? t('sandboxHost.detail.sidecarManaged') : t('sandboxHost.detail.sidecarProbed')}
                  {sidecar.detail === undefined ? '' : ` · ${sidecar.detail}`}
                </Typography.Text>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <Typography.Text strong>{t('sandboxHost.detail.artifacts')}</Typography.Text>
        {detail.errors.artifacts !== null ? (
          <Alert
            type="warning"
            showIcon
            style={{ marginTop: 4 }}
            message={t('sandboxHost.detail.errorBlock', { error: detail.errors.artifacts })}
          />
        ) : detail.artifacts === null ? (
          <Typography.Text type="secondary"> {t('sandboxHost.detail.noData')}</Typography.Text>
        ) : (
          <>
            <Typography.Text type="secondary" style={{ display: 'block', marginTop: 4, fontSize: 12 }}>
              {t('sandboxHost.detail.artifactsHint')}
            </Typography.Text>
            <ul style={{ margin: '4px 0 0', paddingInlineStart: 18 }}>
              <li>
                {t('sandboxHost.artifact.toolbox')} · {detail.artifacts.toolbox.map((item) => shortDigest(item.digest)).join(t('common.listSeparator'))}
              </li>
              <li>
                {t('sandboxHost.artifact.agent')} ·{' '}
                {detail.artifacts.agent.map((item) => `v${String(item.version)} ${shortDigest(item.digest)}`).join(t('common.listSeparator'))}
              </li>
              <li>
                {detail.artifacts.runtimes.length === 0
                  ? t('sandboxHost.detail.noRuntimes')
                  : t('sandboxHost.detail.runtimes', {
                      list: detail.artifacts.runtimes.map((item) => `${item.variant}@${shortDigest(item.digest)}`).join(t('common.listSeparator')),
                    })}
              </li>
            </ul>
          </>
        )}
      </section>
    </div>
  )
}

function BootstrapStepList({ steps }: { steps: readonly SandboxHostBootstrapStep[] }) {
  const { t } = useT()
  return (
    <ul style={{ margin: '4px 0 0', paddingInlineStart: 18 }}>
      {steps.map((step) => (
        <li key={`${step.kind}-${step.variant ?? step.digest}`}>
          <Typography.Text>{stepIcon(step.state)} </Typography.Text>
          <Typography.Text>{step.variant === null ? t(ARTIFACT_KIND_KEY[step.kind]) : `${t(ARTIFACT_KIND_KEY[step.kind])}:${step.variant}`}</Typography.Text>
          <Typography.Text type="secondary">
            {' '}
            — {shortDigest(step.digest)}
            {step.error === null ? '' : ` · ${step.error}`}
          </Typography.Text>
        </li>
      ))}
    </ul>
  )
}

function stepIcon(state: HostBootstrapStepState): string {
  if (state === 'ready') return '✅'
  if (state === 'failed') return '❌'
  return '⏭️'
}

/** 字节数 → 人类可读（`—` = 未知；单位刻意不译：与 `release.json` 的读数同族） */
function bytesText(bytes: number | null): string {
  if (bytes === null) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit] ?? 'B'}`
}

/** digest 只显示 hex 前 12 位（页面读数；完整值在 tooltip / 明细里不展开） */
function shortDigest(digest: string): string {
  const hex = digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest
  return hex.slice(0, 12)
}