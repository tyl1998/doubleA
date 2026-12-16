/**
 * 项目软删确认（P1-26e）
 *
 * 依据：`docs/06` P1-26e、设计 `docs/子方案/连续工作空间延长.md` §五 5.1。
 *
 * ⚠️ 项目删除是**软删**（`projects.deleted_at` 打标记）：项目目录 / 索引 / 冷备**过独立保留期**
 *    （`PROJECT_WORKSPACE_RETENTION_DAYS`）后才由 reaper 收；**删项目不影响已存在的会话行**。
 *    确认框必须如实说明这一点，不能照原型写成"立即删除目录"。
 */

import { Alert, Modal, Tag } from 'antd'
import type { ProjectItem } from '@doubulea/shared'
import { useEffect, useState } from 'react'

import { useRemoveProject } from '../../api/projects.js'
import { describeError } from '../../api/client.js'
import { useFeedback } from '../../app/feedback.js'
import { useT } from '../../app/i18n.js'

export interface DeleteProjectModalProps {
  /** 要删的项目；`null` = 弹窗关闭 */
  project: ProjectItem | null
  onClose: () => void
  onDeleted?: (project: ProjectItem) => void
}

export function DeleteProjectModal({ project, onClose, onDeleted }: DeleteProjectModalProps) {
  const feedback = useFeedback()
  const { t } = useT()
  const removeProject = useRemoveProject()
  const [errorText, setErrorText] = useState<string | null>(null)

  useEffect(() => {
    setErrorText(null)
  }, [project?.id])

  if (project === null) return null

  const removing = removeProject.isPending

  const confirm = (): void => {
    setErrorText(null)
    removeProject.mutate(project.id, {
      onSuccess: () => {
        feedback.ok(t('projects.deletedOk', { name: project.name }))
        onDeleted?.(project)
        onClose()
      },
      onError: (error) => {
        setErrorText(describeError(error).message)
      },
    })
  }

  return (
    <Modal
      open
      title={
        <span className="row" style={{ gap: 'var(--sp-3)' }}>
          {t('projects.delete.title', { name: project.name })}
          <Tag className="tag--danger">{t('projects.delete.tag')}</Tag>
        </span>
      }
      okText={t('projects.delete.okText')}
      okButtonProps={{ danger: true, loading: removing }}
      cancelText={t('common.cancel')}
      onOk={confirm}
      onCancel={onClose}
      maskClosable={!removing}
    >
      <div className="stack stack--tight">
        <p>{t('projects.delete.body')}</p>
        <p className="ratio">{t('projects.delete.softNote')}</p>
        {errorText !== null && <Alert type="error" showIcon message={t('projects.deleteFailed')} description={errorText} />}
      </div>
    </Modal>
  )
}
