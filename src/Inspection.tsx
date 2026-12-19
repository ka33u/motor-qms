import { useEffect, useRef, useState } from 'react'
import type { ReactNode, KeyboardEvent, ClipboardEvent, RefObject } from 'react'
import {
  Alert,
  App,
  Button,
  Checkbox,
  Empty,
  Input,
  Modal,
  Pagination,
  Popconfirm,
  Select,
  Spin,
  Tag,
} from 'antd'
import {
  ArrowLeft,
  Camera,
  Check,
  ChevronDown,
  ChevronUp,
  ClipboardList,
  ClipboardPaste,
  Copy,
  Download,
  Eye,
  FileText,
  Gauge,
  Paperclip,
  Pencil,
  Plus,
  Printer,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Send,
  SlidersHorizontal,
  Trash2,
  Undo2,
  Upload,
  X,
} from 'lucide-react'
import { api, dateTime } from './api'
import type { Props } from './api'
import HdTemplatePicker from './HdTemplatePicker'
import IncidentLinks from './IncidentLinks'
import Scan, { CodeLabel } from './Scan'
import './inspection.css'

export type Rule = {
  code: string
  name: string
  type: 'number' | 'pass' | 'enum' | 'text'
  unit: string
  precision: number
  point: string
  min: string | null
  max: string | null
  min_inclusive: boolean
  max_inclusive: boolean
  required: boolean
  repeat: number
  attachment: boolean
  options: string[]
  requirement?: string
  control_class?: '' | 'A' | 'B' | 'C'
  source_ref?: string
  source_sha256?: string
}
export type Template = {
  id?: number
  name: string
  kind: string
  material: string
  drawing: string
  revision: string
  process: string
  effective: string
  items: Rule[]
  version?: number
  status?: string
  updated_at?: string
}
type Reading = {
  item_code: string
  sample: string
  point: string
  condition: string
  raw: string
  unit: string
  instrument: string
  converted?: string
  basis?: string
  measured_at?: string
  id?: number
  reason?: string
  result?: string
  measurer?: string
}
type RecordData = {
  replayed?: boolean
  id?: number
  code: string
  no?: string
  template_id?: number
  snapshot?: Template
  drawing: string
  revision: string
  process: string
  device: string
  inspected_at: string
  details: Record<string, string>
  readings: Reading[]
  reason?: string
  parent_id?: number
  result?: string
  status?: string
  release?: string
  inspector?: string
  reviewer?: string
  updated_at?: string
  linked?: RecordData[]
  inspector_id?: number
  submitted_by?: number
  issues?: string[]
  review_reason?: string
  reviewed_at?: string
  submitted_at?: string
}
type FileInfo = {
  id: number
  name: string
  size: number
  sha256: string
  created_at: string
  uploader: string
  previewable: boolean
}
// A draft can succeed before the upload or submit fails. Keep File objects in memory only
// while the hash router hands this same sheet over to its permanent detail URL.
type Recovery = { sheet: RecordData; queued: File[]; files: FileInfo[]; obj: any; error: string }
function useDiscardGuard(dirty: boolean, saving: boolean) {
  const { modal, message } = App.useApp()
  const bypass = useRef(false)
  const prompting = useRef(false)
  const proceed = () => {
    bypass.current = true
  }
  const confirm = (leave: () => void) => {
    if (saving) {
      message.info('正在保存，请稍候')
      return
    }
    if (!dirty) {
      leave()
      return
    }
    if (prompting.current) return
    prompting.current = true
    modal.confirm({
      title: '放弃未保存的内容？',
      content: '本次修改与尚未上传的文件将丢失，已保存的记录不受影响。',
      okText: '放弃并离开',
      cancelText: '继续编辑',
      okButtonProps: { danger: true },
      onOk: () => {
        prompting.current = false
        proceed()
        leave()
      },
      onCancel: () => {
        prompting.current = false
      },
    })
  }
  useEffect(() => {
    if (!dirty && !saving) {
      bypass.current = false
      return
    }
    function unload(e: BeforeUnloadEvent) {
      if (bypass.current) return
      e.preventDefault()
      e.returnValue = ''
    }
    function route(e: Event) {
      if (bypass.current) return
      e.preventDefault()
      confirm((e as CustomEvent<() => void>).detail)
    }
    window.addEventListener('beforeunload', unload)
    window.addEventListener('qms-before-leave', route)
    return () => {
      window.removeEventListener('beforeunload', unload)
      window.removeEventListener('qms-before-leave', route)
    }
  }, [dirty, saving])
  return { confirm, proceed }
}
const opts = (values: string[]) => values.map((value) => ({ value, label: value }))
const dateInput = (date: string | Date = new Date()) => {
  const d = new Date(date)
  return isNaN(d.getTime())
    ? ''
    : new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}
const today = () => dateInput().slice(0, 10)
const fmt = (date?: string) => (date ? dateTime(date) : '—')
const sizeText = (bytes: number) =>
  bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + ' MB' : Math.ceil(bytes / 1024) + ' KB'
const canReview = (user: any) => ['admin', 'supervisor'].includes(user.role)
const canEnter = (user: any) => canReview(user) || user.role === 'inspector'
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))
const jsonBody = (data: unknown, method = 'POST') => ({ method, body: JSON.stringify(data) })
function newRequestId() {
  // getRandomValues is also available on HTTP origins on the plant network.
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}
// Retain the same key when a File moves from the new sheet to its saved detail view.
const uploadKeys = new WeakMap<File, string>()
const queueNames = ['本人草稿', '待复核', '异常', '待补录']
const statuses = ['草稿', '待复核', '已审核', '已退回', '已作废', '仅归档']
const colors: Record<string, string> = {
  合格: 'green',
  已放行: 'green',
  已发布: 'green',
  已审核: 'green',
  不合格: 'red',
  拒收: 'red',
  已退回: 'red',
  待判定: 'orange',
  待复核: 'blue',
  待补录: 'gold',
  草稿: 'default',
}

