import { useEffect, useRef, useState } from 'react'
import { Alert, App, Button, Form, Input, Segmented, Select } from 'antd'
import {
  Camera,
  CheckCircle2,
  ClipboardPenLine,
  FileText,
  ImagePlus,
  Link2,
  Paperclip,
  Search,
  Send,
  Trash2,
  Upload,
} from 'lucide-react'
import { api, dateTime, type Props } from './api'
import Scan from './Scan'
import './incident-report.css'

type Association = {
  id: number
  no?: string
  code: string
  kind: string
  template_name?: string
  work_order?: string
  serial_no?: string
}
type IncidentFields = {
  title: string
  severity: string
  category: string
  description: string
  location?: string
  quantity?: string
  occurred_at: string
  containment?: string
}

const categories = ['来料', '加工', '装配', '试验', '设备', '工艺', '其他']
const localTime = () => dateTime(new Date()).replace(' ', 'T')
const shanghaiTime = (v: string) => v + (v.length === 16 ? ':00' : '') + '+08:00'
const errorText = (e: unknown) => (e instanceof Error ? e.message : '操作失败，请重试')
const totalSize = (files: File[]) => files.reduce((sum, file) => sum + file.size, 0)
const fileSize = (size: number) =>
  size >= 1048576 ? (size / 1048576).toFixed(1) + ' MB' : Math.ceil(size / 1024) + ' KB'
const initialFields = () => ({ occurred_at: localTime(), severity: '一般', category: '其他' })

function requestId() {
  // Web Crypto also exposes getRandomValues on HTTP intranet origins.
  if (crypto.randomUUID) return crypto.randomUUID()
  const b = crypto.getRandomValues(new Uint8Array(16))
  b[6] = (b[6] & 15) | 64
  b[8] = (b[8] & 63) | 128
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join('-')
}

function useLeaveGuard(dirty: boolean, sending: boolean) {
  const { modal, message } = App.useApp()
  const allow = useRef(false)
  const prompting = useRef(false)
  useEffect(() => {
    if (!dirty && !sending) return
    function unload(e: BeforeUnloadEvent) {
      if (allow.current) return
      e.preventDefault()
      e.returnValue = ''
    }
    function leave(e: Event) {
      if (allow.current) return
      e.preventDefault()
      if (sending) {
        message.info('正在提交异常，请稍候')
        return
      }
      if (prompting.current) return
      prompting.current = true
      const resume = (e as CustomEvent<() => void>).detail
      modal.confirm({
        title: '放弃未提交的异常？',
        content: '离开后，本次填写的内容和已选附件将丢失。',
        okText: '放弃并离开',
        cancelText: '继续填写',
        okButtonProps: { danger: true },
        onOk: () => {
          allow.current = true
          resume()
        },
        afterClose: () => {
          prompting.current = false
        },
      })
    }
    window.addEventListener('beforeunload', unload)
    window.addEventListener('qms-before-leave', leave)
    return () => {
      window.removeEventListener('beforeunload', unload)
      window.removeEventListener('qms-before-leave', leave)
    }
  }, [dirty, sending, message, modal])
  return allow
}

function AttachmentIcon({ file }: { file: File }) {
  const [src, setSrc] = useState('')
  useEffect(() => {
    if (!/\.(png|jpe?g|webp)$/i.test(file.name)) return
    const url = URL.createObjectURL(file)
    setSrc(url)
    return () => URL.revokeObjectURL(url)
  }, [file])
  return src ? <img alt="" src={src} onError={() => setSrc('')} /> : <FileText size={20} />
}

