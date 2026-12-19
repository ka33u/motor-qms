import { useEffect, useRef, useState } from 'react'
import { Alert, App, Button, Drawer, Empty, Input, Pagination, Select, Spin, Tag } from 'antd'
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  Download,
  FileSpreadsheet,
  History,
  RefreshCw,
  RotateCcw,
  Search,
} from 'lucide-react'
import { api, dateTime, send } from './api'
import type { Props } from './api'
import './query.css'

type Fields = Record<string, string>
type Results = { items: any[]; total: number }
type Job = { id: number; state: string; total?: number; error?: string }
type ExportRecord = Job & { created_at: string; filters: Record<string, unknown> }
type ExportList = { items: ExportRecord[]; total: number }
const standard = {
  q: '对象、单号或工单',
  drawing: '图号',
  revision: '图纸版次',
  item: '检验项目',
  instrument: '量具编号',
}
const advanced = {
  model: '机型',
  process: '工序',
  supplier: '供应商',
  batch: '内部或供方批号',
  device: '设备 / 试验台',
  inspector: '检验员',
  kind: '对象类别',
  material: '物料码',
  item_code: '项目码',
  sample: '样件号',
  point: '测点',
  condition: '工况',
  source_ref: '原表引用',
  inspection_level: '检查水平',
  min: '实测下限',
  max: '实测上限',
}
const choices = {
  control_class: ['控制级别', 'A', 'B', 'C'],
  result: ['单据结论', '合格', '不合格', '待判定'],
  reading_result: ['读数结论', '合格', '不合格', '待判定', '空值', '未测', '不适用'],
  status: ['单据状态', '草稿', '已退回', '待复核', '已审核', '已作废'],
  release: ['放行状态', '未放行', '已放行', '拒收'],
}
const sortOptions = [
  { value: 'inspected_at', label: '检验时间' },
  { value: 'measured_at', label: '测量时间' },
  { value: 'item', label: '检验项目' },
  { value: 'value', label: '实测数值' },
  { value: 'code', label: '对象编号' },
]
const colors: Fields = {
  合格: 'green',
  不合格: 'red',
  待判定: 'orange',
  已审核: 'green',
  待复核: 'blue',
  已退回: 'red',
}
const params = (fields: Fields) =>
  Object.fromEntries(
    Object.entries(fields)
      .map(([k, v]) => [k, v.trim()])
      .filter(([, v]) => v)
  )
const compare = (a: Fields, b: Fields) =>
  Object.keys({ ...a, ...b }).every((k) => (a[k] || '') === (b[k] || ''))

function period(months: number) {
  const now = new Date()
  const begin = new Date(now)
  begin.setDate(1)
  begin.setMonth(now.getMonth() - months)
  const lastDay = new Date(begin.getFullYear(), begin.getMonth() + 1, 0).getDate()
  begin.setDate(Math.min(lastDay, now.getDate()))
  return { from: dateTime(begin).slice(0, 10), to: dateTime(now).slice(0, 10) }
}

const filterNames: Fields = {
  ...standard,
  from: '检验开始日期',
  to: '检验截止日期',
  ...advanced,
  ...Object.fromEntries(Object.entries(choices).map(([key, [name]]) => [key, name])),
}
const exportColors: Fields = {
  已完成: 'green',
  排队中: 'blue',
  处理中: 'processing',
  失败: 'red',
  已过期: 'default',
}

function savedSearch(record: ExportRecord) {
  const fields: Fields = {}
  const source = record.filters || {}
  for (const key of Object.keys(filterNames)) {
    const value = source[key]
    if (typeof value === 'string' || typeof value === 'number') {
      const text = String(value).trim()
      if (text) fields[key] = text
    }
  }
  const sort = sortOptions.find((option) => option.value === source.sort) || sortOptions[0]
  return { fields, sort, order: source.order === 'asc' ? 'asc' : 'desc' }
}

