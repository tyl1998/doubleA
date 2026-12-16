/**
 * 项目新建 / 编辑弹窗（P1-26e）
 *
 * 依据：`docs/06` P1-26e、设计 `docs/子方案/连续工作空间延长.md` §三 3.1 / §4.6。
 *
 * 三个字段：
 *   · **项目名**（必填，≤120）；
 *   · **默认执行智能体**（可选：允许先建项目后选 Agent；「接着用这个环境新建会话」用它一键起会话）；
 *   · **固定运行时**（可选：空 = 不固定；非空时绑定同一工作区的会话必须同镜像，否则续接坏掉）。
 *
 * ⚠️ 运行时是自由字符串（变体 id），候选来自 `GET /api/sandbox/runtimes` 的目录；允许留空。
 */

import { AutoComplete, Form, Input, Modal, Select } from 'antd'
import { useEffect, useMemo } from 'react'
import { SANDBOX_VARIANT_EMPTY, type ProjectItem } from '@doubulea/shared'

import { AGENTS_PAGE_LIMIT_MAX, useAgents } from '../../api/agents.js'
import { useSandboxRuntimes } from '../../api/sandbox.js'
import { useCreateProject, useUpdateProject } from '../../api/projects.js'
import { useFeedback } from '../../app/feedback.js'
import { useT } from '../../app/i18n.js'

export interface ProjectFormValues {
  name: string
  agentId?: string
  runtime?: string
}

export interface ProjectFormModalProps {
  open: boolean
  /** 编辑时给当前项目；新建时为 `null` */
  project: ProjectItem | null
  onClose: () => void
  /** 保存成功（新建返回新项目、编辑返回更新后的项目） */
  onSaved?: (project: ProjectItem) => void
}

export function ProjectFormModal({ open, project, onClose, onSaved }: ProjectFormModalProps) {
  const { t } = useT()
  const feedback = useFeedback()
  const [form] = Form.useForm<ProjectFormValues>()
  const isEdit = project !== null
  const agentsQuery = useAgents({ offset: 0, limit: AGENTS_PAGE_LIMIT_MAX })
  const runtimesQuery = useSandboxRuntimes()
  const createProject = useCreateProject()
  const updateProject = useUpdateProject()
  const submitting = createProject.isPending || updateProject.isPending

  const agentOptions = useMemo(
    () =>
      (agentsQuery.data?.items ?? [])
        // 工作空间只对**任务型智能体（TaskAgent）**有意义（ChatBot 无沙箱/`/work`）
        .filter((agent) => agent.type === 'TASK_AGENT')
        .map((agent) => ({ value: agent.id, label: agent.name })),
    [agentsQuery.data],
  )

  /** 运行时候选：**空环境（系统默认）** + 目录里的变体 id（`label · id`）；编辑时补进当前值 */
  const runtimeOptions = useMemo(() => {
    const seen = new Set<string>()
    const options: { value: string; label: string }[] = [
      { value: SANDBOX_VARIANT_EMPTY, label: t('projects.form.runtimeEmptyOption') },
    ]
    seen.add(SANDBOX_VARIANT_EMPTY)
    for (const item of runtimesQuery.data?.catalog ?? []) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      options.push({ value: item.id, label: `${item.label} · ${item.id}` })
    }
    const current = project?.runtime
    if (current !== undefined && current !== null && current !== '' && !seen.has(current)) {
      options.push({ value: current, label: current })
    }
    return options
  }, [runtimesQuery.data, project?.runtime, t])

  useEffect(() => {
    if (!open) return
    if (project === null) {
      form.setFieldsValue({ name: '', agentId: undefined, runtime: '' })
    } else {
      form.setFieldsValue({
        name: project.name,
        agentId: project.agentId ?? undefined,
        runtime: project.runtime ?? '',
      })
    }
  }, [open, project, form])

  const submit = (): void => {
    void form.validateFields().then((values) => {
      const name = values.name.trim()
      const runtime = (values.runtime ?? '').trim()
      if (isEdit) {
        updateProject.mutate(
          {
            id: project.id,
            body: {
              name,
              agentId: values.agentId === undefined || values.agentId === '' ? null : values.agentId,
              runtime: runtime === '' ? null : runtime,
            },
          },
          {
            onSuccess: (saved) => {
              feedback.ok(t('projects.updatedOk', { name: saved.name }))
              onSaved?.(saved)
              onClose()
            },
            onError: (error) => feedback.fail(error, t('projects.updateFailed')),
          },
        )
        return
      }
      createProject.mutate(
        {
          name,
          ...(values.agentId === undefined || values.agentId === '' ? {} : { agentId: values.agentId }),
          ...(runtime === '' ? {} : { runtime }),
        },
        {
          onSuccess: (saved) => {
            feedback.ok(t('projects.createdOk', { name: saved.name }))
            onSaved?.(saved)
            onClose()
          },
          onError: (error) => feedback.fail(error, t('projects.createFailed')),
        },
      )
    })
  }

  return (
    <Modal
      open={open}
      title={isEdit ? t('projects.form.editTitle') : t('projects.form.createTitle')}
      okText={isEdit ? t('common.save') : t('projects.form.submitCreate')}
      cancelText={t('common.cancel')}
      confirmLoading={submitting}
      onOk={submit}
      onCancel={onClose}
      maskClosable={!submitting}
      destroyOnClose
    >
      <Form form={form} layout="vertical" requiredMark="optional" onFinish={submit}>
        <Form.Item
          name="name"
          label={t('projects.form.nameLabel')}
          rules={[{ required: true, message: t('projects.form.nameRequired') }]}
        >
          <Input maxLength={120} placeholder={t('projects.form.namePlaceholder')} autoFocus />
        </Form.Item>

        <Form.Item name="agentId" label={t('projects.form.agentLabel')} extra={t('projects.form.agentHint')}>
          <Select
            allowClear
            showSearch
            optionFilterProp="label"
            loading={agentsQuery.isPending}
            options={agentOptions}
            placeholder={t('projects.form.agentPlaceholder')}
          />
        </Form.Item>

        <Form.Item name="runtime" label={t('projects.form.runtimeLabel')} extra={t('projects.form.runtimeHint')}>
          <AutoComplete
            allowClear
            options={runtimeOptions}
            placeholder={t('projects.form.runtimePlaceholder')}
            filterOption={(input, option) =>
              String(option?.value ?? '')
                .toLowerCase()
                .includes(input.toLowerCase())
            }
          />
        </Form.Item>
      </Form>
    </Modal>
  )
}
