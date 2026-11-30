import { Checkbox, Input, Pagination } from 'antd'
import { useEffect, useMemo, useState, type ReactNode } from 'react'

import { useT } from '../app/i18n.js'

export interface ComponentPickOption {
  title: ReactNode
  meta?: ReactNode
}

export interface ComponentPickListProps<T> {
  items: readonly T[]
  selectedIds: readonly string[]
  getId: (item: T) => string
  getKeywords: (item: T) => string
  getOption: (item: T) => ComponentPickOption
  isDisabled?: (item: T) => boolean
  onToggle: (item: T, checked: boolean) => void
  name: string
  pageSize?: number
}

export function ComponentPickList<T>({
  items,
  selectedIds,
  getId,
  getKeywords,
  getOption,
  isDisabled,
  onToggle,
  name,
  pageSize = 10,
}: ComponentPickListProps<T>) {
  const { t } = useT()
  const [keyword, setKeyword] = useState('')
  const [onlySelected, setOnlySelected] = useState(false)
  const [page, setPage] = useState(1)

  const filtered = useMemo(() => {
    const q = keyword.trim().toLowerCase()
    const selected = new Set(selectedIds)
    return items.filter((item) => {
      if (onlySelected && !selected.has(getId(item))) return false
      if (q === '') return true
      return getKeywords(item).toLowerCase().includes(q)
    })
  }, [items, selectedIds, keyword, onlySelected, getId, getKeywords])

  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize))
  const current = Math.min(page, pageCount)
  const start = (current - 1) * pageSize
  const visible = filtered.slice(start, start + pageSize)

  useEffect(() => {
    setPage(1)
  }, [keyword, onlySelected, items.length])

  return (
    <div className="stack stack--tight">
      <div className="row row--wrap" style={{ gap: 'var(--sp-3)', alignItems: 'center' }}>
        <Input.Search
          allowClear
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
          onPressEnter={(event) => event.preventDefault()}
          placeholder={t('agentForm.pickSearchPlaceholder', { name })}
          style={{ width: 240 }}
          aria-label={t('agentForm.pickSearchAria', { name })}
        />
        <Checkbox checked={onlySelected} onChange={(event) => setOnlySelected(event.target.checked)}>
          {t('agentForm.pickOnlySelected', { count: selectedIds.length })}
        </Checkbox>
        <span className="ratio">{t('agentForm.pickSummary', { total: items.length, selected: selectedIds.length })}</span>
      </div>

      {filtered.length === 0 ? (
        <span className="ratio">{t('agentForm.pickEmptyMatch', { name })}</span>
      ) : (
        <>
          {visible.map((item) => {
            const id = getId(item)
            const option = getOption(item)
            return (
              <Checkbox
                className="pick"
                key={id}
                checked={selectedIds.includes(id)}
                disabled={isDisabled?.(item) ?? false}
                onChange={(event) => onToggle(item, event.target.checked)}
              >
                <span className="pick__title">{option.title}</span>
                {option.meta === undefined ? null : <span className="pick__meta">{option.meta}</span>}
              </Checkbox>
            )
          })}
          {filtered.length > pageSize && (
            <Pagination
              size="small"
              current={current}
              pageSize={pageSize}
              total={filtered.length}
              showSizeChanger={false}
              onChange={setPage}
            />
          )}
        </>
      )}
    </div>
  )
}