function Evidence({
  files,
  onChange,
  disabled,
}: {
  files: File[]
  onChange: (next: File[]) => void
  disabled: boolean
}) {
  const [error, setError] = useState('')
  const camera = useRef<HTMLInputElement>(null)
  const album = useRef<HTMLInputElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const full = files.length >= 4 || disabled
  function add(input: HTMLInputElement) {
    const added = Array.from(input.files || [])
    input.value = ''
    if (!added.length) return
    const next = [...files, ...added]
    if (next.length > 4) return setError('本次选择未添加。每条异常最多可上传 4 个附件。')
    if (totalSize(next) > 20 * 1024 * 1024) return setError('本次选择未添加。附件总大小需在 20 MB 以内。')
    if (added.some((file) => !file.size)) return setError('本次选择含空文件，请重新选择。')
    setError('')
    onChange(next)
  }
  return (
    <section className="card ir-card">
      <div className="between">
        <h3>
          <Paperclip size={18} />
          现场附件
        </h3>
        <span className="ir-hint">
          {files.length} / 4 个 · {fileSize(totalSize(files))}
        </span>
      </div>
      <div className="ir-tools">
        <input
          ref={camera}
          aria-label="现场拍照"
          type="file"
          hidden
          accept="image/*"
          capture="environment"
          onChange={(e) => add(e.target)}
        />
        <input
          ref={album}
          aria-label="选择相册照片"
          type="file"
          hidden
          accept="image/*"
          multiple
          onChange={(e) => add(e.target)}
        />
        <input
          ref={picker}
          aria-label="选择现场文件"
          type="file"
          hidden
          multiple
          onChange={(e) => add(e.target)}
        />
        <Button disabled={full} icon={<Camera size={16} />} onClick={() => camera.current?.click()}>
          拍照
        </Button>
        <Button disabled={full} icon={<ImagePlus size={16} />} onClick={() => album.current?.click()}>
          相册
        </Button>
        <Button disabled={full} icon={<Upload size={16} />} onClick={() => picker.current?.click()}>
          选文件
        </Button>
      </div>
      <p className="ir-hint">支持 JPG、PNG、WebP、PDF、XLSX、CSV 等文件，合计不超过 20 MB。</p>
      {error && <Alert type="error" title={error} showIcon />}
      {files.map((file, i) => (
        <div className="ir-file" key={i + '-' + file.name + '-' + file.lastModified}>
          <span className="ir-thumb">
            <AttachmentIcon file={file} />
          </span>
          <div>
            {file.name}
            <small>{fileSize(file.size)}</small>
          </div>
          <Button
            type="text"
            aria-label={'移除 ' + file.name}
            icon={<Trash2 size={16} />}
            onClick={() => {
              setError('')
              onChange(files.filter((_, j) => i !== j))
            }}
          />
        </div>
      ))}
    </section>
  )
}

