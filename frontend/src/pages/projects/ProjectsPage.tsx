/**
 * 项目列表（连续工作空间，P1-26e）
 *
 * 依据：`docs/01` 决策 40、`docs/06` P1-26e、`docs/03` §二、设计 `docs/子方案/连续工作空间延长.md`
 *      §三 / §4.6 / §五 / §十一。
 *
 * 一个「项目」= 一份长期工作区 + 装好的环境。本页提供：
 *   · 项目列表（名字 / 默认 Agent / 固定运行时 / 更新时间）；
 *   · 新建 / 改名（编辑）/ 软删；
 *   · **接着用这个环境新建会话** —— 带 `projectId` 建会话（`createConversation(projectId)`），
 *     会话挂到项目同一工作区，之前装好的依赖直接续接。
 *
 * ⚠️ 项目权限**仅本人**（`projects.owner_id`）：服务端已按 owner 收窄，前端直接用列表。
 * ⚠️ 新建会话按钮的两种形态：
 *   · 项目有默认 Agent ⇒ 直接跳到 `/new/:agentId?projectId=…`；
 *   · 没有 ⇒ 用 `AgentPicker` 先选一个再跳（与普通新建对话同一套 Key 预检）。
 */

import { PlusOutlined } from '@ant-design/icons'
import { Button, Table, Tag, type TableColumnsType } from 'antd'
import { SANDBOX_VARIANT_EMPTY, type ProjectItem } from '@doubulea/shared'
import { useState } from 'react'
import { useNavigate } from 'react-router-dom'

import { PROJECTS_PAGE_LIMIT_MAX, useProjects } from '../../api/projects.js'
import { EmptyState, ErrorState, TableSkeleton } from '../../components/ListStates.js'
import { AgentPicker } from '../../features/chat/AgentPicker.js'
import { useT } from '../../app/i18n.js'
import { newConversationWithProjectPath } from '../../app/paths.js'
import { formatUpdatedAt } from '../agents/agentModel.js'
import { DeleteProjectModal } from './DeleteProjectModal.js'
import { ProjectFormModal } from './ProjectFormModal.js'

export function ProjectsPage() {
  const navigate = useNavigate()
  const { t } = useT()
  const { data, isPending, isError, error, isFetching, refetch } = useProjects({ offset: 0, limit: PROJECTS_PAGE_LIMIT_MAX })
  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState<ProjectItem | null>(null)
  const [pendingDelete, setPendingDelete] = useState<ProjectItem | null>(null)

  const items = data?.items ?? []
  const total = data?.total ?? 0

  const openSession = (project: ProjectItem, agentId: string): void => {
    navigate(newConversationWithProjectPath(agentId, project.id))
  }

  const columns: TableColumnsType<ProjectItem> = [
    {
      title: t('projects.colName'),
      dataIndex: 'name',
      render: (_, project) => <span className="agent-cell__name">{project.name}</span>,
    },
    {
      title: t('projects.colAgent'),
      dataIndex: 'agentName',
      width: 200,
      render: (_, project) =>
        project.agentId === null ? (
          <span className="ratio">{t('projects.noAgent')}</span>
        ) : (
          <span>{project.agentName ?? t('projects.noAgent')}</span>
        ),
    },
    {
      title: t('projects.colRuntime'),
      dataIndex: 'runtime',
      width: 220,
      render: (_, project) =>
        project.runtime === null || project.runtime === '' ? (
          <Tag>{t('projects.runtimeUnfixed')}</Tag>
        ) : project.runtime === SANDBOX_VARIANT_EMPTY ? (
          <Tag>{t('projects.runtimeEmpty')}</Tag>
        ) : (
          <Tag className="tag--accent">{project.runtime}</Tag>
        ),
    },
    {
      title: t('projects.colUpdated'),
      dataIndex: 'updatedAt',
      width: 115,
      render: (_, project) => <span className="num">{formatUpdatedAt(project.updatedAt)}</span>,
    },
    {
      title: t('projects.colActions'),
      key: 'actions',
      width: 300,
      align: 'center',
      fixed: 'right',
      render: (_, project) => (
        <div className="row table-actions">
          {project.agentId !== null ? (
            <Button type="link" size="small" style={{ padding: 0 }} onClick={() => openSession(project, project.agentId as string)}>
              {t('projects.newSession')}
            </Button>
          ) : (
            <AgentPicker
              trigger={t('projects.newSession')}
              triggerClassName="row-act--primary"
              triggerTitle={t('projects.newSessionNoAgentTitle')}
              filter={(agent) => agent.type === 'TASK_AGENT'}
              onPick={(agentId) => openSession(project, agentId)}
            />
          )}
          <Button type="link" size="small" style={{ padding: 0 }} onClick={() => setEditing(project)}>
            {t('common.edit')}
          </Button>
          <Button type="link" danger size="small" style={{ padding: 0 }} onClick={() => setPendingDelete(project)}>
            {t('common.delete')}
          </Button>
        </div>
      ),
    },
  ]

  const head = (
    <div className="page__head">
      <div>
        <h1>{t('projects.title')}</h1>
        <p className="page__lead">{isPending ? t('projects.loading') : t('projects.lead', { total })}</p>
      </div>
      <div className="page__head-actions">
        <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreating(true)}>
          {t('projects.create')}
        </Button>
      </div>
    </div>
  )

  if (isError) {
    return (
      <>
        {head}
        <ErrorState
          title={t('projects.loadFailed')}
          error={error}
          retrying={isFetching}
          onRetry={() => {
            void refetch()
          }}
        />
      </>
    )
  }

  return (
    <>
      <div className="list-shell">
        {head}

        {isPending ? (
        <TableSkeleton />
      ) : items.length === 0 ? (
        <div className="card">
          <EmptyState
            title={t('projects.emptyTitle')}
            lead={t('projects.emptyLead')}
            action={
              <Button type="primary" onClick={() => setCreating(true)}>
                {t('projects.create')}
              </Button>
            }
          />
        </div>
      ) : (
        <div className="card list-shell__table-card">
          <Table<ProjectItem>
            rowKey="id"
            size="middle"
            columns={columns}
            dataSource={items}
            loading={false}
            scroll={{ x: 1000, y: 'calc(100vh - 340px)' }}
            pagination={{
              pageSize: 20,
              showSizeChanger: false,
              showTotal: (count) => t('projects.pageTotal', { count }),
            }}
          />
        </div>
      )}
      </div>

      <ProjectFormModal open={creating} project={null} onClose={() => setCreating(false)} />
      <ProjectFormModal open={editing !== null} project={editing} onClose={() => setEditing(null)} />
      <DeleteProjectModal project={pendingDelete} onClose={() => setPendingDelete(null)} />
    </>
  )
}
