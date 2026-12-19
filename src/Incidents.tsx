import { useState, useEffect, useRef } from 'react'
import { Alert, App, Button, Empty, Input, Modal, Pagination, Select, Spin, Tag, Image } from 'antd'
import {
  ArrowLeft,
  ArrowUpDown,
  CalendarDays,
  ClipboardCheck,
  Clock3,
  Download,
  FileText,
  RefreshCw,
  Search,
  UserCheck,
  UserPlus,
  Inbox,
  ArrowRight,
  Eye,
} from 'lucide-react'
import { api, dateTime, send, roles, type Props } from './api'
import IncidentReport from './IncidentReport'

type Incident = {
  id: number
  no: string
  title: string
  description: string
  category: string
  severity: string
  occurred_at: string
  created_at: string
  updated_at: string
  location: string
  quantity: number | null
  containment: string
  work_order: string
  inspection_id?: number
  inspection_no?: string
  code: string
  serial_no?: string
  status: string
  assignee_id?: number
  reporter: string
  assignee?: string
  version: number
  resolution: string
  files: { id: number; name: string; mime: string; size: number; previewable: boolean }[]
  events: {
    version: number
    action: string
    actor: string
    assignee: string
    created_at: string
    note: string
    to_status: string
  }[]
}
type Stats = {
  today: number
  pending: number
  assigned: number
  review: number
  urgent: number
  date: string
}
type Find = Record<string, string>
type ListData = { items: Incident[]; total: number }
const root = '/incidents'
const categories = ['来料', '加工', '装配', '试验', '设备', '工艺', '其他']
const states: Find = { 待处理: 'gold', 处理中: 'blue', 待复核: 'purple', 已关闭: 'green', 已作废: 'default' }
const severity: Find = { 一般: 'default', 严重: 'orange', 紧急: 'red' }
function Status({ value }: { value: string }) {
  return <Tag color={states[value]}>{value}</Tag>
}
function Level({ value }: { value: string }) {
  return <Tag color={severity[value]}>{value}</Tag>
}
const writer = (u: any) => ['admin', 'supervisor', 'inspector', 'assembler'].includes(u.role)
const supervisor = (u: any) => ['admin', 'supervisor'].includes(u.role)
const now = () => dateTime(new Date()).slice(0, 10)
function preset(param: string): Find {
  if (param.startsWith('sheet-')) return { inspection_id: param.slice(6) }
  if (param.startsWith('code-')) return { code: param.slice(5) }
  if (param.startsWith('filter-')) return Object.fromEntries(new URLSearchParams(param.slice(7)))
  switch (param) {
    case 'pending':
      return { pending: 'true' }
    case 'assigned':
      return { assigned: 'true' }
    case 'review':
      return { status: '待复核' }
    case 'urgent':
      return { severity: '紧急', pending: 'true' }
    case 'mine':
      return { mine: 'true' }
    case 'all':
      return {}
    default:
      return { start: now(), end: now() }
  }
}
function compact(values: Find) {
  return Object.fromEntries(Object.entries(values).filter(([, v]) => v && v.trim()))
}
const numbers = [
  ['today', '今日发生', CalendarDays],
  ['pending', '全部未结', Clock3],
  ['assigned', '待我处理', UserCheck],
  ['review', '待复核', ClipboardCheck],
] as const

