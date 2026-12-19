import { useEffect, useState } from 'react'
import { Button, Spin, Tag } from 'antd'
import { CircleAlert, Plus, RotateCw } from 'lucide-react'
import { api, dateTime, type Props } from './api'
import './incident-links.css'

type Summary = {
  id: number
  no: string
  title: string
  category: string
  severity: '一般' | '严重' | '紧急'
  status: '待处理' | '处理中' | '待复核' | '已关闭' | '已作废'
  occurred_at: string
}
type Preview = { total: number; items: Summary[] }
type LinkProps = Pick<Props, 'user' | 'go'> &
  ({ inspectionId: number; code?: never } | { code: string; inspectionId?: never })

const severityColors = { 一般: 'default', 严重: 'orange', 紧急: 'red' }
const statusColors = { 待处理: 'gold', 处理中: 'blue', 待复核: 'purple', 已关闭: 'green', 已作废: 'default' }

export default function IncidentLinks({ user, go, inspectionId, code }: LinkProps) {
  const [result, setResult] = useState<Preview>()
  const [error, setError] = useState('')
  const [revision, retry] = useState(0)
  const isSheet = inspectionId !== undefined
  const key = isSheet ? String(inspectionId) : code
  const canCreate = ['admin', 'supervisor', 'inspector', 'assembler'].includes(user.role)
  useEffect(() => {
    const controller = new AbortController()
    const params = new URLSearchParams({ [isSheet ? 'inspection_id' : 'code']: key, size: '3' })
    setResult(undefined)
    setError('')
    api<Preview>('/incidents?' + params, { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) setResult(data)
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(err.message)
      })
    return () => controller.abort()
  }, [key, isSheet, user.id, user.scope, revision])

  return (
    <section className="incident-links qa-no-print" aria-label="关联异常">
      <div className="incident-link-head">
        <div className="incident-link-label">
          <h3>
            <CircleAlert size={17} />
            关联异常
          </h3>
          <span aria-live="polite">
            {error ? (
              '读取失败'
            ) : !result ? (
              <Spin size="small" />
            ) : result.total ? (
              '共 ' + result.total + ' 条'
            ) : (
              '暂无关联异常'
            )}
          </span>
        </div>
        <div className="incident-link-actions">
          {result && result.total > 0 && (
            <Button
              size="small"
              type="link"
              onClick={() => go('incidents', (isSheet ? 'sheet-' : 'code-') + key)}
            >
              查看全部
            </Button>
          )}
          {canCreate && (
            <Button
              size="small"
              icon={<Plus size={15} />}
              onClick={() => go('incidents', (isSheet ? 'inspection-' : 'object-') + key)}
            >
              提交异常
            </Button>
          )}
        </div>
      </div>
      {error && (
        <div className="incident-link-error" role="alert">
          <span>{error}</span>
          <Button size="small" icon={<RotateCw size={14} />} onClick={() => retry((n) => n + 1)}>
            重试
          </Button>
        </div>
      )}
      {result?.items.map((item) => {
        const open = () => go('incidents', String(item.id))
        return (
          <div key={item.id} className="incident-link-row" data-incident-id={item.id}>
            <div className="incident-link-info">
              <button type="button" className="incident-link-title" onClick={open}>
                <span>{item.no}</span> {item.title}
              </button>
              <div className="incident-link-meta">
                {item.category && <span>{item.category}</span>}
                <time dateTime={item.occurred_at}>{dateTime(item.occurred_at)}</time>
              </div>
            </div>
            <div className="incident-link-tags">
              <Tag color={severityColors[item.severity]}>{item.severity}</Tag>
              <Tag color={statusColors[item.status]}>{item.status}</Tag>
            </div>
            <Button size="small" type="link" onClick={open}>
              查看详情
            </Button>
          </div>
        )
      })}
    </section>
  )
}