function ExportHistory({ restore }: { restore: (record: ExportRecord) => void }) {
  const [page, setPage] = useState(1)
  const [revision, refresh] = useState(0)
  const [data, setData] = useState<ExportList>({ items: [], total: 0 })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const top = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const list = await api<ExportList>('/exports?page=' + page, { signal: controller.signal })
        if (controller.signal.aborted) return
        setData(list)
        if (list.items.some((item) => ['排队中', '处理中'].includes(item.state))) {
          timer = setTimeout(load, 2500)
        }
      } catch (e: any) {
        if (!controller.signal.aborted) setError(e.message)
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }
    setError('')
    setLoading(true)
    void load()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [page, revision])
  return (
    <div className="mq-history" ref={top}>
      <div className="mq-history-head">
        <span>当前权限范围内的个人记录 · 共 {data.total} 条</span>
        <Button
          aria-label="刷新导出记录"
          size="small"
          icon={<RefreshCw size={14} />}
          disabled={loading}
          onClick={() => refresh((v) => v + 1)}
        >
          刷新
        </Button>
      </div>
      <p>恢复筛选后将重新查询当前数据。已完成的文件保留导出当时的结果。</p>
      {loading ? (
        <div className="mq-empty">
          <Spin />
        </div>
      ) : error ? (
        <Alert
          showIcon
          type="error"
          title={error}
          action={<Button onClick={() => refresh((v) => v + 1)}>重试</Button>}
        />
      ) : !data.items.length ? (
        <Empty description="暂无导出记录" />
      ) : (
        <ol>
          {data.items.map((record) => {
            const { fields, sort, order } = savedSearch(record)
            const ready = record.state === '已完成'
            const expired = record.state === '已过期'
            return (
              <li key={record.id} data-export-id={record.id}>
                <div className="mq-export-head">
                  <strong>导出任务 #{record.id}</strong>
                  <Tag color={exportColors[record.state]}>{record.state}</Tag>
                  <time dateTime={record.created_at}>{dateTime(record.created_at)}</time>
                </div>
                <div className="mq-export-conditions">
                  {Object.keys(fields).length ? (
                    Object.entries(fields).map(([key, value]) => (
                      <span key={key}>
                        {filterNames[key]} <b>{value}</b>
                      </span>
                    ))
                  ) : (
                    <span>全部读数</span>
                  )}
                  <span>
                    {sort.label}
                    {order === 'asc' ? '升序' : '降序'}
                  </span>
                </div>
                {(expired || record.state === '失败') && (
                  <p className={expired ? '' : 'mq-export-failure'}>
                    {expired ? '原文件已过期' : '未能生成文件'}，可恢复筛选后重新导出。
                  </p>
                )}
                <div className="mq-export-actions">
                  <span>{(ready || expired) && record.total != null ? record.total + ' 条明细' : '—'}</span>
                  <Button size="small" icon={<RotateCcw size={14} />} onClick={() => restore(record)}>
                    恢复筛选
                  </Button>
                  {ready && (
                    <Button
                      type="primary"
                      size="small"
                      icon={<Download size={14} />}
                      download
                      href={'/api/exports/' + record.id + '/download'}
                    >
                      下载文件
                    </Button>
                  )}
                </div>
              </li>
            )
          })}
        </ol>
      )}
      {!error && (
        <Pagination
          current={page}
          pageSize={10}
          total={data.total}
          size="small"
          hideOnSinglePage
          showSizeChanger={false}
          align="end"
          responsive
          onChange={(n) => {
            setPage(n)
            top.current?.scrollIntoView({ block: 'start' })
          }}
        />
      )}
    </div>
  )
}