function Register({ user, param, go, remember }: Props & { remember: (v: string) => void }) {
  const initial = preset(param)
  const [filter, apply] = useState<Find>(initial),
    [input, write] = useState(initial.q || '')
  const [result, show] = useState<ListData>(),
    [stats, summary] = useState<Stats>()
  const [error, fail] = useState(''),
    [loading, busy] = useState(true),
    [revision, refresh] = useState(0)
  const page = Number(filter.page) || 1
  const params = new URLSearchParams(compact(filter))
  const query = params.toString()
  const download = new URLSearchParams(params)
  download.delete('page')
  const canExport = supervisor(user) || user.role === 'engineer'
  const today = stats?.date || now()
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    busy(true)
    fail('')
    Promise.all([api<ListData>(root + '?' + query, { signal }), api<Stats>(root + '/summary', { signal })])
      .then(([rows, stats]) => {
        if (signal.aborted) return
        show(rows)
        summary(stats)
      })
      .catch((e) => {
        if (!signal.aborted) fail(e.message)
      })
      .finally(() => {
        if (!signal.aborted) busy(false)
      })
    return () => controller.abort()
  }, [query, revision])
  function select(key: string) {
    const v = preset(key)
    if (key === 'today') v.start = v.end = today
    apply(v)
    write('')
  }
  function change(values: Find) {
    apply(compact({ ...filter, page: '', ...values }))
  }
  function run() {
    change({ q: input.trim() })
    refresh((n) => n + 1)
  }
  function view(id: number) {
    remember('filter-' + query)
    go('incidents', String(id))
  }
  function choice(key: string, label: string, values: string[]) {
    return (
      <Select
        aria-label={label}
        value={filter[key] || ''}
        onChange={(v) => change({ [key]: v })}
        options={[{ label, value: '' }, ...values.map((value) => ({ value, label: value }))]}
      />
    )
  }
  const active = (key: string) => {
    if (key === 'today') return filter.start === today && filter.end === today
    if (key === 'review') return filter.status === '待复核'
    if (key === 'pending') return !!filter.pending && filter.severity !== '紧急'
    return !!filter[key]
  }
  return (
    <div className="stack inc-register">
      <section className="stats inc-stats">
        {numbers.map(([key, label, Icon], i) => (
          <button
            key={key}
            className={'stat s' + [0, 1, 3, 0][i]}
            aria-pressed={active(key)}
            onClick={() => select(key)}
          >
            <span className="stat-icon">
              <Icon size={21} />
            </span>
            <div>
              {label}
              <b>{stats?.[key] ?? '—'}</b>
            </div>
            <ArrowRight size={15} />
          </button>
        ))}
      </section>
      <section className="card inc-table-card">
        <div className="inc-presets">
          <h3>
            异常台账 <span>{result && !error ? result.total + ' 条' : ''}</span>
          </h3>
          <div className="inc-tabs">
            <button
              aria-pressed={!Object.keys(filter).some((k) => !['sort', 'order', 'page'].includes(k))}
              onClick={() => select('all')}
            >
              全部记录
            </button>
            <button aria-pressed={!!filter.mine} onClick={() => select('mine')}>
              我提交的
            </button>
            <button
              aria-pressed={!!filter.pending && filter.severity === '紧急'}
              onClick={() => select('urgent')}
            >
              紧急未结 <b className={stats?.urgent ? 'inc-red' : ''}>{stats?.urgent ?? 0}</b>
            </button>
          </div>
          <div className="inc-export">
            <Button
              aria-label="刷新台账"
              icon={<RefreshCw size={15} />}
              onClick={() => refresh((n) => n + 1)}
            />
            {canExport && (
              <Button
                icon={<Download size={15} />}
                href={'/api/incidents/export?' + download}
                disabled={loading || !!error || !result?.total || input.trim() !== (filter.q || '')}
              >
                导出清单
              </Button>
            )}
          </div>
        </div>
        <div className="inc-filters">
          <div className="inc-toolbar">
            <Input
              prefix={<Search size={15} />}
              aria-label="异常关键词"
              placeholder="异常标题、单号、对象、工单或人员"
              value={input}
              allowClear
              onChange={(e) => write(e.target.value)}
              onPressEnter={run}
              onClear={() => change({ q: '' })}
            />
            <Button onClick={run} type="primary">
              查询
            </Button>
          </div>
          <div className="inc-options">
            {choice('category', '全部分类', categories)}
            {choice('severity', '全部等级', Object.keys(severity))}
            {choice('status', '全部状态', Object.keys(states))}
          </div>
          <div className="inc-dates">
            <span>发生日期</span>
            <Input
              type="date"
              aria-label="发生开始日期"
              value={filter.start || ''}
              max={today}
              onChange={(e) => change({ start: e.target.value })}
            />
            <span>至</span>
            <Input
              type="date"
              aria-label="发生结束日期"
              value={filter.end || ''}
              max={today}
              onChange={(e) => change({ end: e.target.value })}
            />
          </div>
          <div className="inc-options">
            <Select
              aria-label="排序字段"
              value={filter.sort || 'occurred_at'}
              options={[
                { value: 'occurred_at', label: '发生时间' },
                { value: 'created_at', label: '提交时间' },
                { value: 'updated_at', label: '更新时间' },
              ]}
              onChange={(v) => change({ sort: v })}
            />
            <Button
              icon={<ArrowUpDown size={14} />}
              onClick={() => change({ order: filter.order === 'asc' ? 'desc' : 'asc' })}
            >
              {filter.order === 'asc' ? '最早在前' : '最新在前'}
            </Button>
            <Button onClick={() => select('all')}>清空条件</Button>
          </div>
        </div>
        {['pending', 'assigned', 'mine', 'code', 'inspection_id'].some((k) => filter[k]) && (
          <div className="inc-tags">
            {Object.entries({
              pending: '仅未结',
              assigned: '待我处理',
              mine: '我提交的',
              code: '对象 ' + filter.code,
              inspection_id: '检验单 ' + (result?.items[0]?.inspection_no || '#' + filter.inspection_id),
            }).map(
              ([k, label]) =>
                filter[k] && (
                  <Tag key={k} color="blue" closable onClose={() => change({ [k]: '' })}>
                    {label}
                  </Tag>
                )
            )}
          </div>
        )}
        {input.trim() !== (filter.q || '') && <p className="muted">关键词已修改，点击查询更新清单。</p>}
        <Spin spinning={loading}>
          {error ? (
            <Alert type="error" title={error} showIcon action={<Button onClick={run}>重试</Button>} />
          ) : !result?.total ? (
            <div className="inc-empty">
              <Empty
                image={<Inbox size={40} strokeWidth={1.4} />}
                description={
                  loading
                    ? '正在读取异常记录'
                    : active('today')
                      ? '当天暂无符合条件的异常'
                      : '暂无符合条件的异常'
                }
              >
                {!loading && (
                  <Button type="link" onClick={() => select('all')}>
                    查看全部日期
                  </Button>
                )}
              </Empty>
            </div>
          ) : (
            <div className="scroller">
              <table className="records inc-table">
                <thead>
                  <tr>
                    {[
                      '异常单号 / 标题',
                      '分类 / 等级',
                      '位置 / 对象',
                      '提交人',
                      '负责人',
                      '发生时间',
                      '状态',
                      '操作',
                    ].map((h) => (
                      <th key={h}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {result.items.map((row) => (
                    <tr key={row.id} data-incident-id={row.id} onClick={() => view(row.id)}>
                      <td>
                        <button
                          className="link"
                          onClick={(e) => {
                            e.stopPropagation()
                            view(row.id)
                          }}
                        >
                          {row.no}
                        </button>
                        <strong>{row.title}</strong>
                      </td>
                      <td>
                        <Level value={row.severity} />
                        {row.category}
                      </td>
                      <td>
                        <span>{row.location || '—'}</span>
                        <small>{[row.code, row.work_order].filter(Boolean).join(' · ')}</small>
                      </td>
                      <td data-label="提交">{row.reporter}</td>
                      <td data-label="负责">{row.assignee || '未指派'}</td>
                      <td>{dateTime(row.occurred_at)}</td>
                      <td>
                        <Status value={row.status} />
                      </td>
                      <td>
                        <button
                          className="link"
                          onClick={(e) => {
                            e.stopPropagation()
                            view(row.id)
                          }}
                        >
                          查看详情
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Spin>
        {result && result.total > 0 && !error && (
          <Pagination
            current={page}
            pageSize={15}
            total={result.total}
            showSizeChanger={false}
            onChange={(p) => change({ page: String(p) })}
            size="small"
            align="end"
          />
        )}
      </section>
    </div>
  )
}

const actions: Record<string, string> = {
  claim: '认领处理',
  assign: '指派负责人',
  resolve: '提交处理结果',
  close: '复核关闭',
  return: '退回处理',
  void: '作废异常',
}
const notes: Record<string, string> = {
  claim: '可填写预计完成时间或处理计划',
  assign: '可填写处理要求和期望完成时间',
  resolve: '请写明核查情况、处置措施和处理结果',
  close: '请填写复核依据及确认结果',
  return: '请写明退回原因及需要补充的内容',
  void: '请填写作废原因。作废后将保留完整履历。',
}
type Person = { id: number; name: string; username: string; role: string }
function IncidentDetail({ user, param, go, back }: Props & { back: () => void }) {
  const [data, set] = useState<Incident>()
  const [failure, fail] = useState('')
  const [rev, refresh] = useState(0)
  const [action, dialog] = useState('')
  const [note, write] = useState('')
  const [person, pick] = useState<number>()
  const [choices, people] = useState<Person[]>()
  const [err, error] = useState('')
  const [loading, busy] = useState(false)
  const { message } = App.useApp()
  const path = root + '/' + param
  const manage = supervisor(user)
  const editable = writer(user)
  const assigned = data?.assignee_id === user.id
  const active = data && !['已关闭', '已作废'].includes(data.status)
  const needNote = ['resolve', 'close', 'return', 'void'].includes(action)
  const forReview = data?.status === '待复核'
  const requiresOther = forReview && assigned
  useEffect(() => {
    const controller = new AbortController()
    fail('')
    set(undefined)
    api<Incident>(path, { signal: controller.signal })
      .then((r) => {
        if (!controller.signal.aborted) set(r)
      })
      .catch((e) => {
        if (!controller.signal.aborted) fail(e.message)
      })
    return () => controller.abort()
  }, [rev, path])
  useEffect(() => {
    if (action !== 'assign') return
    const controller = new AbortController()
    api<Person[]>(path + '/assignees', { signal: controller.signal })
      .then(people)
      .catch((e) => {
        if (!controller.signal.aborted) error(e.message)
      })
    return () => controller.abort()
  }, [action, path])
  function open(key: string) {
    write('')
    error('')
    pick(undefined)
    people(undefined)
    dialog(key)
  }
  async function submit() {
    if (loading) return
    if (needNote && !note.trim()) {
      error(notes[action])
      return
    }
    if (action === 'assign' && !person) {
      error('请选择负责人')
      return
    }
    busy(true)
    error('')
    try {
      const updated = await send(path + '/' + action, {
        version: data.version,
        note: note.trim(),
        assignee_id: person,
      })
      set(updated)
      message.success('异常单已更新 · ' + updated.status)
      dialog('')
    } catch (e: any) {
      if (e.status === 409) {
        dialog('')
        message.warning(e.message)
        refresh((v) => v + 1)
      } else error(e.message)
    } finally {
      busy(false)
    }
  }
  const controls = (
    <div className="between inc-detail-nav">
      <Button icon={<ArrowLeft size={16} />} onClick={back}>
        返回台账
      </Button>
      <div className="inc-actions">
        <Button aria-label="刷新详情" icon={<RefreshCw size={15} />} onClick={() => refresh((n) => n + 1)} />
        {active && manage && (
          <Button danger onClick={() => open('void')}>
            作废异常
          </Button>
        )}
        {active && manage && !forReview && (
          <Button icon={<UserPlus size={16} />} onClick={() => open('assign')}>
            {data.assignee_id ? '改派负责人' : '指派负责人'}
          </Button>
        )}
        {data?.status === '待处理' && editable && (
          <Button type="primary" icon={<UserCheck size={16} />} onClick={() => open('claim')}>
            认领处理
          </Button>
        )}
        {data?.status === '处理中' && assigned && editable && (
          <Button type="primary" icon={<ClipboardCheck size={16} />} onClick={() => open('resolve')}>
            提交处理结果
          </Button>
        )}
        {forReview && manage && !assigned && (
          <>
            <Button onClick={() => open('return')}>退回处理</Button>
            <Button type="primary" icon={<ClipboardCheck size={16} />} onClick={() => open('close')}>
              复核关闭
            </Button>
          </>
        )}
      </div>
    </div>
  )
  if (!data)
    return (
      <div className="stack">
        {controls}
        {failure ? <Alert showIcon type="error" title={failure} /> : <Spin />}
      </div>
    )
  const stateNote = requiresOther ? '处理结果已提交，请由另一位质量主管或管理员复核。' : null
  return (
    <div className="stack inc-detail">
      {controls}
      {stateNote && <Alert type="info" showIcon title={stateNote} />}
      <div className="inc-body">
        <div className="stack">
          <section className="card inc-info">
            <div className="inc-number">
              <b>{data.no}</b>
              <Level value={data.severity} />
              <Status value={data.status} />
            </div>
            <h2>{data.title}</h2>
            <dl>
              {[
                ['异常分类', data.category],
                ['发生时间', dateTime(data.occurred_at)],
                ['现场位置', data.location || '—'],
                ['影响数量', data.quantity ?? '未填写'],
                ['提交人', data.reporter],
                ['负责人', data.assignee || '未指派'],
                ['工单编号', data.work_order || '—'],
                [
                  '关联对象',
                  data.code ? (
                    <button className="link" onClick={() => go('trace', data.code)}>
                      {data.code}
                    </button>
                  ) : (
                    '未关联'
                  ),
                ],
                [
                  '关联检验单',
                  data.inspection_id ? (
                    <button className="link" onClick={() => go('detail', String(data.inspection_id))}>
                      {data.inspection_no}
                    </button>
                  ) : (
                    '未关联'
                  ),
                ],
              ].map(([label, value]) => (
                <div key={String(label)}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
            <div className="inc-copy">
              <h3>异常描述</h3>
              <p>{data.description}</p>
            </div>
            {data.containment && (
              <div className="inc-copy">
                <h3>临时措施</h3>
                <p>{data.containment}</p>
              </div>
            )}
            {data.resolution && (
              <div className="inc-copy">
                <h3>处理结果</h3>
                <p>{data.resolution}</p>
              </div>
            )}
          </section>
          <section className="card inc-files">
            <h3>
              现场附件 <span>{data.files.length} 份</span>
            </h3>
            {data.files.length === 0 && <p className="muted">未提交现场附件</p>}
            {data.files.map((f) => {
              const url = '/api/files/' + f.id
              const photo = f.mime.startsWith('image/')
              return (
                <div key={f.id} className="inc-file">
                  {photo ? (
                    <Image
                      width={52}
                      height={52}
                      style={{ objectFit: 'cover', borderRadius: 5 }}
                      loading="lazy"
                      alt={f.name}
                      src={url + '?thumb=true'}
                      preview={{ src: url + '?preview=true' }}
                    />
                  ) : (
                    <FileText size={24} />
                  )}
                  <div>
                    {f.name}
                    <small>{Math.max(1, Math.ceil(f.size / 1024))} KB</small>
                  </div>
                  {f.previewable && !photo && (
                    <Button
                      aria-label={'预览 ' + f.name}
                      icon={<Eye size={15} />}
                      href={url + '?preview=true'}
                      target="_blank"
                      rel="noopener"
                    />
                  )}
                  <Button
                    aria-label={'下载 ' + f.name}
                    title="下载原件"
                    icon={<Download size={15} />}
                    href={url}
                  />
                </div>
              )
            })}
          </section>
        </div>
        <aside className="card inc-history">
          <h3>
            处理记录 <span>{data.events.length} 条</span>
          </h3>
          <ol>
            {[...data.events].reverse().map((e, i) => (
              <li key={e.version}>
                <b>{e.action}</b>
                {e.action.includes('派') && <strong> · {e.assignee}</strong>}
                <small>
                  {e.actor}　{dateTime(e.created_at)}
                </small>
                {e.note && <p>{e.note}</p>}
              </li>
            ))}
          </ol>
        </aside>
      </div>
      <Modal
        title={actions[action]}
        open={!!action}
        onCancel={() => {
          if (!loading) dialog('')
        }}
        destroyOnHidden
        okText={action === 'void' ? '确认作废' : action === 'close' ? '确认关闭' : '确认提交'}
        onOk={submit}
        confirmLoading={loading}
        mask={{ closable: false }}
        okButtonProps={{ danger: action === 'void' }}
      >
        <div className="stack inc-dialog">
          <div>
            <strong>{data.no}</strong>　{data.title}
          </div>
          {action === 'claim' && <p>认领后由你负责处理，并提交处理结果供复核。</p>}
          {action === 'assign' && (
            <Select
              style={{ width: '100%' }}
              aria-label="选择负责人"
              showSearch={{ optionFilterProp: 'label' }}
              placeholder="选择有工单权限的负责人"
              value={person}
              onChange={pick}
              loading={!choices && !err}
              options={(choices || [])
                .filter((v) => v.id !== data.assignee_id)
                .map((v) => ({
                  label: v.name + ' · ' + roles[v.role] + ' (' + v.username + ')',
                  value: v.id,
                }))}
            />
          )}
          <label>
            {action === 'resolve' ? '处理结果' : '操作意见'}
            {needNote ? '（必填）' : '（选填）'}
            <Input.TextArea
              aria-label="操作说明"
              placeholder={notes[action]}
              rows={4}
              maxLength={2000}
              showCount
              value={note}
              onChange={(e) => write(e.target.value)}
            />
          </label>
          {err && <Alert type="error" showIcon title={err} />}
        </div>
      </Modal>
    </div>
  )
}

export default function Incidents(props: Props) {
  const previous = useRef('all')
  const { param, go } = props
  if (/^\d+$/.test(param))
    return <IncidentDetail key={param} {...props} back={() => go('incidents', previous.current)} />
  if (param === 'new' || param.startsWith('inspection-') || param.startsWith('object-'))
    return <IncidentReport key={param} {...props} />
  return (
    <Register
      key={param}
      {...props}
      remember={(value) => {
        previous.current = value
      }}
    />
  )
}
