import { useEffect, useState } from 'react'
import { Alert, Button, Empty, Input, Pagination, Select, Spin, Tag } from 'antd'
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Boxes,
  ClipboardList,
  Download,
  Eye,
  FileText,
  History,
  ListFilter,
  Network,
  Plus,
  Search,
} from 'lucide-react'
import { api, dateTime } from './api'
import type { Props } from './api'
import Scan, { CodeLabel } from './Scan'
import Query from './Query'
import './trace.css'

type ObjectItem = {
  id: number
  code: string
  kind: string
  is_batch: boolean
  material: string
  serial_no: string
  model: string
  work_order: string
  supplier: string
  supplier_batch: string
  receipt: string
  spec: string
  brand: string
  drawing: string
  revision: string
  source: string
  customer: string
  shipped_at: string
}
type Link = {
  position: string
  installed_at: string
  removed_at?: string
  note?: string
  removal_reason?: string
}
type Motor = ObjectItem & Link & { evidence: string }
type Part = Link & Pick<ObjectItem, 'code' | 'kind' | 'is_batch' | 'material' | 'supplier_batch'>
type Event = {
  id: number
  no: string
  status: string
  result: string
  release: string
  inspected_at: string
  template_name: string
  code: string
  kind: string
  is_batch: boolean
  parent_id?: number
  reason?: string
  inspector: string
  files: { id: number; name: string; previewable: boolean }[]
}
type Result = { object: ObjectItem; parts: Part[]; motors: Motor[]; timeline: Event[]; gaps: string[] }
type Open = (code: string) => void
const opts = (values: string[]) => values.map((value) => ({ value, label: value }))
const colors: Record<string, string> = {
  确认装用: 'green',
  曾装后拆下: 'orange',
  可能涉及: 'default',
  不合格: 'red',
  合格: 'green',
  待判定: 'gold',
  待补录: 'orange',
  已放行: 'green',
  拒收: 'red',
  已审核: 'green',
  已退回: 'red',
  待复核: 'blue',
}
const status = (value: string) => <Tag color={colors[value] || 'default'}>{value}</Tag>
const join = (...values: (string | undefined)[]) => values.filter(Boolean).join(' / ') || '—'
const canShip = (user: any) => ['admin', 'supervisor', 'service'].includes(user.role)
function Pager({
  total,
  page,
  change,
  size = 10,
}: {
  total: number
  page: number
  change: (page: number) => void
  size?: number
}) {
  return total > size ? (
    <div className="mt-page">
      <Pagination
        current={page}
        size="small"
        simple={window.innerWidth <= 720}
        total={total}
        pageSize={size}
        showSizeChanger={false}
        onChange={change}
      />
    </div>
  ) : null
}
function Order({ asc, toggle }: { asc: boolean; toggle: () => void }) {
  return (
    <Button onClick={toggle} icon={asc ? <ArrowUp size={14} /> : <ArrowDown size={14} />}>
      {asc ? '升序' : '降序'}
    </Button>
  )
}