export default function Query({ user, go }: Props) {
  const { message } = App.useApp()
  const allowed = ['admin', 'supervisor', 'engineer'].includes(user.role)
  const [historyOpen, showHistory] = useState(false)
  const form = useRef<HTMLFormElement>(null)
  const [draft, setDraft] = useState<Fields>({})
  const [filters, setFilters] = useState<Fields>({})
  const [page, setPage] = useState(1)
  const [size, setSize] = useState(20)
  const [sort, setSort] = useState('inspected_at')
  const [order, setOrder] = useState('desc')
  const [expanded, setExpanded] = useState(false)
  const [records, setRecords] = useState<Results>({ items: [], total: 0 })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [job, setJob] = useState<Job | null>(null)
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState('')
  const pending = !!job && ['处理中', '排队中'].includes(job.state)
  const modified = !compare(params(draft), filters)

  function query(values = draft) {
    setPage(1)
    setFilters(params(values))
  }
  function update(key: string, value: string) {
    setDraft((d) => ({ ...d, [key]: value || '' }))
  }
  function restore(record: ExportRecord) {
    const saved = savedSearch(record)
    setDraft(saved.fields)
    setSort(saved.sort.value)
    setOrder(saved.order)
    setExpanded(Object.keys({ ...advanced, ...choices }).some((k) => saved.fields[k]))
    query(saved.fields)
    setExportError('')
    if (!pending) setJob(null)
    showHistory(false)
    message.success('已恢复任务 #' + record.id + ' 的筛选与排序')
    form.current?.scrollIntoView({ block: 'start' })
  }
  useEffect(() => {
    const controller = new AbortController()
    const arg = new URLSearchParams({ ...filters, page: String(page), size: String(size), sort, order })
    setLoading(true)
    setError('')
    api<Results>('/readings?' + arg, { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) setRecords(data)
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message)
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [filters, page, size, sort, order])

  async function createExport() {
    setExporting(true)
    setExportError('')
    setJob(null)
    try {
      const { id } = await send('/exports', { ...filters, sort, order })
      setJob({ id, state: '排队中' })
    } catch (e: any) {
      setExportError(e.message)
    } finally {
      setExporting(false)
    }
  }
  useEffect(() => {
    if (!job || !pending) return
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const state = await api<Job>('/exports/' + job.id, { signal: controller.signal })
        if (!controller.signal.aborted) setJob({ ...state, id: job.id })
      } catch (e: any) {
        if (!controller.signal.aborted) {
          setExportError(e.message)
          setJob(null)
        }
      }
    }, 900)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [job, pending])

  const inputs = (mapping: Fields) =>
    Object.entries(mapping).map(([key, label]) => (
      <label key={key} className="mq-field">
        {label}
        <Input
          allowClear
          value={draft[key] || ''}
          onChange={(e) => update(key, e.target.value)}
          inputMode={['min', 'max'].includes(key) ? 'decimal' : 'text'}
          placeholder={key === 'revision' || key === 'item_code' ? '精确匹配' : '不限'}
        />
      </label>
    ))
  return (
    <div className="mq">
      <form
        ref={form}
        className="mq-card mq-filters"
        onSubmit={(e) => {
          e.preventDefault()
          query()
        }}
      >
        <div className="mq-grid">{inputs(standard)}</div>
        <div className="mq-row">
          <div className="mq-dates">
            <label className="mq-field">
              检验开始日期
              <Input type="date" value={draft.from || ''} onChange={(e) => update('from', e.target.value)} />
            </label>
            <label className="mq-field">
              检验截止日期
              <Input type="date" value={draft.to || ''} onChange={(e) => update('to', e.target.value)} />
            </label>
          </div>
          <Button type="link" onClick={() => setDraft((d) => ({ ...d, ...period(3) }))}>
            近三个月
          </Button>
          <Button
            type="text"
            aria-expanded={expanded}
            icon={expanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? '收起条件' : '更多条件'}
            {!expanded && Object.keys({ ...advanced, ...choices }).filter((k) => draft[k]).length > 0
              ? ' · ' + Object.keys({ ...advanced, ...choices }).filter((k) => draft[k]).length
              : ''}
          </Button>
          <div className="mq-controls">
            <Button
              icon={<RotateCcw size={14} />}
              onClick={() => {
                setDraft({})
                query({})
              }}
            >
              重置
            </Button>
            <Button type="primary" htmlType="submit" icon={<Search size={16} />} loading={loading}>
              查询
            </Button>
          </div>
        </div>
        {expanded && (
          <div className="mq-grid mq-advanced">
            {inputs(advanced)}
            {Object.entries(choices).map(([key, [label, ...list]]) => (
              <label key={key} className="mq-field">
                {label}
                <Select
                  allowClear
                  value={draft[key] || undefined}
                  placeholder="不限"
                  onChange={(v) => update(key, v)}
                  options={list.map((value) => ({ value, label: value }))}
                />
              </label>
            ))}
          </div>
        )}
      </form>
      {exportError && (
        <Alert type="error" title={exportError} showIcon closable onClose={() => setExportError('')} />
      )}
      {job && (
        <Alert
          type={
            pending ? 'info' : job.state === '失败' ? 'error' : job.state === '已过期' ? 'warning' : 'success'
          }
          showIcon
          title={
            '导出任务 #' +
            job.id +
            ' · ' +
            job.state +
            (job.state === '已完成' ? ' · ' + job.total + ' 条明细' : '') +
            (job.error ? ' · ' + job.error : '')
          }
          closable={!pending}
          onClose={() => setJob(null)}
          action={
            job.state === '已完成' ? (
              <Button
                size="small"
                icon={<Download size={14} />}
                href={'/api/exports/' + job.id + '/download'}
              >
                下载文件
              </Button>
            ) : undefined
          }
        />
      )}
      <section className="mq-card">
        <div className="mq-row mq-results">
          <h3>
            读数明细 <small>{!error && records.total + ' 条'}</small>
          </h3>
          <div className="mq-controls">
            <Select
              aria-label="明细排序"
              value={sort}
              options={sortOptions}
              onChange={(v) => {
                setSort(v)
                setPage(1)
              }}
            />
            <Button
              aria-label={order === 'desc' ? '切换为升序' : '切换为降序'}
              icon={order === 'desc' ? <ArrowDown size={15} /> : <ArrowUp size={15} />}
              onClick={() => {
                setOrder((o) => (o === 'asc' ? 'desc' : 'asc'))
                setPage(1)
              }}
            >
              {order === 'desc' ? '降序' : '升序'}
            </Button>
            {allowed && (
              <Button
                icon={<FileSpreadsheet size={16} />}
                disabled={modified || pending || loading || !!error || !records.total}
                loading={exporting}
                onClick={createExport}
              >
                导出全部
              </Button>
            )}
            {allowed && (
              <Button icon={<History size={16} />} onClick={() => showHistory(true)}>
                导出记录
              </Button>
            )}
          </div>
        </div>
        {modified && <div className="mq-tip">筛选条件已修改，请点击查询更新结果。</div>}
        <Spin spinning={loading}>
          {error ? (
            <Alert
              type="error"
              showIcon
              title={error}
              action={<Button onClick={() => query()}>重试</Button>}
            />
          ) : !records.items.length ? (
            <div className="mq-empty">
              <Empty description="未查到匹配读数，请调整查询条件" />
            </div>
          ) : (
            <div className="mq-scroll">
              <table>
                <thead>
                  <tr>
                    {[
                      '检验单号 / 对象',
                      '图号 / 版次',
                      '检验项目',
                      '样件 / 测点',
                      '实测值',
                      '量具 / 设备',
                      '读数结论',
                      '检验员 / 检验时间',
                      '单据状态 / 结论',
                    ].map((v) => (
                      <th key={v}>{v}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {records.items.map((row) => (
                    <tr key={row.reading_id}>
                      <td className="mq-wide">
                        <button className="mq-link" onClick={() => go('detail', String(row.inspection_id))}>
                          {row.no}
                        </button>
                        <div>
                          <button className="mq-link" onClick={() => go('trace', row.code)}>
                            {row.code}
                          </button>
                        </div>
                      </td>
                      <td data-label="图号 / 版次">
                        {[row.drawing, row.revision].filter(Boolean).join(' / ') || '—'}
                        <small>{row.process}</small>
                      </td>
                      <td data-label="检验项目">
                        {row.control_class && <Tag color="blue">{row.control_class} 类</Tag>}
                        {row.item_name}
                        <small>{row.item_code}</small>
                        {row.source_ref && <small title={row.requirement}>{row.source_ref}</small>}
                      </td>
                      <td data-label="样件 / 测点">
                        {[row.sample, row.point].filter(Boolean).join(' / ') || '—'}
                        <small>{row.condition}</small>
                      </td>
                      <td data-label="实测值">
                        <strong>
                          {row.raw == null || row.raw === '' ? '空值' : row.raw + ' ' + row.unit}
                        </strong>
                        {row.converted != null && (
                          <small title={row.basis}>
                            换算 {row.converted} {row.unit}
                          </small>
                        )}
                      </td>
                      <td data-label="量具 / 设备">
                        {row.instrument || '—'}
                        <small>{row.device}</small>
                      </td>
                      <td data-label="读数结论">
                        <Tag title={row.reading_reason} color={colors[row.reading_result] || 'default'}>
                          {row.reading_result}
                        </Tag>
                      </td>
                      <td data-label="检验员 / 检验时间">
                        {row.inspector}
                        <small>{dateTime(row.inspected_at)}</small>
                      </td>
                      <td data-label="单据状态 / 结论">
                        {row.status}
                        <small>
                          {row.result} · {row.release}
                        </small>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Spin>
        {!error && records.total > 0 && (
          <div className="mq-pager">
            <Pagination
              size="small"
              current={page}
              pageSize={size}
              total={records.total}
              simple={window.innerWidth < 700}
              showSizeChanger={window.innerWidth > 700}
              onChange={(p, s) => {
                setPage(p)
                setSize(s)
              }}
            />
          </div>
        )}
      </section>
      {allowed && (
        <Drawer
          title="我的导出记录"
          open={historyOpen}
          size="min(640px, 100vw)"
          rootClassName="mq-history-panel"
          destroyOnHidden
          onClose={() => showHistory(false)}
        >
          <ExportHistory restore={restore} />
        </Drawer>
      )}
    </div>
  )
}