function Badge({ text }: { text?: string }) {
  return text ? <Tag color={colors[text] || 'default'}>{text}</Tag> : <span className="qa-subtle">—</span>
}
function hasHdSource(template?: Template | null) {
  return !!template?.items?.some((item) => item.source_ref?.includes('HD/JL-ZL-02'))
}
const hdDetails = ['送货数量', '检查水平', '质量水平 A类', '质量水平 B类', '质量水平 C类']
function OriginalSpec({ item }: { item: Rule }) {
  if (!item.source_ref && !item.requirement && !item.control_class) return null
  return (
    <div className="qa-spec">
      {item.control_class && <span className="qa-control-class">控制级别 {item.control_class}</span>}
      {item.requirement && <div className="qa-spec-text">原表要求 / 规格　{item.requirement}</div>}
      {item.source_ref && (
        <div className="qa-source-ref" title={item.source_sha256}>
          {item.source_ref}
        </div>
      )}
    </div>
  )
}
function Field({ label, children, wide }: { label: string; children: ReactNode; wide?: boolean }) {
  return (
    <label className={'qa-field' + (wide ? ' qa-wide-mobile' : '')}>
      <span>{label}</span>
      {children}
    </label>
  )
}
function Value({ label, value }: { label: string; value?: ReactNode }) {
  return (
    <Field label={label}>
      <span className="qa-value">{value || value === 0 ? value : '—'}</span>
    </Field>
  )
}
function Pages({
  total,
  page,
  size,
  onChange,
}: {
  total: number
  page: number
  size: number
  onChange: (page: number, size: number) => void
}) {
  return (
    <div className="qa-between qa-pages">
      <span className="qa-subtle">共 {total} 条</span>
      <Pagination
        size="small"
        simple={typeof window !== 'undefined' && window.innerWidth < 680}
        current={page}
        pageSize={size}
        total={total}
        showSizeChanger={total > 10 && window.innerWidth > 640}
        onChange={onChange}
      />
    </div>
  )
}
function List({ user, param, go }: Props) {
  const initial = {
    q: '',
    queue: queueNames.includes(param) ? param : '',
    status: statuses.includes(param) && !queueNames.includes(param) ? param : '',
    result: '',
    sort: 'inspected_at',
    order: 'desc',
    page: 1,
    size: 20,
  }
  const [filters, setFilters] = useState(initial)
  const [keyword, setKeyword] = useState('')
  const [records, setRecords] = useState<{ items: any[]; total: number }>({ items: [], total: 0 })
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const apply = (patch: Partial<typeof initial>) => setFilters((f) => ({ ...f, page: 1, ...patch }))
  useEffect(() => {
    let active = true
    const qs = new URLSearchParams()
    Object.entries(filters).forEach(([key, value]) => {
      if (value) qs.set(key, String(value))
    })
    setLoading(true)
    setErr('')
    api('/inspections?' + qs)
      .then((data) => {
        if (active) setRecords(data)
      })
      .catch((e) => {
        if (active) setErr(errorText(e))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [filters])
  return (
    <div className="qa-screen">
      <section className="qa-box">
        <div className="qa-between qa-heading">
          <div className="qa-row">
            {['', ...queueNames].map((queue) => (
              <Button
                type={filters.queue === queue ? 'primary' : 'text'}
                key={queue}
                onClick={() => apply({ queue, status: '', result: '' })}
              >
                {queue || '全部检验'}
              </Button>
            ))}
          </div>
          {canEnter(user) && (
            <Button type="primary" icon={<Plus size={17} />} onClick={() => go('new')}>
              新建检验
            </Button>
          )}
        </div>
        <div className="qa-filters qa-pad">
          <Input
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            onPressEnter={() => apply({ q: keyword.trim() })}
            allowClear
            onClear={() => apply({ q: '' })}
            prefix={<Search size={16} color="#8191a9" />}
            placeholder="单号、对象编号或工单"
          />
          <Select
            placeholder="单据状态"
            value={filters.status || undefined}
            allowClear
            options={opts(statuses)}
            onChange={(status) => apply({ status: status || '' })}
          />
          <Select
            placeholder="检验结论"
            value={filters.result || undefined}
            allowClear
            options={opts(['合格', '不合格', '待判定', '待补录'])}
            onChange={(result) => apply({ result: result || '' })}
          />
          <Select
            value={filters.order}
            options={[
              { label: '检验时间倒序', value: 'desc' },
              { label: '检验时间正序', value: 'asc' },
            ]}
            onChange={(order) => apply({ sort: 'inspected_at', order })}
          />
          <Button
            icon={<Search size={15} />}
            onClick={() => apply({ q: keyword.trim(), sort: 'inspected_at' })}
          >
            查询
          </Button>
          <Button
            onClick={() => {
              setFilters({ ...initial, queue: '', status: '' })
              setKeyword('')
            }}
          >
            重置
          </Button>
        </div>
        <Spin spinning={loading}>
          {err ? (
            <Alert type="error" title={err} action={<Button onClick={() => apply({})}>重试</Button>} />
          ) : !records.items.length ? (
            <div className="qa-cover">
              <Empty description="没有符合条件的检验单" />
            </div>
          ) : (
            <div className="qa-table-wrap">
              <table className="qa-table qa-responsive">
                <thead>
                  <tr>
                    {[
                      '检验单号',
                      '检验对象',
                      '检验员',
                      '单据状态',
                      '检验结论',
                      '放行状态',
                      '检验时间',
                      '操作',
                    ].map((c) => (
                      <th key={c}>{c}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {records.items.map((row) => (
                    <tr key={row.id}>
                      <td className="qa-wide-mobile">
                        <button className="qa-link qa-code" onClick={() => go('detail', String(row.id))}>
                          {row.no}
                        </button>
                        <div className="qa-subtle">{row.template_name || row.kind}</div>
                      </td>
                      <td data-label="检验对象">
                        <button className="qa-link" onClick={() => go('trace', row.code)}>
                          {row.code}
                        </button>
                      </td>
                      <td data-label="检验员">{row.inspector}</td>
                      <td data-label="单据状态">
                        <Badge text={row.status} />
                      </td>
                      <td data-label="检验结论">
                        <Badge text={row.result} />
                      </td>
                      <td data-label="放行状态">
                        <Badge text={row.release} />
                      </td>
                      <td data-label="检验时间" className="qa-nowrap qa-mono">
                        {fmt(row.inspected_at)}
                      </td>
                      <td>
                        <button className="qa-link" onClick={() => go('detail', String(row.id))}>
                          {row.status === '待复核' && canReview(user) ? '复核' : '查看'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Spin>
        {!err && (
          <Pages
            total={records.total}
            page={filters.page}
            size={filters.size}
            onChange={(page, size) => apply({ page, size })}
          />
        )}
      </section>
    </div>
  )
}

function ruleText(rule: Rule) {
  if (rule.type === 'pass') return '合格 / 不合格'
  if (rule.type === 'text') return '文本记录'
  if (rule.type === 'enum') return rule.options?.join(' / ') || '枚举'
  const hasMin = rule.min != null && rule.min !== ''
  const hasMax = rule.max != null && rule.max !== ''
  if (!hasMin && !hasMax) return '未设限值'
  if (!hasMin) return (rule.max_inclusive ? '≤ ' : '< ') + rule.max
  if (!hasMax) return (rule.min_inclusive ? '≥ ' : '> ') + rule.min
  return (rule.min_inclusive ? '[' : '(') + rule.min + ', ' + rule.max + (rule.max_inclusive ? ']' : ')')
}
function newReading(rule: Rule, sample = '1'): Reading {
  return {
    item_code: rule.code,
    sample,
    point: rule.point || '',
    condition: '',
    raw: '',
    unit: rule.unit || '',
    instrument: '',
  }
}
function freshReadings(template: Template, count: number, prior: Reading[] = []) {
  const result = [...prior]
  const present = new Map<string, Map<string, number>>()
  for (const reading of prior) {
    const samples = present.get(reading.item_code) ?? new Map<string, number>()
    samples.set(reading.sample, (samples.get(reading.sample) ?? 0) + 1)
    present.set(reading.item_code, samples)
  }
  const samples = new Set(prior.map((r) => r.sample).filter(Boolean))
  for (let n = 1; samples.size < count; n++) samples.add(String(n))
  for (const sample of samples) {
    for (const item of template.items) {
      const existing = present.get(item.code)?.get(sample) ?? 0
      for (let i = existing; i < (item.repeat || 1); i++) result.push(newReading(item, sample))
    }
  }
  return result
}
function rawProblem(rule: Rule, raw: string) {
  const value = raw?.trim()
  if (!value || value === '未测' || value === '不适用') return ''
  if (rule.type === 'number' && !/^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/.test(value))
    return '请输入数值，单位无需粘贴'
  if (rule.type === 'pass' && !['合格', '不合格'].includes(value)) return '请填写合格或不合格'
  if (rule.type === 'enum' && !rule.options.includes(value)) return '可选值为 ' + rule.options.join(' / ')
  return ''
}
function appliedValue(r: Reading, raw: string): Reading {
  if (r.raw === raw) return r
  // A previous converted number cannot be attributed to a replacement reading.
  return { ...r, raw, converted: '', basis: '', result: undefined, reason: undefined }
}
function ReadingTable({
  readings,
  template,
  editing,
  setReadings,
}: {
  readings: Reading[]
  template: Template
  editing: boolean
  setReadings: (values: Reading[]) => void
}) {
  const { message } = App.useApp()
  const [extra, setExtra] = useState<number | null>(null)
  const [batch, setBatch] = useState('')
  const [instrument, setInstrument] = useState('')
  const [condition, setCondition] = useState('')
  const [batchOpen, setBatchOpen] = useState(false)
  const [pasteOpen, setPasteOpen] = useState(false)
  const [pasteText, setPasteText] = useState('')
  const [pasteStart, setPasteStart] = useState(1)
  const [undo, setUndo] = useState<{ before: Reading[]; after: Reading[] } | null>(null)
  const table = useRef<HTMLTableElement>(null)
  const rules = new Map(template.items.map((item) => [item.code, item]))
  const row = extra === null ? undefined : readings[extra]
  const absent = editing
    ? template.items.filter((item) => !readings.some((r) => r.item_code === item.code))
    : []
  function addMissing() {
    const sample = readings[0]?.sample ?? '1'
    const additional = absent.reduce((n, item) => n + (item.repeat || 1), 0)
    if (additional + readings.length > 20000) {
      message.warning('补齐后超过单据读数限制')
      return
    }
    const extraRows = absent.flatMap((item) =>
      Array.from({ length: item.repeat || 1 }, () => newReading(item, sample))
    )
    setReadings([...readings, ...extraRows])
  }
  function change(index: number, patch: Partial<Reading>) {
    setReadings(
      readings.map((r, i) =>
        i === index
          ? {
              ...(patch.raw === undefined ? r : appliedValue(r, patch.raw)),
              ...patch,
              result: undefined,
              reason: undefined,
            }
          : r
      )
    )
  }
  function focus(index: number) {
    const cell = table.current?.querySelector<HTMLElement>('[data-raw="' + index + '"]')
    cell?.focus()
    if (cell instanceof HTMLInputElement) cell.select()
  }
  function enter(e: KeyboardEvent, index: number) {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault()
      const to = index + (e.shiftKey ? -1 : 1)
      if (to >= 0 && to < readings.length) focus(to)
      else (e.currentTarget as HTMLElement).blur()
    }
  }
  function checkPaste(text: string, index: number) {
    const cells = !text
      ? []
      : text
          .replace(/\r\n?/g, '\n')
          .replace(/\n$/, '')
          .split(/[\n\t]/)
          .map((v) => v.trim())
    if (!Number.isInteger(index) || index < 0 || index >= readings.length)
      return { cells, error: '请填写有效的起始行号' }
    if (cells.length > readings.length - index)
      return { cells, error: '粘贴内容超过剩余行数，请增加测点或检查选区' }
    for (let i = 0; i < cells.length; i++) {
      const rule = rules.get(readings[index + i].item_code)
      if (!rule) return { cells, error: '第 ' + (index + i + 1) + ' 行无对应模板项目' }
      const issue = rawProblem(rule, cells[i])
      if (issue) return { cells, error: '第 ' + (index + i + 1) + ' 行「' + rule.name + '」' + issue }
    }
    return { cells, error: '' }
  }
  const preview = checkPaste(pasteText, pasteStart - 1)
  function applyPaste(cells: string[], index: number) {
    const after = readings.map((r, i) =>
      i < index || i >= index + cells.length ? r : appliedValue(r, cells[i - index])
    )
    setUndo({ before: readings, after })
    setReadings(after)
    setPasteOpen(false)
    setPasteText('')
    message.success('已粘贴 ' + cells.length + ' 项读数')
    focus(Math.min(index + cells.length, readings.length - 1))
  }
  function openPaste(index = 0, text = '') {
    setPasteText(text)
    setPasteStart(index + 1)
    setPasteOpen(true)
  }
  function paste(e: ClipboardEvent, index: number) {
    const text = e.clipboardData.getData('text/plain')
    if (!/[\t\n\r]/.test(text)) return
    e.preventDefault()
    const { cells, error } = checkPaste(text, index)
    if (error || readings.slice(index, index + cells.length).some((r) => r.raw != null && r.raw !== '')) {
      openPaste(index, text)
    } else applyPaste(cells, index)
  }
  function addRow(index: number) {
    const next = [...readings]
    const source = readings[index]
    next.splice(index + 1, 0, {
      ...newReading(rules.get(source.item_code)!, source.sample),
      point: source.point,
      condition: source.condition,
      instrument: source.instrument,
    })
    setReadings(next)
    requestAnimationFrame(() => focus(index + 1))
  }
  return (
    <section className="qa-box qa-measure">
      <div className="qa-between qa-heading">
        <div className="qa-subtitle">
          <Gauge size={19} />
          检验读数<span className="qa-subtle">{readings.length} 条</span>
        </div>
        {editing && (
          <div className="qa-row">
            {undo?.after === readings && (
              <Button
                size="small"
                icon={<Undo2 size={14} />}
                onClick={() => {
                  setReadings(undo.before)
                  setUndo(null)
                }}
              >
                撤销粘贴
              </Button>
            )}
            <Button size="small" icon={<ClipboardPaste size={14} />} onClick={() => openPaste()}>
              批量粘贴
            </Button>
            {absent.length > 0 && (
              <Button size="small" icon={<Plus size={14} />} onClick={addMissing}>
                补齐模板项目
              </Button>
            )}
            <Button size="small" icon={<SlidersHorizontal size={14} />} onClick={() => setBatchOpen(true)}>
              批量设置
            </Button>
          </div>
        )}
      </div>
      {editing && (
        <div className="qa-fields-note">
          * 为必检项。实测值可从 Excel 按行粘贴，回车跳至下一项。修改原值将清除旧换算值，请在「更多」中补录。
        </div>
      )}
      <div className="qa-table-wrap">
        <table ref={table} className="qa-table qa-responsive">
          <thead>
            <tr>
              <th>检验项目</th>
              <th>样件号</th>
              <th>测点</th>
              <th>判断依据</th>
              <th>实测值</th>
              <th>量具编号</th>
              <th>结论</th>
              {editing && <th>操作</th>}
            </tr>
          </thead>
          <tbody>
            {readings.map((r, i) => {
              const rule = rules.get(r.item_code)
              if (!rule)
                return (
                  <tr key={i}>
                    <td colSpan={8}>
                      {r.item_code} · {r.raw} {r.unit}
                    </td>
                  </tr>
                )
              const options =
                rule.type === 'pass' ? ['合格', '不合格'] : rule.type === 'enum' ? rule.options : undefined
              const label = rule.name + ' 实测值 ' + (i + 1)
              const issue = editing ? rawProblem(rule, r.raw) : ''
              return (
                <tr key={i}>
                  <td className="qa-wide-mobile">
                    <span className="qa-code">
                      {editing && <span className="qa-row-number">{i + 1}</span>}
                      {rule.required && <span className="qa-error">* </span>}
                      {rule.name}
                    </span>
                    <div className="qa-subtle">
                      {r.item_code}
                      {rule.attachment ? ' · 需附件' : ''}
                    </div>
                    <OriginalSpec item={rule} />
                    {r.condition && <div className="qa-subtle">工况 {r.condition}</div>}
                  </td>
                  <td data-label="样件号">
                    {editing ? (
                      <Input
                        aria-label={'样件号 ' + (i + 1)}
                        value={r.sample}
                        style={{ minWidth: 58 }}
                        onChange={(e) => change(i, { sample: e.target.value })}
                      />
                    ) : (
                      r.sample
                    )}
                  </td>
                  <td data-label="测点" className="qa-small">
                    {editing ? (
                      <Input
                        aria-label={'测点 ' + (i + 1)}
                        value={r.point}
                        placeholder="位置 / 方向"
                        onChange={(e) => change(i, { point: e.target.value })}
                      />
                    ) : (
                      r.point || '—'
                    )}
                  </td>
                  <td data-label="判断依据" className="qa-limit">
                    <span className="qa-mono">
                      {ruleText(rule)} {rule.unit}
                    </span>
                    {rule.type === 'number' && <div className="qa-subtle">精度 {rule.precision} 位</div>}
                  </td>
                  <td data-label="实测值" className="qa-raw">
                    {editing ? (
                      options ? (
                        <select
                          className="qa-choice"
                          data-raw={i}
                          aria-label={label}
                          onKeyDown={(e) => enter(e, i)}
                          onPaste={(e) => paste(e, i)}
                          value={r.raw ?? ''}
                          onChange={(e) => change(i, { raw: e.target.value })}
                        >
                          <option value="">请选择</option>
                          {Array.from(new Set([...options, '未测', '不适用'])).map((v) => (
                            <option key={v} value={v}>
                              {v}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <Input
                          data-raw={i}
                          aria-invalid={!!issue}
                          status={issue ? 'error' : undefined}
                          aria-label={label}
                          inputMode={rule.type === 'number' ? 'decimal' : 'text'}
                          onKeyDown={(e) => enter(e, i)}
                          onPaste={(e) => paste(e, i)}
                          value={r.raw ?? ''}
                          placeholder={rule.unit || '输入值'}
                          onChange={(e) => change(i, { raw: e.target.value })}
                        />
                      )
                    ) : (
                      <strong className="qa-mono">
                        {r.raw === '' || r.raw == null ? '空值' : r.raw} {r.unit}
                      </strong>
                    )}
                    {issue && <span className="qa-error">{issue}</span>}
                    {r.converted != null && r.converted !== '' && (
                      <div className="qa-subtle">
                        换算 {r.converted} {r.unit} · {r.basis}
                      </div>
                    )}
                  </td>
                  <td data-label="量具编号" className="qa-small">
                    {editing ? (
                      <Input
                        aria-label={'量具编号 ' + (i + 1)}
                        value={r.instrument}
                        onChange={(e) => change(i, { instrument: e.target.value })}
                      />
                    ) : (
                      r.instrument || '—'
                    )}
                    {!editing && r.measured_at && (
                      <div className="qa-subtle">
                        {r.measurer} · {fmt(r.measured_at)}
                      </div>
                    )}
                  </td>
                  <td data-label="结论" className="qa-state">
                    <Badge text={r.result} />
                    {r.reason && (
                      <div className={r.result === '不合格' ? 'qa-error' : 'qa-subtle'}>{r.reason}</div>
                    )}
                  </td>
                  {editing && (
                    <td className="qa-nowrap">
                      <div className="qa-row">
                        <button className="qa-link" onClick={() => setExtra(i)}>
                          更多
                        </button>
                        <Button
                          type="text"
                          size="small"
                          aria-label={'增加读数 ' + (i + 1)}
                          title="增加测点或工况"
                          icon={<Plus size={16} />}
                          onClick={() => addRow(i)}
                        />
                      </div>
                    </td>
                  )}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <Modal
        title="批量粘贴实测值"
        open={pasteOpen}
        onCancel={() => {
          setPasteOpen(false)
          setPasteText('')
        }}
        okText="写入读数"
        cancelText="取消"
        okButtonProps={{ disabled: !!preview.error || !preview.cells.length }}
        onOk={() => applyPaste(preview.cells, pasteStart - 1)}
      >
        <div className="qa-dialog qa-stack">
          <Field label="起始行号">
            <Input
              type="number"
              min={1}
              max={readings.length}
              value={pasteStart || ''}
              onChange={(e) => setPasteStart(Number(e.target.value))}
            />
          </Field>
          <Field label="实测值">
            <Input.TextArea
              rows={4}
              placeholder="每行一个读数，或粘贴 Excel 选区"
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
            />
          </Field>
          <span className="qa-subtle">
            从左到右逐行写入。空单元格将清空对应读数，变更原值将清除旧换算值。
          </span>
          {preview.error ? (
            <Alert type="error" showIcon title={preview.error + '，尚未写入'} />
          ) : (
            preview.cells.length > 0 && (
              <>
                <strong>即将写入 {preview.cells.length} 格</strong>
                <div className="qa-paste-preview">
                  {preview.cells.map((value, i) => {
                    const reading = readings[pasteStart + i - 1]
                    return (
                      <div key={i}>
                        <span>
                          {pasteStart + i} · {rules.get(reading.item_code)?.name}{' '}
                          {reading.sample && ' · 样件 ' + reading.sample}
                        </span>
                        <span>
                          {reading.raw || '空值'} → {value || '空值'} {reading.unit}
                        </span>
                      </div>
                    )
                  })}
                </div>
              </>
            )
          )}
        </div>
      </Modal>
      <Modal
        title={row ? rules.get(row.item_code)?.name + ' · 读数设置' : ''}
        open={!!row}
        onCancel={() => setExtra(null)}
        footer={
          <Button type="primary" onClick={() => setExtra(null)}>
            完成
          </Button>
        }
      >
        {row && extra !== null && (
          <div className="qa-dialog qa-stack">
            {rules.get(row.item_code) && <OriginalSpec item={rules.get(row.item_code)!} />}
            <Field label="测量工况">
              <Input
                value={row.condition}
                onChange={(e) => change(extra, { condition: e.target.value })}
                placeholder="例如 空载 / 额定负载"
              />
            </Field>
            <Field label="测量时间">
              <Input
                type="datetime-local"
                value={row.measured_at ? dateInput(row.measured_at) : ''}
                onChange={(e) =>
                  change(extra, {
                    measured_at: e.target.value ? new Date(e.target.value).toISOString() : undefined,
                  })
                }
              />
            </Field>
            {rules.get(row.item_code)?.type === 'number' && (
              <div className="qa-grid">
                <Field label="换算值">
                  <Input
                    inputMode="decimal"
                    value={row.converted ?? ''}
                    onChange={(e) => change(extra, { converted: e.target.value })}
                  />
                </Field>
                <Field label="换算依据">
                  <Input value={row.basis ?? ''} onChange={(e) => change(extra, { basis: e.target.value })} />
                </Field>
              </div>
            )}
            <span>读数状态 · {row.raw || '空值'}</span>
            <div className="qa-row">
              {['未测', '不适用', ''].map((v) => (
                <Button key={v} onClick={() => change(extra, { raw: v, converted: '', basis: '' })}>
                  {v || '清空读数'}
                </Button>
              ))}
            </div>
            {readings.filter((r) => r.item_code === row.item_code).length > 1 && (
              <Popconfirm
                title="移除此条读数？"
                onConfirm={() => {
                  setReadings(readings.filter((_, i) => i !== extra))
                  setExtra(null)
                }}
              >
                <Button danger icon={<Trash2 size={15} />}>
                  移除此条读数
                </Button>
              </Popconfirm>
            )}
          </div>
        )}
      </Modal>
      <Modal
        title="批量填充空白项"
        open={batchOpen}
        okText="填充"
        cancelText="取消"
        onCancel={() => setBatchOpen(false)}
        onOk={() => {
          setReadings(
            readings.map((r) => ({
              ...r,
              sample: r.sample || batch,
              instrument: r.instrument || instrument,
              condition: r.condition || condition,
            }))
          )
          setBatchOpen(false)
        }}
      >
        <div className="qa-dialog qa-stack">
          <Field label="量具编号">
            <Input value={instrument} onChange={(e) => setInstrument(e.target.value)} />
          </Field>
          <Field label="工况">
            <Input value={condition} onChange={(e) => setCondition(e.target.value)} />
          </Field>
          <Field label="空白样件号">
            <Input value={batch} onChange={(e) => setBatch(e.target.value)} />
          </Field>
        </div>
      </Modal>
    </section>
  )
}

const emptySheet = (): RecordData => ({
  code: '',
  drawing: '',
  revision: '',
  process: '',
  device: '',
  inspected_at: dateInput(),
  details: {},
  readings: [],
})
const actionNames: Record<string, string> = {
  submit: '提交复核',
  approve: '复核',
  return: '退回',
  correct: '更正',
  void: '作废',
}
const metaNames: Record<string, string> = {
  code: '内部码',
  serial_no: '出厂编号',
  work_order: '工单',
  material: '物料码',
  model: '型号',
  supplier: '供应商',
  supplier_batch: '供方批号',
  receipt: '收货行',
  brand: '品牌',
  spec: '规格',
}
function ObjectSummary({ obj }: { obj: any }) {
  return (
    <div className="qa-grid">
      {Object.entries(metaNames).map(
        ([key, label]) =>
          obj[key] && (
            <Value
              key={key}
              label={key === 'code' && obj.kind === '轴承' ? '内部批号' : label}
              value={obj[key]}
            />
          )
      )}
    </div>
  )
}
function Sheet({ user, go, param, page, recovery }: Props & { recovery: RefObject<Recovery | null> }) {
  const { message, modal } = App.useApp()
  const [sheet, setSheet] = useState<RecordData>(emptySheet)
  const [saved, setSaved] = useState<RecordData | null>(null)
  const [obj, setObj] = useState<any>(null)
  const [code, setCode] = useState(page === 'new' ? param : '')
  const [editing, setEditing] = useState(page === 'new')
  const [matches, setMatches] = useState<Template[]>([])
  const [loading, setLoading] = useState(page === 'detail')
  const [error, setError] = useState('')
  const [files, setFiles] = useState<FileInfo[]>([])
  const [queued, setQueued] = useState<File[]>([])
  const [action, setAction] = useState('')
  const [reason, setReason] = useState('')
  const [release, setRelease] = useState('未放行')
  const [busy, setBusy] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const savingNow = useRef(false)
  const requestId = useRef<string | null>(null)
  const [conflictId, setConflictId] = useState<number>()
  const guard = useDiscardGuard(dirty || queued.length > 0, saving)
  const [showConditions, setShowConditions] = useState(false)
  const [enteredCount, setCount] = useState<number>()
  const fileInput = useRef<HTMLInputElement>(null)
  const photoInput = useRef<HTMLInputElement>(null)
  const latestRequest = useRef(0)
  const template = sheet.snapshot?.items ? sheet.snapshot : undefined
  const hdForm = hasHdSource(template)
  const showHdDetails = hdForm || hdDetails.some((key) => sheet.details[key] != null)
  const defaultCount = hdForm ? 0 : 1
  const count = enteredCount ?? defaultCount
  const lockedTemplate = !!saved?.template_id
  const isArchive = sheet.status === '仅归档'
  const isBatch = obj?.kind === '轴承' || obj?.is_batch
  const isMotor = obj?.kind === '整机'
  const base = '/inspections/'
  const editable =
    (canReview(user) || (user.role === 'inspector' && sheet.inspector_id === user.id)) &&
    ['草稿', '已退回', '仅归档'].includes(sheet.status || '')
  const documentKeys = isMotor
    ? ['测试流水号', '接线', '温度（℃）']
    : [
        ...(isBatch ? ['送检数', '抽样数'] : []),
        ...(obj?.kind === '轴承' ? ['质保书编号'] : ['测量截面', '测量方向']),
      ]
  const optionalKeys = ['控制方式', '负载', '频率（Hz）', '转矩（N·m）', '冷却条件']
  function patch(p: Partial<RecordData>) {
    setDirty(true)
    setSheet((s) => ({ ...s, ...p }))
  }
  const fail = (err: unknown) => {
    const text = errorText(err)
    setError(text)
    message.error(text)
  }
  function display(data: RecordData) {
    setConflictId(undefined)
    setDirty(false)
    setSaved(data)
    setSheet(data)
    setCode(data.code)
    setEditing(false)
    setCount(Number(data.details?.['抽样数']) || undefined)
    setShowConditions(optionalKeys.some((key) => !!data.details?.[key]))
    setMatches([])
    setError('')
  }
  async function load(id: string) {
    setLoading(true)
    setError('')
    try {
      const [data, attachments] = await Promise.all([
        api<RecordData>(base + id),
        api<FileInfo[]>(base + id + '/files'),
      ])
      display(data)
      setFiles(attachments)
      setObj(await api('/objects/by-code?code=' + encodeURIComponent(data.code)))
    } catch (e) {
      fail(e)
    } finally {
      setLoading(false)
    }
  }
  function choose(t: Template, d: RecordData) {
    const keep = d.template_id === t.id && d.readings.length > 0
    const samples = Number(d.details['抽样数']) || 1
    if (!keep && samples * t.items.reduce((n, item) => n + item.repeat, 0) > 20000) {
      setError('所选模板生成的读数超过单据上限，请核对重复次数与抽样数。')
      setSheet({ ...d, template_id: undefined, snapshot: undefined, readings: [] })
      return
    }
    setSheet({
      ...d,
      template_id: t.id,
      snapshot: t,
      readings: keep ? d.readings : freshReadings(t, samples),
    })
  }
  function switchTemplate(t: Template, d: RecordData) {
    if (d.template_id === t.id) return
    const apply = () => {
      setDirty(true)
      choose(t, d)
    }
    if (d.readings.some((r) => r.raw || r.condition || r.instrument || r.basis || r.measured_at)) {
      modal.confirm({
        title: '切换模板并清空当前读数？',
        content: '检验项目与测点将按所选模板重新生成。',
        okText: '切换模板',
        cancelText: '继续编辑',
        onOk: apply,
      })
    } else apply()
  }
  async function match(input: string, current = sheet) {
    const key = input.trim()
    if (!key) {
      message.warning('请输入对象编号')
      return
    }
    const reqId = ++latestRequest.current
    setBusy(true)
    setError('')
    setCode(key)
    try {
      const params = new URLSearchParams({
        code: key,
        process: current.process,
        revision: current.revision,
        drawing: current.drawing,
        date: current.inspected_at.slice(0, 10),
      })
      const [object, candidates] = await Promise.all([
        api('/objects/by-code?code=' + encodeURIComponent(key)),
        api<Template[]>('/templates/match?' + params),
      ])
      if (reqId !== latestRequest.current) return
      const record = {
        ...current,
        code: object.code,
        drawing: current.drawing || object.drawing || '',
        revision: current.revision || object.revision || '',
      }
      setObj(object)
      setCode(object.code)
      setMatches(candidates)
      if (candidates.length === 1) choose(candidates[0], record)
      else {
        setSheet({ ...record, template_id: undefined, snapshot: undefined, readings: [] })
        if (!candidates.length) setError('未匹配到已发布模板，请核对检验日期、图号、版次、工序和对象类别。')
      }
    } catch (e) {
      if (reqId === latestRequest.current) fail(e)
    } finally {
      if (reqId === latestRequest.current) setBusy(false)
    }
  }
  useEffect(() => {
    const pending = recovery.current
    recovery.current = null
    if (page === 'detail' && pending && String(pending.sheet.id) === param) {
      display(pending.sheet)
      setQueued(pending.queued)
      setFiles(pending.files)
      setObj(pending.obj)
      setError(pending.error)
      setLoading(false)
    } else if (page === 'detail') void load(param)
    else if (param) void match(param)
  }, [])
  function startEdit() {
    setEditing(true)
    const revised = { ...sheet, reason: sheet.status === '已退回' ? '' : sheet.reason }
    setSheet(revised)
    if (isArchive) void match(sheet.code, revised)
  }
  function cancel() {
    guard.confirm(() => {
      if (saved) {
        display(saved)
        setQueued([])
      } else go('inspections')
    })
  }
  function recheck() {
    requestId.current = null
    const revised = {
      ...emptySheet(),
      code: sheet.code,
      drawing: sheet.drawing,
      revision: sheet.revision,
      process: sheet.process,
      parent_id: sheet.id,
    }
    setSaved(null)
    setFiles([])
    setSheet(revised)
    setEditing(true)
    setCount(undefined)
    setShowConditions(false)
    void match(sheet.code, revised)
  }
  function selectFiles(input: HTMLInputElement) {
    const selected = Array.from(input.files || [])
    setQueued((q) => [...q, ...selected])
    input.value = ''
  }
  async function createDraft(payload: RecordData): Promise<RecordData> {
    requestId.current ??= newRequestId()
    // A conflict response includes the id of the existing sheet, in addition to the error text.
    // Keep the same key until the user starts a different inspection, even on a lost response.
    const body = JSON.stringify({ ...payload, client_request_id: requestId.current })
    const uncertain = '暂未收到建单确认，请保留当前页面和原内容，再次保存以找回原单。'
    let response: Response
    let data
    try {
      response = await fetch('/api/inspections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      })
      data = await response.json()
    } catch {
      throw new Error(uncertain)
    }
    if (!response.ok) {
      if (response.status === 401) window.dispatchEvent(new Event('expired'))
      if (response.status === 409 && Number.isInteger(data?.inspection_id)) setConflictId(data.inspection_id)
      if (response.status >= 500) throw new Error(uncertain)
      throw new Error(typeof data?.detail === 'string' ? data.detail : '建单失败，请核对录入内容')
    }
    if (!data?.id) throw new Error(uncertain)
    return data
  }
  async function persist(submit = false) {
    if (savingNow.current || busy) return
    if (editing && (!template || !obj || !sheet.code || sheet.code !== code.trim())) {
      fail('请先匹配对象编号和检验模板')
      return
    }
    if (editing && !sheet.inspected_at) {
      fail('请填写检验日期')
      return
    }
    if (editing && isBatch && count !== Number(sheet.details['抽样数'] || defaultCount)) {
      fail('请先点击「生成读数」确认抽样数')
      return
    }
    if (editing && template) {
      const lookup = new Map(template.items.map((r) => [r.code, r]))
      const invalid = sheet.readings.findIndex((r) => {
        const rule = lookup.get(r.item_code)
        return rule && !!rawProblem(rule, r.raw)
      })
      if (invalid >= 0) {
        const input = document.querySelector<HTMLElement>('[data-raw="' + invalid + '"]')
        input?.focus()
        input?.scrollIntoView({ block: 'center' })
        fail('请先修正第 ' + (invalid + 1) + ' 行的实测值')
        return
      }
    }
    savingNow.current = true
    setSaving(true)
    setBusy(true)
    setError('')
    setConflictId(undefined)
    // Keep the server's exact version string. Serializing a JS Date loses microseconds.
    let record = editing ? null : sheet
    let uploaded = 0
    let phase: '保存' | '上传' | '提交' = '保存'
    function detail(data: RecordData, pending?: Recovery) {
      const id = String(data.id)
      if (page === 'detail' && id === param) return false
      recovery.current = pending || null
      guard.proceed()
      go('detail', id)
      return true
    }
    try {
      if (editing) {
        const payload = {
          ...sheet,
          updated_at: saved?.updated_at,
          details: isBatch && count ? { ...sheet.details, 抽样数: String(count) } : sheet.details,
          inspected_at: new Date(sheet.inspected_at).toISOString(),
        }
        record = sheet.id
          ? await api<RecordData>(base + sheet.id, jsonBody(payload, 'PUT'))
          : await createDraft(payload)
        display(record)
        if (!sheet.id && record.replayed) {
          // The server returns the latest record, which a colleague may already have changed.
          // A replay must never implicitly upload or submit that new version.
          const attachments = await api<FileInfo[]>(base + record.id + '/files').catch(() => [])
          const error = '已找回检验单 ' + record.no + '，未重复建单。请核对当前内容，再处理附件或提交复核。'
          detail(record, { sheet: record, files: attachments, queued, obj, error })
          return
        }
      }
      if (!record?.id) throw new Error('未生成检验单号')
      const path = base + record.id
      phase = '上传'
      for (const file of queued) {
        const body = new FormData()
        const uploadId = uploadKeys.get(file) || newRequestId()
        uploadKeys.set(file, uploadId)
        body.append('upload_request_id', uploadId)
        body.append('file', file)
        await api(path + '/files', { method: 'POST', body })
        setQueued(queued.slice(++uploaded))
      }
      if (submit) {
        phase = '提交'
        record = await api<RecordData>(path + '/submit', jsonBody({ updated_at: record.updated_at }))
      }
      message.success(submit ? '已提交复核，请由另一位质量主管复核' : editing ? '草稿已保存' : '附件已上传')
      if (!detail(record)) {
        display(record)
        if (uploaded > 0)
          await api<FileInfo[]>(path + '/files')
            .then(setFiles)
            .catch(() => fail('文件已上传，暂时无法刷新列表，请刷新页面核对。'))
      }
    } catch (e) {
      if (record?.id && phase !== '保存') {
        // Never replace the version used by this operator with a concurrently changed sheet.
        const remaining = queued.slice(uploaded)
        const attachments = uploaded
          ? await api<FileInfo[]>(base + record.id + '/files').catch(() => files)
          : files
        const description =
          phase === '上传'
            ? '附件「' + remaining[0]?.name + '」上传失败，剩余 ' + remaining.length + ' 份待上传。'
            : '提交复核失败。'
        const error = '检验单 ' + record.no + ' 已保存。' + description + errorText(e)
        if (!detail(record, { sheet: record, files: attachments, queued: remaining, obj, error })) {
          setFiles(attachments)
          fail(error)
        }
      } else {
        if (!sheet.id) setDirty(true)
        fail(e)
      }
    } finally {
      savingNow.current = false
      setSaving(false)
      setBusy(false)
    }
  }
  function ask(name: string) {
    setReason('')
    setRelease('未放行')
    setAction(name)
  }
  async function transition() {
    const needsReason = action !== 'approve' || release === '拒收' || (release === '已放行' && isBatch)
    if (needsReason && !reason.trim()) {
      message.warning('请填写处理意见或原因')
      return
    }
    setBusy(true)
    setError('')
    try {
      const data = await api<RecordData>(
        base + sheet.id + '/' + action,
        jsonBody({ reason, release, updated_at: saved?.updated_at })
      )
      display(data)
      setAction('')
      message.success(actionNames[action] + '完成')
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }
  function generate() {
    if (!template) return
    if (!Number.isInteger(count) || count < 1 || count > 1000) {
      message.warning('请填写 1 至 1000 的整数')
      return
    }
    const sampleIds = new Set(sheet.readings.map((r) => r.sample).filter(Boolean))
    if (sampleIds.size > count) {
      message.warning('已有 ' + sampleIds.size + ' 个样件号，请核对后再调整抽样数。已有读数已保留。')
      return
    }
    if (count * template.items.reduce((n, r) => n + r.repeat, 0) > 5000) {
      message.warning('单次录入最多生成 5000 条读数，请分单操作')
      return
    }
    const revised = freshReadings(template, count, sheet.readings)
    patch({ readings: revised, details: { ...sheet.details, 抽样数: String(count) } })
    message.success('已按样件号补齐 ' + (revised.length - sheet.readings.length) + ' 条读数，原始记录已保留')
  }
  function matchAgain(input = code) {
    if (busy) return
    const switched = !!sheet.code && ![sheet.code, obj?.serial_no].includes(input.trim())
    const rematch = () => {
      if (switched) {
        requestId.current = null
        setConflictId(undefined)
        setObj(null)
        setMatches([])
        setCount(undefined)
        setQueued([])
        setShowConditions(false)
        const empty = { ...emptySheet(), inspected_at: sheet.inspected_at }
        setSheet(empty)
        return match(input, empty)
      }
      return match(input)
    }
    if (switched || sheet.readings.some((r) => r.raw != null && r.raw !== '')) {
      modal.confirm({
        title: switched ? '切换检验对象？' : '重新匹配检验模板？',
        content: switched
          ? '该操作将清空未保存的读数、单据信息和待上传附件。'
          : '若适用模板变更，将清空当前读数。',
        okText: '重新匹配',
        cancelText: '取消',
        onOk: rematch,
      })
    } else void rematch()
  }
  if (loading)
    return (
      <div className="qa-cover">
        <Spin />
      </div>
    )
  if (page === 'detail' && !sheet.id && !sheet.parent_id)
    return (
      <Alert
        type="error"
        title={error || '无法打开检验单'}
        action={<Button onClick={() => load(param)}>重试</Button>}
      />
    )
  if (editing && !canEnter(user)) return <Alert type="warning" title="当前账号仅可查看检验单" />
  const own = sheet.status === '待复核' && [sheet.inspector_id, sheet.submitted_by].includes(user.id)
  const canUpload = editing || editable
  const showMatch = editing && !lockedTemplate
  const deviceName = isMotor ? '试验台' : obj?.kind === '转轴' ? '机床' : '设备编号'
  const detailInput = (name: string) => (
    <Field key={name} label={name}>
      {name === '抽样数' ? (
        <div style={{ display: 'flex', gap: 6 }}>
          <Input
            disabled={busy}
            type="number"
            min={1}
            max={1000}
            value={count || ''}
            onChange={(e) => {
              setDirty(true)
              setCount(Number(e.target.value))
            }}
            onPressEnter={generate}
          />
          <Button onClick={generate}>生成读数</Button>
        </div>
      ) : (
        <Input
          disabled={busy}
          value={sheet.details[name] ?? ''}
          onChange={(e) => patch({ details: { ...sheet.details, [name]: e.target.value } })}
        />
      )}
    </Field>
  )
  const fieldInput = (key: 'drawing' | 'revision' | 'process' | 'device', label: string) => (
    <Field label={label}>
      <Input
        value={sheet[key] || ''}
        disabled={busy || (lockedTemplate && key !== 'device')}
        onChange={(e) => patch({ [key]: e.target.value })}
      />
    </Field>
  )
  const editableFields = (
    <div className="qa-grid">
      <Field label="检验日期" wide>
        <Input
          type="datetime-local"
          disabled={lockedTemplate || busy}
          value={dateInput(sheet.inspected_at)}
          onChange={(e) => patch({ inspected_at: e.target.value })}
        />
      </Field>
      {fieldInput('drawing', '图号')}
      {fieldInput('revision', '图纸版次')}
      {fieldInput('process', '工序')}
      {fieldInput('device', deviceName)}
    </div>
  )
  return (
    <div className="qa-screen">
      <div className="qa-between qa-no-print">
        <div className="qa-row">
          <Button type="text" icon={<ArrowLeft size={17} />} onClick={() => go('inspections')}>
            检验中心
          </Button>
          {sheet.no && <span className="qa-code">{sheet.no}</span>}
          {sheet.parent_id && <Tag color="purple">复检</Tag>}
          {sheet.status && <Badge text={sheet.status} />}
          {!editing && (
            <>
              <Badge text={sheet.result} />
              <Badge text={sheet.release} />
            </>
          )}
        </div>
        {!editing && (
          <div className="qa-row">
            <Button icon={<Printer size={15} />} onClick={() => window.print()}>
              打印
            </Button>
            <Button onClick={() => go('trace', sheet.code)}>查看追溯</Button>
            {editable && (
              <Button disabled={busy} icon={<Pencil size={16} />} onClick={startEdit}>
                {isArchive ? '补录检验' : '编辑'}
              </Button>
            )}
            {canEnter(user) && sheet.status === '已审核' && (
              <Button type="primary" icon={<RefreshCw size={16} />} onClick={recheck}>
                发起复检
              </Button>
            )}
          </div>
        )}
      </div>
      <div className="qa-print">
        <CodeLabel value={sheet.code} print />
        <h2>
          {template?.name || '历史归档'} · {sheet.no}
        </h2>
        <p>
          状态 {sheet.status}　结论 {sheet.result}　放行状态 {sheet.release}
        </p>
      </div>
      {!!error && (
        <Alert
          className="qa-sheet-error"
          showIcon
          type={error.startsWith('已找回检验单') ? 'info' : 'error'}
          title={error}
          closable
          onClose={() => setError('')}
          action={
            conflictId ? (
              <Button size="small" href={'#/detail/' + conflictId} target="_blank" rel="noopener noreferrer">
                查看原单
              </Button>
            ) : sheet.id && !editing && queued.length > 0 && canUpload ? (
              <Button size="small" disabled={busy} onClick={() => persist(false)}>
                {error.startsWith('已找回检验单') ? '上传剩余附件' : '重试上传'}
              </Button>
            ) : sheet.id && /修改|刷新|锁定|状态/.test(error) ? (
              <Button size="small" onClick={() => guard.confirm(() => load(String(sheet.id)))}>
                加载最新版本
              </Button>
            ) : undefined
          }
        />
      )}
      {!editing && !!sheet.issues?.length && (
        <Alert
          showIcon
          type={sheet.result === '不合格' ? 'error' : 'warning'}
          title={sheet.issues.join('　')}
        />
      )}
      {editing && (
        <section className="qa-box qa-pad qa-stack" inert={busy}>
          <div className="qa-between">
            <div className="qa-subtitle">
              <ClipboardList size={19} />
              {sheet.parent_id ? '复检对象' : '检验对象'}
            </div>
            <span className="qa-subtle">检验员　{sheet.inspector || user.name}</span>
          </div>
          {showMatch && (
            <div className="qa-filters">
              <Input
                value={code}
                allowClear
                disabled={busy || !!sheet.id || !!sheet.parent_id}
                autoFocus={!code}
                prefix={<Search size={16} color="#8191a9" />}
                placeholder="输入或扫描内部码 / 出厂编号"
                onChange={(e) => {
                  setDirty(true)
                  setCode(e.target.value)
                }}
                onPressEnter={() => matchAgain()}
              />
              {!sheet.id && !sheet.parent_id && <Scan onCode={(value) => matchAgain(value)} />}
              <Button type="primary" onClick={() => matchAgain()} loading={busy}>
                {obj ? '重新匹配' : '匹配模板'}
              </Button>
              {matches.length > 1 && (
                <Select
                  aria-label="选择检验模板"
                  placeholder="请选择匹配的模板"
                  style={{ minWidth: 200 }}
                  options={matches.map((t) => ({
                    label: t.name + ' V' + t.version + ' · #' + t.id,
                    value: t.id,
                  }))}
                  value={sheet.template_id}
                  onChange={(id) =>
                    switchTemplate(
                      matches.find((t) => t.id === id)!,
                      sheet
                    )
                  }
                />
              )}
            </div>
          )}
          {obj && <ObjectSummary obj={obj} />}
          {editableFields}
          {matches.length > 1 && !template && (
            <Alert type="warning" showIcon title="匹配到多份同等优先级模板，请明确选择本次使用的版本" />
          )}
          {template && (
            <div className="qa-row">
              <Tag color="blue">
                {template.name} · V{template.version}
              </Tag>
              <span className="qa-subtle">
                {lockedTemplate ? '已固化建单版本' : '生效日 ' + template.effective}　{template.items.length}{' '}
                个检验项目
              </span>
            </div>
          )}
          {obj && (
            <div className="qa-grid">
              {documentKeys.map(detailInput)}
              {detailInput('备注')}
            </div>
          )}
          {obj && showHdDetails && (
            <div className="qa-hd-details">
              <div className="qa-row">
                <strong>原表补充信息</strong>
                <span className="qa-subtle">选填。送货数量与送检数分别记录，质量水平仅作文字记录。</span>
              </div>
              <div className="qa-grid">{hdDetails.map(detailInput)}</div>
            </div>
          )}
          {isMotor && (
            <>
              <Checkbox checked={showConditions} onChange={(e) => setShowConditions(e.target.checked)}>
                直驱及负载试验条件
              </Checkbox>
              {showConditions && <div className="qa-grid">{optionalKeys.map(detailInput)}</div>}
            </>
          )}
          {(sheet.parent_id || sheet.status === '已退回') && (
            <Field label={sheet.status === '已退回' ? '修改原因 *' : '返工 / 复检原因 *'}>
              <Input
                disabled={busy}
                value={sheet.reason || ''}
                onChange={(e) => patch({ reason: e.target.value })}
              />
            </Field>
          )}
          {isBatch && (
            <Alert
              type="info"
              title="仅记录抽样件实测值，批次接收另由质量主管确认。修改抽样数后，请点击生成读数。"
            />
          )}
        </section>
      )}
      {!editing && (
        <section className="qa-box qa-pad qa-stack">
          <div className="qa-between">
            <div className="qa-subtitle">
              <ClipboardList size={19} />
              {template?.name || '历史原件归档'} {template && <Tag color="blue">V{template.version}</Tag>}
            </div>
            <span className="qa-subtle">{fmt(sheet.inspected_at)}</span>
          </div>
          {obj && <ObjectSummary obj={obj} />}
          <div className="qa-grid">
            <Value label="图号 / 版次" value={[sheet.drawing, sheet.revision].filter(Boolean).join(' / ')} />
            <Value label="工序" value={sheet.process} />
            <Value label={deviceName} value={sheet.device} />
            <Value label="检验员" value={sheet.inspector} />
            <Value label="复核人" value={sheet.reviewer} />
            {sheet.submitted_at && <Value label="提交时间" value={fmt(sheet.submitted_at)} />}
            {sheet.reviewed_at && <Value label="复核时间" value={fmt(sheet.reviewed_at)} />}
            {Object.entries(sheet.details || {})
              .filter(([k, v]) => v != null && v !== '' && !hdDetails.includes(k))
              .map(([k, v]) => (
                <Value key={k} label={k} value={String(v)} />
              ))}
            {sheet.reason && <Value label="原因" value={sheet.reason} />}
            {sheet.review_reason && <Value label="处理意见" value={sheet.review_reason} />}
          </div>
          {showHdDetails && (
            <div className="qa-hd-details">
              <strong>原表补充信息</strong>
              <div className="qa-grid">
                {hdDetails.map((name) => (
                  <Value key={name} label={name} value={sheet.details[name]} />
                ))}
              </div>
            </div>
          )}
          {isBatch && (
            <Alert type="info" title="本单实测数据仅适用于所列样件，批次是否接收以复核意见及放行状态为准。" />
          )}
          {isArchive && <Alert type="warning" title="仅归档 · 待补录，尚无检验判定" />}
        </section>
      )}
      {!editing && !!sheet.id && <IncidentLinks inspectionId={sheet.id} user={user} go={go} />}
      {template && (
        <div inert={busy}>
          <ReadingTable
            readings={sheet.readings}
            template={template}
            editing={editing}
            setReadings={(readings) => patch({ readings })}
          />
        </div>
      )}
      {!editing && !!sheet.linked?.length && (
        <section className="qa-box qa-pad qa-stack">
          <div className="qa-subtitle">
            <RefreshCw size={16} />
            初检及复检记录
          </div>
          {sheet.linked.map((r) => (
            <div className="qa-row" key={r.id}>
              <button className="qa-link" onClick={() => go('detail', String(r.id))}>
                {r.no}
              </button>
              <span>{r.parent_id ? '复检' : '初检'}</span>
              <Badge text={r.status} />
              <Badge text={r.result} />
              <span>{r.reason}</span>
            </div>
          ))}
        </section>
      )}
      <section className="qa-box qa-pad">
        <div className="qa-between">
          <div className="qa-subtitle">
            <Paperclip size={18} />
            原始附件<span className="qa-subtle">{files.length} 份</span>
          </div>
          {canUpload && (
            <div className="qa-row qa-no-print">
              <input
                ref={photoInput}
                type="file"
                accept="image/*"
                capture="environment"
                hidden
                onChange={(e) => selectFiles(e.currentTarget)}
              />
              <input
                ref={fileInput}
                type="file"
                multiple
                hidden
                onChange={(e) => selectFiles(e.currentTarget)}
              />
              <Button icon={<Camera size={16} />} disabled={busy} onClick={() => photoInput.current?.click()}>
                拍照
              </Button>
              <Button icon={<Upload size={16} />} disabled={busy} onClick={() => fileInput.current?.click()}>
                选择文件
              </Button>
              {!editing && queued.length > 0 && (
                <Button loading={busy} type="primary" onClick={() => persist(false)}>
                  上传附件
                </Button>
              )}
            </div>
          )}
        </div>
        {canUpload && (
          <div className="qa-subtle qa-no-print" style={{ marginTop: 8 }}>
            支持照片、PDF、Excel 和 CSV。{editing ? '附件将随检验单保存。' : '选好文件后点击上传附件。'}
          </div>
        )}
        {files.length + queued.length > 0 ? (
          <div className="qa-files">
            {files.map((f) => (
              <div className="qa-file" key={f.id}>
                {f.previewable && /\.(png|jpe?g|webp)$/i.test(f.name) ? (
                  <img
                    className="qa-thumb"
                    alt=""
                    loading="lazy"
                    src={'/api/files/' + f.id + '?thumb=true'}
                  />
                ) : (
                  <FileText size={22} color="#526882" />
                )}
                <div>
                  <div>{f.name}</div>
                  <div className="qa-subtle" title={f.sha256}>
                    {sizeText(f.size)} · {f.uploader} · {fmt(f.created_at)} · SHA-256 {f.sha256?.slice(0, 12)}
                    …
                  </div>
                </div>
                <div className="qa-row qa-no-print">
                  {f.previewable && (
                    <Button
                      aria-label={'预览 ' + f.name}
                      title="预览"
                      icon={<Eye size={16} />}
                      target="_blank"
                      rel="noopener noreferrer"
                      href={'/api/files/' + f.id + '?preview=true'}
                    />
                  )}
                  <Button
                    aria-label={'下载 ' + f.name}
                    title="下载"
                    icon={<Download size={16} />}
                    href={'/api/files/' + f.id}
                    download={f.name}
                  />
                </div>
              </div>
            ))}
            {queued.map((f, i) => (
              <div className="qa-file" key={i}>
                <Paperclip size={18} />
                <div>
                  {f.name}
                  <div className="qa-subtle">{sizeText(f.size)} · 待上传</div>
                </div>
                <Button
                  aria-label="移除待上传文件"
                  icon={<X size={16} />}
                  disabled={busy}
                  onClick={() => setQueued(queued.filter((_, n) => n !== i))}
                />
              </div>
            ))}
          </div>
        ) : (
          !canUpload && (
            <div className="qa-subtle" style={{ marginTop: 12 }}>
              无可查看的附件
            </div>
          )
        )}
      </section>
      {editing ? (
        <section className="qa-box qa-between qa-footer qa-no-print">
          <span className="qa-subtle">
            {sheet.readings.filter((r) => r.raw != null && r.raw !== '').length} / {sheet.readings.length}{' '}
            已填写
            {dirty && <span className="qa-unsaved"> · 未保存</span>}
          </span>
          <div className="qa-actions">
            <Button disabled={busy} onClick={cancel}>
              取消
            </Button>
            <Button icon={<Save size={16} />} disabled={!template || busy} onClick={() => persist()}>
              保存草稿
            </Button>
            <Button
              type="primary"
              icon={<Send size={15} />}
              disabled={!template}
              loading={busy}
              onClick={() => persist(true)}
            >
              提交复核
            </Button>
          </div>
        </section>
      ) : (
        <div className="qa-between qa-no-print">
          <div className="qa-row">
            {canReview(user) && sheet.status !== '已作废' && (
              <Button danger disabled={busy} onClick={() => ask('void')}>
                作废
              </Button>
            )}
            {canReview(user) && sheet.status === '已审核' && (
              <Button disabled={busy} onClick={() => ask('correct')}>
                更正
              </Button>
            )}
          </div>
          <div className="qa-actions">
            {editable && sheet.status === '草稿' && (
              <Button type="primary" icon={<Send size={16} />} loading={busy} onClick={() => persist(true)}>
                提交复核
              </Button>
            )}
            {sheet.status === '待复核' && (own || !canReview(user)) && (
              <span className="qa-subtle">待另一位质量主管复核</span>
            )}
            {canReview(user) && !own && sheet.status === '待复核' && (
              <>
                <Button icon={<RotateCcw size={16} />} onClick={() => ask('return')}>
                  退回
                </Button>
                <Button type="primary" icon={<Check size={16} />} onClick={() => ask('approve')}>
                  复核
                </Button>
              </>
            )}
          </div>
        </div>
      )}
      <Modal
        open={!!action}
        title={actionNames[action] + '检验单 · ' + sheet.no}
        onCancel={() => setAction('')}
        confirmLoading={busy}
        onOk={transition}
        okText={'确认' + actionNames[action]}
        cancelText="取消"
        okButtonProps={{ danger: action === 'void' }}
      >
        <div className="qa-dialog qa-stack">
          <div className="qa-row">
            检验结论 <Badge text={sheet.result} />
          </div>
          {action === 'correct' && (
            <Alert type="warning" title="更正将退回检验单并取消原放行状态，修改后需重新提交复核。" />
          )}
          {action === 'approve' && (
            <>
              <Field label={isBatch ? '批次接收与放行' : '放行状态'}>
                <Select
                  value={release}
                  options={opts(sheet.result === '合格' ? ['未放行', '已放行', '拒收'] : ['未放行', '拒收'])}
                  onChange={setRelease}
                />
              </Field>
              {sheet.result !== '合格' && (
                <Alert type="warning" title="本单未判定为合格，可复核留档，不能放行。" />
              )}
              {isBatch && <Alert type="info" title="请独立复核抽样规则及接收依据，明确填写批次处理意见。" />}
            </>
          )}
          <Input.TextArea
            rows={3}
            placeholder="填写处理意见或原因"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </div>
      </Modal>
    </div>
  )
}

export default function Inspection(props: Props) {
  const recovery = useRef<Recovery | null>(null)
  const key = props.page + '/' + props.param
  if (props.page === 'inspections') return <List key={key} {...props} />
  if (props.page === 'templates') return <Templates key={key} {...props} />
  return <Sheet key={key} {...props} recovery={recovery} />
}

function blankItem(hdForm = false): Rule {
  return {
    code: '',
    name: '',
    type: hdForm ? 'text' : 'number',
    unit: '',
    precision: 3,
    point: '',
    min: null,
    max: null,
    min_inclusive: true,
    max_inclusive: true,
    required: !hdForm,
    repeat: 1,
    attachment: false,
    options: [],
  }
}
function blankTemplate(): Template {
  return {
    name: '',
    kind: '',
    drawing: '',
    revision: '',
    process: '',
    material: '',
    effective: today(),
    status: '草稿',
    items: [blankItem()],
  }
}
const ruleTypes = { number: '数值', pass: '合格与否', enum: '枚举', text: '文本' }
const matchLabels = {
  name: '模板名称 *',
  kind: '对象类别 *',
  material: '物料码',
  drawing: '图号',
  revision: '图纸版次',
  process: '工序',
  effective: '生效日期 *',
}
function Templates({ user }: Props) {
  const { message } = App.useApp()
  const [templates, setTemplates] = useState<Template[]>([])
  const [draft, setDraft] = useState<Template | null>(null)
  const [busy, setBusy] = useState(false)
  const [modified, setModified] = useState(false)
  const guard = useDiscardGuard(modified, busy && !!draft)
  const [err, setErr] = useState('')
  const [text, setText] = useState('')
  const [status, setStatus] = useState('')
  const [ascending, setAscending] = useState(false)
  const [page, setPage] = useState(1)
  const [size, setSize] = useState(12)
  const canChange = canReview(user)
  const filtered = templates.filter(
    (t) =>
      (!status || status === t.status) &&
      [t.name, t.kind, t.material, t.drawing, t.revision, t.process].some((s) =>
        (s || '').toLowerCase().includes(text.trim().toLowerCase())
      )
  )
  if (ascending) filtered.reverse()
  const locked = draft?.status !== '草稿' || !canChange
  const hdForm = hasHdSource(draft)
  const fetchAll = async () => {
    setBusy(true)
    setErr('')
    try {
      setTemplates(await api<Template[]>('/templates'))
    } catch (e) {
      setErr(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => {
    void fetchAll()
  }, [])
  function revise(patch: Partial<Template>) {
    setModified(true)
    setDraft((d) => (d ? { ...d, ...patch } : d))
  }
  function update(index: number, patch: Partial<Rule>) {
    revise({ items: draft!.items.map((r, i) => (index === i ? { ...r, ...patch } : r)) })
  }
  function move(index: number, offset: number) {
    const items = [...draft!.items]
    items.splice(index + offset, 0, ...items.splice(index, 1))
    revise({ items })
  }
  function open(data: Template | null) {
    setModified(false)
    setDraft(data)
    setErr('')
    window.scrollTo({ top: 0 })
  }
  async function save() {
    if (!draft) return
    if (!draft.effective) {
      message.warning('请选择生效日期')
      return
    }
    setBusy(true)
    setErr('')
    try {
      await api<Template>(
        draft.id ? '/templates/' + draft.id : '/templates',
        jsonBody({ ...draft, updated_at: draft.updated_at }, draft.id ? 'PUT' : 'POST')
      )
      message.success('已保存模板草稿')
      open(null)
      setPage(1)
      setStatus('')
      setText('')
      setAscending(false)
      await fetchAll()
    } catch (e) {
      setErr(errorText(e))
      message.error(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  async function change(t: Template, action: 'copy' | 'publish' | 'disable') {
    setBusy(true)
    setErr('')
    try {
      const updated = await api<Template>(
        '/templates/' + t.id + '/' + action,
        jsonBody({ updated_at: t.updated_at })
      )
      message.success(
        action === 'copy' ? '已生成新版本草稿' : action === 'publish' ? '已发布模板' : '已停用模板'
      )
      open(action === 'copy' ? updated : null)
      setStatus('')
      setText('')
      setPage(1)
      setAscending(false)
      await fetchAll()
    } catch (e) {
      setErr(errorText(e))
      message.error(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  function operations(t: Template) {
    return (
      <div className="qa-row">
        {!draft && (
          <Button
            size="small"
            icon={t.status === '草稿' && canChange ? <Pencil size={14} /> : <Eye size={14} />}
            onClick={() => open(t)}
          >
            {t.status === '草稿' && canChange ? '编辑' : '查看'}
          </Button>
        )}
        {canChange && (
          <Button size="small" icon={<Copy size={14} />} disabled={busy} onClick={() => change(t, 'copy')}>
            复制新版
          </Button>
        )}
        {canChange && t.status === '草稿' && (
          <Popconfirm
            title="确认发布此版本？"
            description="发布后无法直接修改，已建单据保留原始版本。"
            onConfirm={() => change(t, 'publish')}
          >
            <Button size="small" type="primary" disabled={busy}>
              发布
            </Button>
          </Popconfirm>
        )}
        {canChange && t.status === '已发布' && (
          <Popconfirm
            title="确认停用此版本？"
            description="停用后新单将不再匹配该版本。"
            onConfirm={() => change(t, 'disable')}
          >
            <Button size="small" danger disabled={busy}>
              停用
            </Button>
          </Popconfirm>
        )}
      </div>
    )
  }
  const showError = err && <Alert type="error" showIcon title={err} closable onClose={() => setErr('')} />
  if (!draft)
    return (
      <div className="qa-screen">
        <section className="qa-box qa-pad qa-between">
          <div className="qa-filters">
            <Input
              value={text}
              allowClear
              placeholder="模板名称、类别、图号或物料"
              prefix={<Search size={16} />}
              onChange={(e) => {
                setText(e.target.value)
                setPage(1)
              }}
            />
            <Select
              allowClear
              placeholder="模板状态"
              value={status || undefined}
              options={opts(['草稿', '已发布', '已停用'])}
              onChange={(s) => {
                setStatus(s || '')
                setPage(1)
              }}
            />
            <Select
              value={ascending ? 'asc' : 'desc'}
              options={[
                { label: '最新创建优先', value: 'desc' },
                { label: '最早创建优先', value: 'asc' },
              ]}
              onChange={(s) => {
                setAscending(s === 'asc')
                setPage(1)
              }}
            />
          </div>
          {canChange && (
            <div className="qa-actions">
              <HdTemplatePicker
                onChoose={(selected) =>
                  open({ ...selected, id: undefined, version: undefined, status: '草稿' })
                }
              />
              <Button type="primary" icon={<Plus size={16} />} onClick={() => open(blankTemplate())}>
                新建模板
              </Button>
            </div>
          )}
        </section>
        {showError}
        <Spin spinning={busy}>
          {filtered.length ? (
            <div className="qa-templates">
              {filtered.slice((page - 1) * size, page * size).map((t) => (
                <section key={t.id} className="qa-box qa-pad qa-template">
                  <div className="qa-between">
                    <span className="qa-subtitle">
                      <FileText size={17} />
                      {t.name}
                    </span>
                    <Badge text={t.status} />
                  </div>
                  <div>
                    <div className="qa-row">
                      <Tag color="blue">V{t.version}</Tag>
                      {t.kind} · {t.items.length} 项 · {t.items.filter((i) => i.required).length} 项必检
                    </div>
                    <div className="qa-subtle" style={{ marginTop: 7 }}>
                      适用范围　
                      {[t.material, t.drawing, t.revision, t.process].filter(Boolean).join(' / ') ||
                        '该类别全部对象'}
                    </div>
                    <div className="qa-subtle">生效日期　{t.effective}</div>
                  </div>
                  {operations(t)}
                </section>
              ))}
            </div>
          ) : (
            <div className="qa-box qa-cover">
              <Empty description="没有符合条件的检验模板" />
            </div>
          )}
        </Spin>
        <div className="qa-box">
          <Pages
            total={filtered.length}
            page={page}
            size={size}
            onChange={(p, s) => {
              setPage(p)
              setSize(s)
            }}
          />
        </div>
      </div>
    )
  return (
    <div className="qa-screen">
      <div className="qa-between">
        <div className="qa-row">
          <Button icon={<ArrowLeft size={16} />} onClick={() => guard.confirm(() => open(null))}>
            模板列表
          </Button>
          <strong>{draft.id ? draft.name + ' · V' + draft.version : '新建检验模板'}</strong>
          <Badge text={draft.status} />
        </div>
        {locked && operations(draft)}
      </div>
      {showError}
      {hdForm && !locked && (
        <Alert
          type="info"
          showIcon
          title="HD/JL-ZL-02 部件检验表"
          description="请按有效图纸核对原表要求、控制级别与测点。原表文字仅供参照，数值限值需单独配置。保存为草稿后，可在模板列表中发布。"
        />
      )}
      <section className="qa-box qa-pad qa-stack">
        <span className="qa-subtitle">
          <SlidersHorizontal size={18} />
          匹配条件
        </span>
        <div className="qa-grid">
          {(Object.keys(matchLabels) as (keyof typeof matchLabels)[]).map((key) =>
            locked ? (
              <Value key={key} label={matchLabels[key].replace(' *', '')} value={draft[key]} />
            ) : (
              <Field label={matchLabels[key]} key={key} wide={key === 'name'}>
                <Input
                  type={key === 'effective' ? 'date' : 'text'}
                  value={draft[key] || ''}
                  placeholder={
                    key === 'kind' ? '如 转轴、定子、型式试验' : key === 'name' ? '填写模板名称' : '留空不限'
                  }
                  onChange={(e) => revise({ [key]: e.target.value })}
                />
              </Field>
            )
          )}
        </div>
        {!locked && (
          <span className="qa-subtle">
            对象类别须与基础资料一致。新增项目可指定测点、测量次数和附件要求，未配置数值限值将保留待判定。
          </span>
        )}
      </section>
      <section className="qa-box">
        <div className="qa-between qa-heading">
          <span className="qa-subtitle">
            <ClipboardList size={18} />
            检验项目 <span className="qa-subtle">{draft.items.length} 项</span>
          </span>
          {!locked && (
            <Button
              icon={<Plus size={16} />}
              onClick={() => revise({ items: [...draft.items, blankItem(hdForm)] })}
            >
              添加项目
            </Button>
          )}
        </div>
        {locked ? (
          <div className="qa-table-wrap">
            <table className="qa-table qa-responsive">
              <thead>
                <tr>
                  {['项目名称', '类型', '测点', '判据', '精度', '重复次数', '要求'].map((v) => (
                    <th key={v}>{v}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {draft.items.map((item) => (
                  <tr key={item.code}>
                    <td className="qa-wide-mobile qa-code">
                      {item.name}
                      <div className="qa-subtle">{item.code}</div>
                      <OriginalSpec item={item} />
                    </td>
                    <td data-label="类型">{ruleTypes[item.type]}</td>
                    <td data-label="测点">{item.point || '—'}</td>
                    <td data-label="判据">
                      {ruleText(item)} {item.unit}
                    </td>
                    <td data-label="精度">{item.type === 'number' ? item.precision + ' 位' : '—'}</td>
                    <td data-label="重复次数">{item.repeat}</td>
                    <td data-label="要求">
                      {item.required ? '必检' : '选检'}
                      {item.attachment ? ' · 需附件' : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="qa-pad">
            {draft.items.map((item, i) => (
              <div className="qa-template-rule" key={i}>
                <div className="qa-between">
                  <div className="qa-row">
                    <strong>项目 {i + 1}</strong>
                    {item.source_ref && (
                      <span className="qa-source-ref" title={item.source_sha256}>
                        原表引用　{item.source_ref}
                      </span>
                    )}
                  </div>
                  <div className="qa-actions">
                    <Button
                      icon={<ChevronUp size={15} />}
                      title="上移"
                      aria-label="上移"
                      disabled={i === 0}
                      onClick={() => move(i, -1)}
                    />
                    <Button
                      icon={<ChevronDown size={15} />}
                      title="下移"
                      aria-label="下移"
                      disabled={i === draft.items.length - 1}
                      onClick={() => move(i, 1)}
                    />
                    <Button
                      icon={<Copy size={15} />}
                      title="复制项目"
                      aria-label="复制项目"
                      onClick={() =>
                        revise({
                          items: [
                            ...draft.items.slice(0, i + 1),
                            { ...item, code: '' },
                            ...draft.items.slice(i + 1),
                          ],
                        })
                      }
                    />
                    <Popconfirm
                      title="移除当前项目？"
                      onConfirm={() => revise({ items: draft.items.filter((_, n) => n !== i) })}
                    >
                      <Button icon={<Trash2 size={15} />} danger title="移除" aria-label="移除" />
                    </Popconfirm>
                  </div>
                </div>
                <div className="qa-grid">
                  <Field label="项目码 *">
                    <Input value={item.code} onChange={(e) => update(i, { code: e.target.value })} />
                  </Field>
                  <Field label="项目名称 *">
                    <Input value={item.name} onChange={(e) => update(i, { name: e.target.value })} />
                  </Field>
                  <Field label="类型">
                    <Select
                      value={item.type}
                      options={Object.entries(ruleTypes).map(([value, label]) => ({ value, label }))}
                      onChange={(type) => update(i, { type })}
                    />
                  </Field>
                  <Field label="测点">
                    <Input value={item.point} onChange={(e) => update(i, { point: e.target.value })} />
                  </Field>
                  <Field label="重复次数">
                    <Input
                      type="number"
                      min={1}
                      max={1000}
                      value={item.repeat || ''}
                      onChange={(e) => update(i, { repeat: Number(e.target.value) })}
                    />
                  </Field>
                </div>
                {(hdForm || item.source_ref || item.requirement || item.control_class) && (
                  <div className="qa-spec-editor">
                    <Field label="原表要求 / 规格">
                      <Input.TextArea
                        value={item.requirement || ''}
                        maxLength={2000}
                        autoSize={{ minRows: 1, maxRows: 6 }}
                        placeholder="按原表或有效图纸填写"
                        onChange={(e) => update(i, { requirement: e.target.value })}
                      />
                    </Field>
                    <Field label="控制级别">
                      <Select
                        allowClear
                        placeholder="未填写"
                        value={item.control_class || undefined}
                        options={opts(['A', 'B', 'C'])}
                        onChange={(value) => update(i, { control_class: value || '' })}
                      />
                    </Field>
                  </div>
                )}
                {item.type === 'number' && (
                  <div className="qa-grid">
                    <Field label="单位">
                      <Input value={item.unit} onChange={(e) => update(i, { unit: e.target.value })} />
                    </Field>
                    <Field label="小数位数">
                      <Input
                        type="number"
                        min={0}
                        max={20}
                        value={item.precision}
                        onChange={(e) => update(i, { precision: Number(e.target.value) })}
                      />
                    </Field>
                    <div className="qa-stack">
                      <Field label="下限">
                        <Input
                          inputMode="decimal"
                          placeholder="不限"
                          value={item.min ?? ''}
                          onChange={(e) => update(i, { min: e.target.value || null })}
                        />
                      </Field>
                      <Checkbox
                        checked={item.min_inclusive}
                        onChange={(e) => update(i, { min_inclusive: e.target.checked })}
                      >
                        包含下限
                      </Checkbox>
                    </div>
                    <div className="qa-stack">
                      <Field label="上限">
                        <Input
                          inputMode="decimal"
                          placeholder="不限"
                          value={item.max ?? ''}
                          onChange={(e) => update(i, { max: e.target.value || null })}
                        />
                      </Field>
                      <Checkbox
                        checked={item.max_inclusive}
                        onChange={(e) => update(i, { max_inclusive: e.target.checked })}
                      >
                        包含上限
                      </Checkbox>
                    </div>
                  </div>
                )}
                {item.type === 'enum' && (
                  <Field label="枚举选项">
                    <Select
                      mode="tags"
                      value={item.options}
                      placeholder="输入后按回车添加"
                      tokenSeparators={[',', '，']}
                      onChange={(options) => update(i, { options })}
                    />
                  </Field>
                )}
                <div className="qa-row">
                  <Checkbox
                    checked={item.required}
                    onChange={(e) => update(i, { required: e.target.checked })}
                  >
                    必检
                  </Checkbox>
                  <Checkbox
                    checked={item.attachment}
                    onChange={(e) => update(i, { attachment: e.target.checked })}
                  >
                    要求附件
                  </Checkbox>
                </div>
              </div>
            ))}
            <Button
              block
              style={{ marginTop: 14 }}
              type="dashed"
              icon={<Plus size={16} />}
              onClick={() => revise({ items: [...draft.items, blankItem(hdForm)] })}
            >
              添加检验项目
            </Button>
          </div>
        )}
      </section>
      {!locked && (
        <section className="qa-box qa-footer qa-actions">
          <Button onClick={() => guard.confirm(() => open(null))}>取消</Button>
          <Button type="primary" loading={busy} icon={<Save size={16} />} onClick={save}>
            保存模板草稿
          </Button>
        </section>
      )}
    </div>
  )
}