function Candidates({ query, open }: { query: string; open: Open }) {
  const [list, setList] = useState<{ items: ObjectItem[]; total: number }>({ items: [], total: 0 })
  const [kind, setKind] = useState('')
  const [asc, setAsc] = useState(true)
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    setError('')
    setLoading(true)
    const params = new URLSearchParams({
      q: query,
      kind,
      page: String(page),
      size: '10',
      sort: 'code',
      order: asc ? 'asc' : 'desc',
    })
    api('/objects?' + params, { signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted) setList(res)
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message)
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [query, kind, page, asc])
  return (
    <section className="card stack">
      <div className="between">
        <h3>
          {query ? '匹配对象' : '追溯对象'} <small>{list.total} 项</small>
        </h3>
        <div className="toolbar">
          <Select
            value={kind || undefined}
            style={{ minWidth: 120 }}
            placeholder="全部类别"
            allowClear
            options={opts(['整机', '转轴', '轴承', '定子', '转子'])}
            onChange={(v) => {
              setKind(v || '')
              setPage(1)
            }}
          />
          <Order
            asc={asc}
            toggle={() => {
              setAsc(!asc)
              setPage(1)
            }}
          />
        </div>
      </div>
      <Spin spinning={loading}>
        {error ? (
          <Alert type="error" showIcon title={error} />
        ) : !list.items.length ? (
          <Empty description="未找到可访问的对象，请检查编号或调整条件" />
        ) : (
          <div className="scroller">
            <table className="records mt-table">
              <thead>
                <tr>
                  {[
                    '内部编号',
                    '对象类别',
                    '物料 / 型号',
                    '工单',
                    '出厂编号 / 供方批号',
                    '供应商 / 收货行',
                    '操作',
                  ].map((h) => (
                    <th key={h}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {list.items.map((o) => (
                  <tr key={o.id} onClick={() => open(o.code)}>
                    <td className="mt-wide">
                      <button
                        className="link"
                        onClick={(e) => {
                          e.stopPropagation()
                          open(o.code)
                        }}
                      >
                        {o.code}
                      </button>
                    </td>
                    <td data-label="对象类别">
                      {o.kind}
                      {o.is_batch ? '批次' : ''}
                    </td>
                    <td data-label="物料 / 型号">{join(o.material, o.model)}</td>
                    <td data-label="工单">{o.work_order || '—'}</td>
                    <td data-label="出厂编号 / 供方批号">{join(o.serial_no, o.supplier_batch)}</td>
                    <td data-label="供应商 / 收货行">{join(o.supplier, o.receipt)}</td>
                    <td>
                      <button
                        className="link"
                        onClick={(e) => {
                          e.stopPropagation()
                          open(o.code)
                        }}
                      >
                        追溯 <ArrowRight size={14} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Spin>
      <Pager total={list.total} page={page} change={setPage} />
    </section>
  )
}

function Summary({ o, user, go }: { o: ObjectItem; user: any; go: Props['go'] }) {
  const fields: Record<string, string> = {
    内部编号: o.code,
    出厂编号: o.kind === '整机' ? o.serial_no || '待分配' : '',
    型号: o.model,
    工单: o.work_order,
    物料码: o.material,
    规格: o.spec,
    '图号 / 版次': o.drawing ? join(o.drawing, o.revision) : '',
    供应商: o.supplier,
    供方批号: o.supplier_batch,
    收货行: o.receipt,
    品牌: o.brand,
    客户: canShip(user) && o.kind === '整机' ? o.customer || '待补录' : '',
    发运时间:
      canShip(user) && o.kind === '整机' ? (o.shipped_at ? dateTime(o.shipped_at) : '暂无发运记录') : '',
    资料来源: o.source,
  }
  return (
    <section className="card mt-summary stack">
      <div className="between">
        <div className="toolbar">
          <span className="mt-icon">
            <Boxes size={21} />
          </span>
          <h2>{o.code}</h2>
          <CodeLabel value={o.code} />
          <Tag color="blue">
            {o.kind}
            {o.is_batch ? '批次' : ''}
          </Tag>
        </div>
        {['admin', 'supervisor', 'inspector'].includes(user.role) && (
          <Button icon={<Plus size={16} />} onClick={() => go('new', o.code)}>
            新建检验
          </Button>
        )}
      </div>
      <dl>
        {Object.entries(fields).map(
          ([name, value]) =>
            value && (
              <div key={name}>
                <dt>{name}</dt>
                <dd>{value}</dd>
              </div>
            )
        )}
      </dl>
    </section>
  )
}
function Parts({
  parts,
  o,
  open,
  mode,
  at,
  change,
}: {
  parts: Part[]
  o: ObjectItem
  open: Open
  mode: string
  at: string
  change: (mode: string, at: string) => void
}) {
  const [when, setWhen] = useState(at || dateTime(new Date()).replace(' ', 'T'))
  const [selected, setSelected] = useState(mode)
  useEffect(() => setSelected(mode), [mode])
  return (
    <section className="card stack">
      <div className="between">
        <h3>
          <Network size={18} />
          装配关系 <small>{parts.length} 条</small>
        </h3>
        <div className="toolbar mt-time">
          <Select
            aria-label="装配时点"
            value={selected}
            style={{ minWidth: 115 }}
            options={[
              { value: 'current', label: '当前装配' },
              { value: 'factory', label: '出厂时' },
              { value: 'date', label: '指定时间' },
            ]}
            onChange={(value) => {
              setSelected(value)
              if (value !== 'date') change(value, '')
            }}
          />
          {selected === 'date' && (
            <>
              <Input
                type="datetime-local"
                aria-label="装配查询时间"
                value={when}
                onChange={(e) => setWhen(e.target.value)}
              />
              <Button type="primary" disabled={!when} onClick={() => change('date', when)}>
                查看
              </Button>
            </>
          )}
        </div>
      </div>
      <div className="mt-muted">
        {mode === 'current'
          ? '当前装配状态'
          : mode === 'factory'
            ? '出厂时装配状态'
            : '装配时点 ' + at.replace('T', ' ')}{' '}
        · 点击零件或批次编号可反查相关整机
      </div>
      {!parts.length ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="此时点未找到确认装用记录" />
      ) : (
        <div className="mt-tree">
          <div className="mt-root">
            <Boxes size={17} />
            {o.code}
          </div>
          <ul>
            {parts.map((part, i) => (
              <li key={i}>
                <strong>{part.position}</strong>
                <button className="link" onClick={() => open(part.code)}>
                  {part.code}
                  <ArrowRight size={14} />
                </button>
                <span>
                  {part.kind}
                  {part.is_batch ? '批次' : ''} · {join(part.material, part.supplier_batch)}
                </span>
                <small>
                  装入 {dateTime(part.installed_at)}
                  {part.removed_at ? '　拆出 ' + dateTime(part.removed_at) : ''}
                </small>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}
function Motors({ motors, user, open }: { motors: Motor[]; user: any; open: Open }) {
  const [evidence, setEvidence] = useState('')
  const [asc, setAsc] = useState(true)
  const [page, setPage] = useState(1)
  const items = motors
    .filter((m) => !evidence || m.evidence === evidence)
    .sort((a, b) => a.code.localeCompare(b.code) * (asc ? 1 : -1))
  return (
    <section className="card stack">
      <div className="between">
        <h3>
          <Network size={18} />
          涉及整机 <small>{new Set(motors.map((m) => m.code)).size} 台</small>
        </h3>
        <Order
          asc={asc}
          toggle={() => {
            setAsc(!asc)
            setPage(1)
          }}
        />
      </div>
      <div className="toolbar mt-evidence">
        {['', '确认装用', '曾装后拆下', '可能涉及'].map((key) => (
          <Button
            key={key}
            size="small"
            type={evidence === key ? 'primary' : 'default'}
            onClick={() => {
              setEvidence(key)
              setPage(1)
            }}
          >
            {key || '全部'}{' '}
            {new Set(motors.filter((m) => !key || m.evidence === key).map((m) => m.code)).size}
          </Button>
        ))}
      </div>
      {items.length ? (
        <div className="scroller">
          <table className="records mt-table">
            <thead>
              <tr>
                <th>整机 / 出厂编号</th>
                <th>装用状态</th>
                <th>安装位置</th>
                <th>装入 / 拆出时间</th>
                <th>证据来源</th>
                {canShip(user) && (
                  <>
                    <th>客户</th>
                    <th>发运时间</th>
                  </>
                )}
              </tr>
            </thead>
            <tbody>
              {items.slice((page - 1) * 10, page * 10).map((m, i) => (
                <tr key={i} onClick={() => open(m.code)}>
                  <td className="mt-wide">
                    <button
                      className="link"
                      onClick={(e) => {
                        e.stopPropagation()
                        open(m.code)
                      }}
                    >
                      {m.code}
                    </button>
                    <small>{m.serial_no || '待分配出厂编号'}</small>
                  </td>
                  <td data-label="装用状态">{status(m.evidence)}</td>
                  <td data-label="安装位置">{m.position || '无装配证据'}</td>
                  <td data-label="装入 / 拆出时间">
                    {dateTime(m.installed_at)}
                    {m.removed_at && <small>{dateTime(m.removed_at)}</small>}
                  </td>
                  <td data-label="证据来源">
                    {m.source || '—'}
                    <small>{m.work_order}</small>
                  </td>
                  {canShip(user) && (
                    <>
                      <td data-label="客户">{m.customer || '—'}</td>
                      <td data-label="发运时间">{dateTime(m.shipped_at)}</td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无关联整机" />
      )}
      <Pager total={items.length} page={page} change={setPage} />
      {motors.some((m) => m.evidence === '可能涉及') && (
        <p className="mt-muted">“可能涉及”仅有同工单领料证据，不能据此确认该整机实际装用。</p>
      )}
    </section>
  )
}

function Timeline({ events, go }: { events: Event[]; go: Props['go'] }) {
  const [filter, setFilter] = useState('全部记录')
  const [asc, setAsc] = useState(false)
  const [page, setPage] = useState(1)
  const items = events
    .filter((e) =>
      filter === '异常记录'
        ? e.result === '不合格'
        : filter === '复检记录'
          ? !!e.parent_id
          : filter === '有附件'
            ? e.files?.length > 0
            : true
    )
    .sort((a, b) => (+new Date(a.inspected_at) - +new Date(b.inspected_at)) * (asc ? 1 : -1))
  return (
    <section className="card stack">
      <div className="between">
        <h3>
          <History size={18} />
          检验时间线 <small>{items.length} 张</small>
        </h3>
        <div className="toolbar">
          <Select
            value={filter}
            options={opts(['全部记录', '异常记录', '复检记录', '有附件'])}
            onChange={(v) => {
              setFilter(v)
              setPage(1)
            }}
          />
          <Order
            asc={asc}
            toggle={() => {
              setAsc(!asc)
              setPage(1)
            }}
          />
        </div>
      </div>
      <p className="mt-muted">包含历史关联记录。批次抽样读数仅适用于所检样件。</p>
      {!items.length ? (
        <Empty description="暂无匹配记录" image={Empty.PRESENTED_IMAGE_SIMPLE} />
      ) : (
        <ol className="mt-timeline">
          {items.slice((page - 1) * 10, page * 10).map((event) => (
            <li key={event.id} className={event.result === '不合格' ? 'mt-danger' : ''}>
              <time>{dateTime(event.inspected_at)}</time>
              <div className="mt-event">
                <div className="toolbar">
                  <strong>{event.template_name}</strong>
                  {event.parent_id && <Tag color="purple">复检</Tag>}
                  {status(event.status)}
                  {status(event.result)}
                  {status(event.release)}
                </div>
                <div className="toolbar mt-muted">
                  <button className="link" onClick={() => go('detail', String(event.id))}>
                    {event.no}
                  </button>
                  <span>
                    {event.code}
                    {event.is_batch ? ' · 批次抽样' : ''}
                  </span>
                  <span>检验员　{event.inspector}</span>
                </div>
                {event.reason && <p>{event.reason}</p>}
                {event.files?.map((f) => (
                  <div className="mt-file" key={f.id}>
                    <FileText size={16} />
                    <span>{f.name}</span>
                    {f.previewable && (
                      <a
                        title="预览原件"
                        aria-label={'预览 ' + f.name}
                        target="_blank"
                        rel="noopener noreferrer"
                        href={'/api/files/' + f.id + '?preview=true'}
                      >
                        <Eye size={16} />
                        预览
                      </a>
                    )}
                    <a
                      title="下载原件"
                      aria-label={'下载 ' + f.name}
                      download={f.name}
                      href={'/api/files/' + f.id}
                    >
                      <Download size={16} />
                      下载
                    </a>
                  </div>
                ))}
              </div>
            </li>
          ))}
        </ol>
      )}
      <Pager total={items.length} page={page} change={setPage} />
    </section>
  )
}

function Lookup({ user, param, go }: Props) {
  const initial = param === 'scan' ? '' : param
  const [term, setTerm] = useState(initial)
  const [result, setResult] = useState<Result | null>(null)
  const [time, setTime] = useState({ mode: 'current', at: '' })
  const [retry, setRetry] = useState(0)
  const [loading, setLoading] = useState(!!initial)
  const [error, setError] = useState('')
  const [suggest, setSuggest] = useState(false)
  const [candidateTerm, setCandidateTerm] = useState('')
  useEffect(() => {
    if (!initial) return
    const controller = new AbortController()
    const params = new URLSearchParams({ code: initial, mode: time.mode })
    if (time.at) params.set('at', time.at.replace('T', ' '))
    setLoading(true)
    setError('')
    setSuggest(false)
    api<Result>('/trace?' + params, { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) setResult(data)
      })
      .catch((e) => {
        if (!controller.signal.aborted) {
          setError(e.message)
          setResult(null)
          setSuggest(true)
          setCandidateTerm(initial)
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [initial, time, retry])
  function open(code: string) {
    const next = code.trim()
    setTerm(next)
    if (next === initial && next) {
      setRetry((n) => n + 1)
      return
    }
    go('trace', next)
  }
  function candidates() {
    setCandidateTerm(term.trim())
    setSuggest(true)
  }
  return (
    <div className="mt-wrap stack">
      <section className="card mt-header">
        <form
          className="toolbar"
          onSubmit={(e) => {
            e.preventDefault()
            open(term)
          }}
        >
          <Input
            autoFocus={param === 'scan' || !initial}
            value={term}
            onChange={(e) => setTerm(e.target.value)}
            allowClear
            onClear={() => open('')}
            prefix={<Search size={17} color="#8393aa" />}
            placeholder="输入内部码、出厂编号、批号或检验单号"
          />
          <Scan onCode={open} />
          <Button type="primary" htmlType="submit" icon={<Network size={16} />} loading={loading}>
            追溯
          </Button>
          <Button icon={<ListFilter size={15} />} onClick={candidates}>
            模糊查找
          </Button>
        </form>
        {param === 'scan' && (
          <p className="mt-muted">点击扫码图标使用相机，也可使用扫码枪、粘贴或手输编码并回车。</p>
        )}
        {user.demo && (
          <div className="example">
            演示编号{' '}
            {['M-001', 'M-002', 'B-1208', 'S-001'].map((code) => (
              <button key={code} className="link" onClick={() => open(code)}>
                {code}
              </button>
            ))}
          </div>
        )}
      </section>
      {error && (
        <Alert
          type="warning"
          title={error}
          showIcon
          action={
            <Button size="small" onClick={() => setTime({ mode: 'current', at: '' })}>
              {time.mode === 'current' ? '重试' : '返回当前装配'}
            </Button>
          }
        />
      )}
      {loading && (
        <div className="mt-loading">
          <Spin />
        </div>
      )}
      {!loading && (suggest || !initial) && (
        <Candidates key={candidateTerm} query={candidateTerm} open={open} />
      )}
      {!loading && !suggest && result && (
        <>
          <Summary o={result.object} user={user} go={go} />
          {result.gaps?.length > 0 && (
            <Alert type="warning" showIcon title="追溯证据缺口" description={result.gaps.join('　')} />
          )}
          {result.object.kind === '整机' ? (
            <Parts
              o={result.object}
              parts={result.parts}
              open={open}
              mode={time.mode}
              at={time.at}
              change={(mode, at) => setTime({ mode, at })}
            />
          ) : (
            <Motors motors={result.motors} open={open} user={user} />
          )}
          <Timeline events={result.timeline} go={go} />
        </>
      )}
    </div>
  )
}

export default function Trace(props: Props) {
  const [query, setQuery] = useState(false)
  const [loaded, setLoaded] = useState(false)
  useEffect(() => setQuery(false), [props.param])
  return (
    <div className="stack">
      <div className="toolbar mt-tabs">
        <Button
          type={query ? 'default' : 'primary'}
          onClick={() => setQuery(false)}
          icon={<Network size={16} />}
        >
          双向追溯
        </Button>
        <Button
          type={query ? 'primary' : 'default'}
          onClick={() => {
            setQuery(true)
            setLoaded(true)
          }}
          icon={<ClipboardList size={16} />}
        >
          明细查询
        </Button>
      </div>
      <div hidden={query}>
        <Lookup key={props.param} {...props} />
      </div>
      {loaded && (
        <div hidden={!query}>
          <Query
            {...props}
            go={(route, param) => {
              setQuery(false)
              props.go(route, param)
            }}
          />
        </div>
      )}
    </div>
  )
}