function ReportForm({ user, param, go }: Pick<Props, 'user' | 'param' | 'go'>) {
  const { message } = App.useApp()
  const [clientId] = useState(requestId)
  const [defaults] = useState(initialFields)
  const [dirty, setDirty] = useState(false)
  const [files, setFiles] = useState<File[]>([])
  const [sending, setSending] = useState(false)
  const [failure, setFailure] = useState('')
  const lock = useRef(false)
  const allowLeave = useLeaveGuard(dirty, sending)
  const [linked, setLinked] = useState<Association | null>(null)
  const [lookupKind, setLookupKind] = useState(param.startsWith('inspection-') ? '检验单' : '对象')
  const [query, setQuery] = useState('')
  const [manualOrder, setOrder] = useState('')
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState('')
  const [matches, setMatches] = useState<Association[]>([])
  const [unresolved, setUnresolved] = useState(false)
  const linkSection = useRef<HTMLElement>(null)
  // Once an object is selected, even a blank work order belongs to that object.
  const fixedOrder = linked ? (linked.work_order ?? '') : user.scope || undefined
  const changed = () => {
    setDirty(true)
    setFailure('')
  }

  function resetSearch(value: string) {
    setQuery(value)
    setSearchError('')
    setMatches([])
    setUnresolved(!!value.trim())
  }
  async function lookup(value: string, id?: number) {
    const term = value.trim()
    if (!term && !id) return
    setSearching(true)
    setUnresolved(true)
    setSearchError('')
    setMatches([])
    try {
      if (!id && lookupKind === '检验单') {
        const { items, total } = await api<{ items: Association[]; total: number }>(
          '/inspections?size=8&q=' + encodeURIComponent(term)
        )
        const exact = items.find((row) => row.no?.toLowerCase() === term.toLowerCase())
        if (!exact) {
          setMatches(items)
          if (!items.length) setSearchError('未找到检验单，请核对单号或清空查询。')
          else if (total > items.length) setSearchError('仅显示前 8 条，可输入完整单号缩小范围。')
          return
        }
        id = exact.id
      }
      const row = await api<Association>(
        id ? '/inspections/' + id : '/objects/by-code?code=' + encodeURIComponent(term)
      )
      if (!row?.code) throw new Error('未能读取关联对象，请重试。')
      setLinked(row)
      resetSearch('')
    } catch (e) {
      setSearchError(errorText(e))
    } finally {
      setSearching(false)
    }
  }
  useEffect(() => {
    // The form is keyed by route so a new report always has its own request ID.
    if (/^inspection-\d+$/.test(param)) void lookup('', Number(param.slice(11)))
    else if (param.startsWith('object-')) {
      const code = param.slice(7)
      setQuery(code)
      void lookup(code)
    }
  }, [param])
  async function submit(values: IncidentFields) {
    if (lock.current || searching) return
    if (unresolved) {
      linkSection.current?.scrollIntoView({ block: 'center' })
      setSearchError('请先确认关联，或清空查询后提交。')
      return
    }
    lock.current = true
    setSending(true)
    setFailure('')
    try {
      const body = new FormData()
      body.append(
        'data',
        JSON.stringify({
          ...values,
          title: values.title.trim(),
          description: values.description.trim(),
          location: values.location?.trim() || '',
          containment: values.containment?.trim() || '',
          occurred_at: shanghaiTime(values.occurred_at),
          quantity: values.quantity?.trim() ? Number(values.quantity) : null,
          client_request_id: clientId,
          code: linked?.code || '',
          work_order: fixedOrder ?? manualOrder.trim(),
          inspection_id: linked?.no ? linked.id : null,
        })
      )
      for (const file of files) body.append('files', file)
      const result = await api<{ id: number; no: string; replayed: boolean }>('/incidents/report', {
        method: 'POST',
        body,
      })
      if (!result?.id) throw new Error('未收到异常单号，请重试。')
      allowLeave.current = true
      message.success((result.replayed ? '已找回异常单 · ' : '异常已提交 · ') + result.no)
      go('incidents', String(result.id))
    } catch (e) {
      setFailure(errorText(e))
      setSending(false)
      lock.current = false
    }
  }

  return (
    <Form<IncidentFields>
      className="ir-report"
      name="incident"
      layout="vertical"
      initialValues={defaults}
      onValuesChange={changed}
      onFinish={submit}
      disabled={sending}
      noValidate
      scrollToFirstError={{ focus: true, block: 'center' }}
    >
      <div className="ir-grid">
        <section className="card ir-card">
          <div className="between">
            <h3>
              <ClipboardPenLine size={19} />
              异常信息
            </h3>
            <span className="ir-hint">上报人　{user.name}</span>
          </div>
          <Form.Item
            label="异常标题"
            name="title"
            rules={[{ required: true, whitespace: true, message: '请输入异常标题' }]}
          >
            <Input maxLength={100} showCount placeholder="简述异常现象，如转轴表面有划痕" />
          </Form.Item>
          <div className="ir-fields">
            <Form.Item label="异常类别" name="category">
              <Select options={categories.map((value) => ({ value, label: value }))} />
            </Form.Item>
            <Form.Item label="严重程度" name="severity">
              <Segmented
                block
                options={['一般', '严重', '紧急'].map((value) => ({
                  value,
                  label: (
                    <span className="ir-severity" data-level={value}>
                      {value}
                    </span>
                  ),
                }))}
              />
            </Form.Item>
          </div>
          <Form.Item
            label="异常描述"
            name="description"
            rules={[{ required: true, whitespace: true, message: '请填写现场观察到的异常情况' }]}
          >
            <Input.TextArea
              maxLength={3000}
              showCount
              autoSize={{ minRows: 4, maxRows: 10 }}
              placeholder="记录发现过程、异常表现和影响范围"
            />
          </Form.Item>
          <div className="ir-fields">
            <Form.Item
              name="occurred_at"
              label="发生时间（北京时间）"
              rules={[
                { required: true, message: '请选择发生时间' },
                {
                  validator: (_, v) =>
                    !v || Date.parse(shanghaiTime(v)) <= Date.now()
                      ? Promise.resolve()
                      : Promise.reject(new Error('发生时间不能晚于当前时间')),
                },
              ]}
            >
              <Input type="datetime-local" />
            </Form.Item>
            <Form.Item name="location" label="现场位置">
              <Input maxLength={120} placeholder="车间、工位或设备编号" />
            </Form.Item>
          </div>
          <Form.Item
            name="quantity"
            label="影响数量"
            rules={[
              {
                validator: (_, value) =>
                  !value?.trim() || (/^\d+$/.test(value.trim()) && Number(value) <= 2147483647)
                    ? Promise.resolve()
                    : Promise.reject(new Error('请填写 0 至 2147483647 之间的整数')),
              },
            ]}
          >
            <Input inputMode="numeric" placeholder="未知可留空" />
          </Form.Item>
          <Form.Item name="containment" label="临时措施">
            <Input.TextArea
              maxLength={2000}
              showCount
              autoSize={{ minRows: 2, maxRows: 8 }}
              placeholder="填写现场已采取的措施，如隔离、停机或标识"
            />
          </Form.Item>
        </section>
        <div className="stack">
          <section className="card ir-card" ref={linkSection}>
            <div className="between">
              <h3>
                <Link2 size={18} />
                关联信息
              </h3>
              {linked ? (
                <Button
                  type="link"
                  size="small"
                  onClick={() => {
                    changed()
                    setLinked(null)
                    resetSearch('')
                  }}
                >
                  解除关联
                </Button>
              ) : (
                <span className="ir-hint">选填</span>
              )}
            </div>
            {linked ? (
              <div className="ir-linked">
                <strong>
                  <CheckCircle2 size={16} />
                  {linked.kind} · {linked.code}
                </strong>
                {linked.serial_no && <span>出厂编号　{linked.serial_no}</span>}
                {linked.no && <span>检验单　{linked.no}</span>}
                {linked.template_name && <span>{linked.template_name}</span>}
              </div>
            ) : (
              <>
                <p className="ir-hint">没有对象编号或检验单时，可直接提交。</p>
                <Segmented
                  block
                  value={lookupKind}
                  options={['对象', '检验单']}
                  disabled={searching || sending}
                  onChange={(value) => {
                    setLookupKind(String(value))
                    resetSearch('')
                  }}
                />
                <div className="ir-search">
                  <Input
                    aria-label={lookupKind === '对象' ? '对象编号' : '检验单号'}
                    allowClear
                    value={query}
                    disabled={searching || sending}
                    placeholder={lookupKind === '对象' ? '输入或扫描对象编号' : '输入检验单号'}
                    onChange={(e) => {
                      changed()
                      resetSearch(e.target.value)
                    }}
                    onPressEnter={(e) => {
                      e.preventDefault()
                      void lookup(query)
                    }}
                  />
                  {lookupKind === '对象' && !searching && !sending && (
                    <Scan
                      onCode={(code) => {
                        changed()
                        setQuery(code)
                        void lookup(code)
                      }}
                    />
                  )}
                  <Button
                    aria-label="查询关联"
                    icon={<Search size={16} />}
                    loading={searching}
                    disabled={!query.trim() || sending}
                    onClick={() => lookup(query)}
                  >
                    查询
                  </Button>
                </div>
                {searchError && (
                  <div className="ir-error" role="alert">
                    {searchError}
                  </div>
                )}
                {!!matches.length && (
                  <div className="ir-options">
                    {matches.map((item) => (
                      <button
                        type="button"
                        key={item.id}
                        onClick={() => {
                          changed()
                          void lookup('', item.id)
                        }}
                      >
                        <strong>{item.no}</strong>
                        <span>
                          {item.code} · {item.template_name}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
                {unresolved && !searching && (
                  <Button size="small" type="link" onClick={() => resetSearch('')}>
                    清空查询，暂不关联
                  </Button>
                )}
              </>
            )}
            <div className="ir-order">
              <label htmlFor="ir-order">工单编号</label>
              <Input
                id="ir-order"
                value={fixedOrder ?? manualOrder}
                readOnly={fixedOrder !== undefined}
                maxLength={128}
                placeholder={linked ? '该对象暂无工单' : '可单独填写工单'}
                onChange={(e) => {
                  changed()
                  setOrder(e.target.value)
                }}
              />
            </div>
          </section>
          <Evidence
            files={files}
            onChange={(next) => {
              changed()
              setFiles(next)
            }}
            disabled={sending}
          />
        </div>
      </div>
      <div className="card ir-actions">
        {failure && (
          <Alert type="error" showIcon title={failure} description="填写内容和附件已保留，可核对后重试。" />
        )}
        <div className="toolbar">
          <Button onClick={() => go('incidents')}>取消</Button>
          <Button
            type="primary"
            htmlType="submit"
            icon={<Send size={16} />}
            loading={sending}
            disabled={searching}
          >
            提交异常
          </Button>
        </div>
      </div>
    </Form>
  )
}

export default function IncidentReport({ user, param, go }: Props) {
  if (!['admin', 'supervisor', 'inspector', 'assembler'].includes(user.role)) {
    return (
      <Alert
        type="warning"
        showIcon
        title="当前账号无权提交异常"
        action={<Button onClick={() => go('incidents')}>返回列表</Button>}
      />
    )
  }
  return <ReportForm key={param} user={user} param={param} go={go} />
}
