/**
 * 「续用某个项目的环境」选择器（P1-26e）
 *
 * 依据：`docs/06` P1-26e、设计 `docs/子方案/连续工作空间延长.md` §4.6。
 *
 * 用途：**新建会话时**选一个项目（或"不使用项目"）——选中后首条消息建会话会带 `projectId`
 * （`createConversation(agentId, projectId)`），会话挂到该项目同一工作区，之前装好的依赖 /
 * 用户态工具直接续用。只影响"还没建出来的这一条新会话"，已存在会话不显示本控件。
 */

import { FolderOutlined } from '@ant-design/icons'
import { Popover, Tag } from 'antd'
import { useMemo, useState } from 'react'
import { SANDBOX_VARIANT_EMPTY, type ProjectItem } from '@doubulea/shared'

import { PROJECTS_PAGE_LIMIT_MAX, useProjects } from '../../api/projects.js'
import { useT } from '../../app/i18n.js'

export interface ProjectSelectProps {
  /** 当前会话要使用的智能体 id（用于过滤：绑定了其他智能体的工作空间不可选） */
  agentId: string
  /** 当前要绑定的工作空间 id；`undefined` = 不使用工作空间（会话私有环境） */
  value: string | undefined
  onChange: (projectId: string | undefined) => void
}

export function ProjectSelect({ agentId, value, onChange }: ProjectSelectProps) {
  const { t } = useT()
  const [open, setOpen] = useState(false)
  const query = useProjects({ offset: 0, limit: PROJECTS_PAGE_LIMIT_MAX })
  // 工作空间绑定了某个智能体 ⇒ 只有该智能体可选；未绑定（agentId=null）= 任意 TaskAgent 可共享
  const projects = useMemo(
    () => (query.data?.items ?? []).filter((project) => project.agentId === null || project.agentId === agentId),
    [query.data, agentId],
  )
  const selected = useMemo(() => projects.find((project) => project.id === value), [projects, value])

  const pick = (project: ProjectItem | undefined): void => {
    setOpen(false)
    onChange(project?.id)
  }

  const content = (
    <div className="agent-pick" data-testid="project-select">
      <p className="agent-pick__hint" style={{ marginBottom: 6 }}>
        {t('projectSelect.lead')}
      </p>
      <div className="agent-pick__scroll">
        <button
          type="button"
          className={`agent-pick__item${value === undefined ? ' is-active' : ''}`}
          onClick={() => pick(undefined)}
        >
          <span className="agent-pick__name">{t('projectSelect.none')}</span>
        </button>
        {query.isPending ? (
          <p className="agent-pick__hint">{t('projectSelect.loading')}</p>
        ) : projects.length === 0 ? (
          <p className="agent-pick__hint">{t('projectSelect.empty')}</p>
        ) : (
          projects.map((project) => (
            <button
              key={project.id}
              type="button"
              className={`agent-pick__item${project.id === value ? ' is-active' : ''}`}
              onClick={() => pick(project)}
            >
              <span className="agent-pick__name">{project.name}</span>
              <Tag>
                {project.runtime === null || project.runtime === ''
                  ? t('projects.runtimeUnfixed')
                  : project.runtime === SANDBOX_VARIANT_EMPTY
                    ? t('projects.runtimeEmpty')
                    : project.runtime}
              </Tag>
            </button>
          ))
        )}
      </div>
    </div>
  )

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger="click"
      placement="bottomLeft"
      content={content}
      overlayClassName="agent-pick__overlay"
    >
      <button
        type="button"
        className={`chat__agent-chip chat__project-chip${value !== undefined ? ' is-active' : ''}`}
        title={t('projectSelect.title')}
        aria-haspopup="dialog"
      >
        <FolderOutlined />
        <span>{selected !== undefined ? t('projectSelect.chipActive', { name: selected.name }) : t('projectSelect.chipNone')}</span>
      </button>
    </Popover>
  )
}
