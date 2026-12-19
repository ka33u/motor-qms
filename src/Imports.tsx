import { useEffect, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { Alert, App, Button, Empty, Input, Pagination, Select, Spin, Tabs, Tag } from 'antd'
import {
  Archive,
  ArrowLeft,
  ChevronDown,
  CircleCheck,
  Download,
  FileSpreadsheet,
  FileText,
  History,
  ListFilter,
  Paperclip,
  RotateCw,
  UploadCloud,
  X,
} from 'lucide-react'
import { api, dateTime, type Props } from './api'
import { Scan } from './Scan'
import './imports.css'

type Mapping = Record<string, string>
type PreviewRow = {
  line: number
  state: string
  errors: { field: string; reason: string }[]
  code?: string
  run?: string
  raw?: string
  item?: string
  unit?: string
  key?: string
  template?: string
  no?: string
  result?: string
}
type Preview = {
  headers: string[]
  labels: Mapping
  required: string[]
  mapping: Mapping
  total: number
  errors: number
  created: number
  duplicates: number
  parser_version: string
  token: string
  rows: PreviewRow[]
}
type ImportResult = {
  created: number
  duplicates: number
  batch_no?: string
  records: { id: number; no: string; code: string }[]
}
type Batch = {
  id: number
  kind: string
  file_id: number
  name: string
  parser_version: string
  batch_no: string
  created_at: string
  uploader: string
  record_count: number
  line_count: number
}
type BatchLine = {
  id: number
  row_no: number
  source: string
  device_run: string
  line_key: string
  code: string
  no: string
  duplicate: boolean
  status: string
  work_order: string
}

const samples = ['转轴加工检验', '轴承来料检验', '整机出厂试验', '模拟试验台导出']
const errorMessage = (err: unknown) => (err instanceof Error ? err.message : '请求失败，请重试')
const formatSize = (file: File) =>
  file.size < 1048576 ? Math.ceil(file.size / 1024) + ' KB' : (file.size / 1048576).toFixed(1) + ' MB'

function FilePicker({
  value,
  choose,
  busy,
  archive = false,
}: {
  value?: File
  choose: (file?: File) => void
  busy: boolean
  archive?: boolean
}) {
  const picker = useRef<HTMLInputElement>(null)
  const [dragging, drag] = useState(false)
  const title = archive ? '选择归档原件' : '选择 Excel 或 CSV 文件'
  return (
    <div
      className={'im-picker' + (dragging ? ' is-over' : '')}
      onDragOver={(e) => {
        e.preventDefault()
        drag(true)
      }}
      onDragLeave={() => drag(false)}
      onDrop={(e) => {
        e.preventDefault()
        drag(false)
        if (!busy && e.dataTransfer.files.length) choose(e.dataTransfer.files[0])
      }}
    >
      <input
        hidden
        aria-label={title}
        type="file"
        ref={picker}
        accept={archive ? '.pdf,.jpg,.jpeg,.png,.webp,.xlsx,.csv,.txt,.dat' : '.xlsx,.csv'}
        onChange={(e) => {
          if (e.target.files?.length) choose(e.target.files[0])
          e.target.value = ''
        }}
      />
      {value ? (
        <div className="im-line">
          <Paperclip size={18} />
          <div className="im-filename">
            <strong>{value.name}</strong>
            <span className="im-note">{formatSize(value)}</span>
          </div>
          <Button
            aria-label="移除文件"
            type="text"
            icon={<X size={18} />}
            disabled={busy}
            onClick={() => choose()}
          />
        </div>
      ) : (
        <button className="im-upload" disabled={busy} type="button" onClick={() => picker.current?.click()}>
          <UploadCloud size={34} strokeWidth={1.7} />
          <strong>{title}</strong>
          <span className="im-note">
            {archive
              ? '照片、扫描件、PDF 或原始表格，最大 20 MB'
              : '支持拖放 · 单个文件不超过 10 MB、10,000 行'}
          </span>
        </button>
      )}
    </div>
  )
}

function PagedTable<T>({
  headers,
  rows,
  render,
}: {
  headers: string[]
  rows: T[]
  render: (item: T) => ReactNode[]
}) {
  const [page, setPage] = useState(1)
  const pageSize = 12
  const current = Math.max(1, Math.min(page, Math.ceil(rows.length / pageSize)))
  return (
    <div className="im-table-wrap">
      <table className="im-table">
        <thead>
          <tr>
            {headers.map((h) => (
              <th key={h}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.slice((current - 1) * pageSize, current * pageSize).map((row, i) => (
            <tr key={i}>
              {render(row).map((cell, j) => (
                <td key={j} data-label={headers[j]}>
                  {cell || '—'}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length > pageSize && (
        <Pagination
          align="end"
          current={current}
          pageSize={pageSize}
          onChange={setPage}
          total={rows.length}
          showSizeChanger={false}
          size="small"
          responsive
        />
      )}
    </div>
  )
}

function UploadSheet({ go }: Props) {
  const { message } = App.useApp()
  const [file, setFile] = useState<File>()
  const [mapping, setMapping] = useState<Mapping>({})
  const [template, setTemplate] = useState<number>()
  const [templates, setTemplates] = useState<{ value: number; label: string }[]>([])
  const [preview, setPreview] = useState<Preview>()
  const [result, setResult] = useState<ImportResult>()
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [dirty, setDirty] = useState(false)
  const [expanded, expand] = useState(false)
  const [errorsOnly, filter] = useState(false)
  useEffect(() => {
    api('/templates?status=' + encodeURIComponent('已发布'))
      .then((list: any[]) =>
        setTemplates(list.map((t) => ({ value: t.id, label: t.name + ' V' + t.version })))
      )
      .catch((err) => message.error(errorMessage(err)))
  }, [message])

  function form(file: File, map: Mapping) {
    const form = new FormData()
    form.append('file', file)
    form.append('mapping', JSON.stringify(map))
    if (template) form.append('template_id', String(template))
    return form
  }

  async function validate(f: File, map: Mapping) {
    setBusy('preview')
    setError('')
    try {
      const p = await api<Preview>('/imports/preview', { method: 'POST', body: form(f, map) })
      setMapping(p.mapping)
      setPreview(p)
      setDirty(false)
      expand(p.rows.some((row) => row.line === 1))
      filter(p.errors > 0)
    } catch (err) {
      setError(errorMessage(err))
      setDirty(true)
    } finally {
      setBusy('')
    }
  }

  function choose(f?: File) {
    setPreview(undefined)
    setResult(undefined)
    setFile(f)
    setMapping({})
    setError('')
    setDirty(false)
    if (f) validate(f, {})
  }

  async function confirm() {
    if (!file || !preview?.token || dirty) return
    setBusy('confirm')
    setError('')
    try {
      const body = form(file, mapping)
      body.append('token', preview.token)
      setResult(await api<ImportResult>('/imports/confirm', { method: 'POST', body }))
    } catch (err) {
      setError(errorMessage(err))
      setDirty(true)
    } finally {
      setBusy('')
    }
  }

  async function download() {
    if (!file) return
    setBusy('errors')
    try {
      const response = await fetch('/api/imports/errors', { method: 'POST', body: form(file, mapping) })
      if (!response.ok) throw new Error('错误报告暂时不可用，请重新校验')
      const a = document.createElement('a')
      a.href = URL.createObjectURL(await response.blob())
      a.download = '导入错误明细.csv'
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 2000)
    } catch (err) {
      message.error(errorMessage(err))
    } finally {
      setBusy('')
    }
  }

  if (result)
    return (
      <section className="card stack">
        <div className="im-between">
          <h3>
            <CircleCheck size={19} />
            已处理 {result.records.length} 张检验单
          </h3>
          <Button
            onClick={() => {
              choose()
              setTemplate(undefined)
            }}
          >
            继续导入
          </Button>
        </div>
        <Alert
          type="success"
          showIcon
          title={
            result.created
              ? '已新增 ' +
                result.created +
                ' 张草稿，跳过 ' +
                result.duplicates +
                ' 张重复单据。请核对后提交复核。'
              : '所有记录均已存在，未重复写入。'
          }
          description={result.batch_no && '导入批次 ' + result.batch_no}
        />
        <PagedTable
          headers={['对象编号', '检验单号', '操作']}
          rows={result.records}
          render={(r) => [
            r.code,
            r.no,
            <Button type="link" onClick={() => go('detail', String(r.id))}>
              查看检验单
            </Button>,
          ]}
        />
      </section>
    )

  return (
    <>
      <div className={file ? 'im-single' : 'im-start'}>
        <section className="card stack">
          <div className="im-between">
            <h3>
              <FileSpreadsheet size={19} />
              检验数据
            </h3>
            <Select
              className="im-template"
              aria-label="匹配模板"
              placeholder="自动匹配检验模板"
              value={template}
              onChange={(v) => {
                setTemplate(v)
                if (file) setDirty(true)
              }}
              options={templates}
              allowClear
              disabled={!!busy}
            />
          </div>
          <FilePicker value={file} choose={choose} busy={!!busy} />
          {!file && (
            <div className="im-note">
              一行填写一个项目。同一来源、设备流水和对象的读数归入同一张检验单。业务行标识在每个流水内必须唯一，复检请使用新流水并填写原单号与原因。
            </div>
          )}
          {error && <Alert type="error" showIcon title={error} />}
          {busy === 'preview' && (
            <div className="im-line">
              <Spin size="small" />
              正在校验原表与适用模板…
            </div>
          )}
          {preview && (
            <>
              <div className="im-between">
                <Button type="text" onClick={() => expand(!expanded)} icon={<ListFilter size={16} />}>
                  调整列映射 <ChevronDown size={15} style={{ transform: expanded ? 'rotate(180deg)' : '' }} />
                </Button>
                <span className="im-note">
                  {preview.headers.length} 列 · {preview.parser_version}
                </span>
              </div>
              {expanded && (
                <div className="im-fields">
                  {Object.entries(preview.labels).map(([k, title]) => (
                    <div className="im-field" key={k}>
                      <span>
                        {title}
                        {preview.required.includes(k) && <em> *</em>}
                      </span>
                      <Select
                        aria-label={title}
                        disabled={!!busy}
                        value={mapping[k] || undefined}
                        placeholder="未映射"
                        allowClear
                        status={preview.required.includes(k) && !mapping[k] ? 'error' : undefined}
                        options={preview.headers.map((h) => ({ label: h, value: h }))}
                        onChange={(v) => {
                          setMapping({ ...mapping, [k]: v || '' })
                          setDirty(true)
                        }}
                      />
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
          {file && dirty && (
            <div className="im-between">
              <span className="im-note">请重新校验后确认导入。</span>
              <Button
                icon={<RotateCw size={15} />}
                type="primary"
                disabled={!!busy}
                onClick={() => validate(file, mapping)}
              >
                重新校验
              </Button>
            </div>
          )}
        </section>
        {!file && (
          <section className="card stack">
            <h3>
              <Download size={18} />
              下载样表
            </h3>
            <div>
              {samples.map((label, i) => (
                <a className="im-example" key={i} href={'/api/imports/examples/' + (i + 1)} download>
                  <FileSpreadsheet size={17} />
                  <span>{label}</span>
                  <small>{i === 3 ? 'CSV' : 'XLSX'}</small>
                  <Download size={15} />
                </a>
              ))}
            </div>
          </section>
        )}
      </div>

      {preview && !dirty && (
        <section className="card stack">
          <div className="im-between">
            <h3>
              预览校验 <span className="im-note">共 {preview.total} 行</span>
            </h3>
            <div className="im-line">
              <Tag color="blue">待新增 {preview.created} 单</Tag>
              <Tag>重复 {preview.duplicates} 单</Tag>
              {!!preview.errors && <Tag color="red">错误 {preview.errors} 项</Tag>}
            </div>
          </div>
          {!!preview.errors && (
            <>
              <Alert type="warning" showIcon title="整表尚未写入，请修正错误或冲突后重新校验。" />
              <div className="im-between">
                <Button size="small" onClick={() => filter(!errorsOnly)}>
                  {errorsOnly ? '显示全部行' : '仅看错误行'}
                </Button>
                <Button icon={<Download size={15} />} loading={busy === 'errors'} onClick={download}>
                  下载错误行
                </Button>
              </div>
            </>
          )}
          <PagedTable
            key={String(errorsOnly)}
            headers={[
              '行号',
              '对象编号',
              '设备流水 / 行标识',
              '项目代码',
              '实测值',
              '校验',
              '匹配模板 / 错误原因',
            ]}
            rows={errorsOnly ? preview.rows.filter((r) => r.errors.length) : preview.rows}
            render={(r) => [
              r.line,
              r.code,
              r.run && r.run + ' / ' + r.key,
              r.item,
              r.raw && r.raw + ' ' + (r.unit || ''),
              <Tag color={r.errors.length ? 'red' : r.state === '新增' ? 'blue' : 'default'}>{r.state}</Tag>,
              r.errors.length ? (
                <div className="im-error">
                  {r.errors.map((e, i) => (
                    <div key={i}>
                      <strong>{e.field}</strong> · {e.reason}
                    </div>
                  ))}
                </div>
              ) : (
                r.no || r.template
              ),
            ]}
          />
          <div className="im-between">
            <span className="im-note">确认后保存草稿与原表，重复记录会自动跳过。</span>
            <div className="im-line">
              <Button disabled={!!busy} onClick={() => choose()}>
                取消导入
              </Button>
              <Button
                type="primary"
                loading={busy === 'confirm'}
                disabled={!preview.token || !!busy}
                onClick={confirm}
              >
                {preview.created ? '确认导入' : '确认并查看'}
              </Button>
            </div>
          </div>
        </section>
      )}
    </>
  )
}

function ArchiveOriginal({ go }: Props) {
  const { message } = App.useApp()
  const [busy, setBusy] = useState(false)
  const [file, setFile] = useState<File>()
  const [code, setCode] = useState('')
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (!file) return message.warning('请先选择需要归档的原件')
    setBusy(true)
    const body = new FormData(e.currentTarget)
    body.append('file', file)
    try {
      const data = await api('/imports/archive', { method: 'POST', body })
      message.success(data.duplicate ? '此原件已归档，已打开原记录' : '已保存原件，待补录')
      go('detail', String(data.id))
    } catch (err) {
      message.error(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <form onSubmit={submit} className="card stack">
      <div className="im-between">
        <h3>
          <Archive size={19} />
          历史原件归档
        </h3>
        <Tag color="gold">仅归档 / 待补录</Tag>
      </div>
      <div className="im-note">
        用于保存历史纸质记录的照片或扫描件，不自动判定合格或放行。含多台设备的检验表请使用批量导入。
      </div>
      <div className="im-fields im-archive-fields">
        <label className="im-field">
          <span>对象编号</span>
          <div className="im-line">
            <Input
              name="code"
              required
              maxLength={128}
              placeholder="内部码或出厂编号"
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
            <Scan onCode={setCode} />
          </div>
        </label>
        <label className="im-field">
          <span>检验日期</span>
          <Input name="date" type="date" required />
        </label>
        <label className="im-field">
          <span>检验类型</span>
          <Input name="type" required maxLength={120} placeholder="例如 出厂试验" />
        </label>
        <label className="im-field">
          <span>原件来源</span>
          <Input name="source" required maxLength={120} placeholder="例如 档案室 3 号柜" />
        </label>
      </div>
      <FilePicker archive value={file} choose={setFile} busy={busy} />
      <div className="im-right">
        <Button type="primary" htmlType="submit" loading={busy} icon={<Archive size={16} />}>
          保存归档
        </Button>
      </div>
    </form>
  )
}

function ImportHistory({ go }: Props) {
  const [batches, setBatches] = useState<Batch[]>([])
  const [page, setPage] = useState(1)
  const [more, setMore] = useState(false)
  const [selected, select] = useState<Batch>()
  const [lines, setLines] = useState<BatchLine[]>([])
  const [loading, load] = useState(true)
  const [error, setError] = useState('')
  const [refresh, retry] = useState(0)
  useEffect(() => {
    let alive = true
    load(true)
    setError('')
    api(selected ? '/imports/' + selected.id : '/imports?page=' + page)
      .then((data) => {
        if (!alive) return
        if (selected) setLines(data)
        else {
          setBatches(data.items)
          setMore(data.more)
        }
      })
      .catch((err) => {
        if (alive) setError(errorMessage(err))
      })
      .finally(() => {
        if (alive) load(false)
      })
    return () => {
      alive = false
    }
  }, [page, selected, refresh])
  return (
    <section className="card stack">
      <div className="im-between">
        {selected ? (
          <Button icon={<ArrowLeft size={16} />} onClick={() => select(undefined)}>
            返回批次
          </Button>
        ) : (
          <h3>
            <History size={19} />
            导入与归档记录
          </h3>
        )}
        {selected ? (
          <a className="im-line" href={'/api/files/' + selected.file_id} download>
            <Download size={16} />
            下载原件
          </a>
        ) : (
          <Button icon={<RotateCw size={15} />} onClick={() => retry(refresh + 1)}>
            刷新
          </Button>
        )}
      </div>
      {loading ? (
        <Spin />
      ) : error ? (
        <Alert type="error" title={error} />
      ) : selected ? (
        <>
          <div className="im-note">
            {selected.batch_no} · {selected.name} · {selected.parser_version}
          </div>
          <PagedTable
            key={selected.id}
            headers={['行号', '来源系统', '设备流水', '业务行标识', '对象编号', '工单', '检验单号', '状态']}
            rows={lines}
            render={(l) => [
              selected.kind === '历史归档' ? '—' : l.row_no,
              l.source,
              l.device_run,
              l.line_key,
              l.code,
              l.work_order,
              <button className="im-link" onClick={() => go('detail', String(l.id))}>
                {l.no}
              </button>,
              l.status,
            ]}
          />
        </>
      ) : batches.length ? (
        <div className="stack">
          <div className="im-table-wrap">
            <table className="im-table">
              <thead>
                <tr>
                  {['导入批次', '类型', '原始文件', '单据数', '经办人', '导入时间'].map((label) => (
                    <th key={label}>{label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {batches.map((b) => (
                  <tr key={b.id}>
                    <td data-label="导入批次">
                      <button className="im-link" onClick={() => select(b)}>
                        {b.batch_no}
                      </button>
                    </td>
                    <td data-label="类型">
                      <Tag color={b.kind === '历史归档' ? 'gold' : 'blue'}>{b.kind}</Tag>
                    </td>
                    <td data-label="原始文件">
                      <a href={'/api/files/' + b.file_id} download>
                        {b.name}
                      </a>
                    </td>
                    <td data-label="单据数">{b.record_count}</td>
                    <td data-label="经办人">{b.uploader}</td>
                    <td data-label="导入时间">{dateTime(b.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {(page > 1 || more) && (
            <div className="im-right">
              <Button disabled={page === 1} onClick={() => setPage(page - 1)}>
                上一页
              </Button>
              第 {page} 页
              <Button disabled={!more} onClick={() => setPage(page + 1)}>
                下一页
              </Button>
            </div>
          )}
        </div>
      ) : (
        <Empty description="暂无导入或归档记录" />
      )}
    </section>
  )
}

export default function Imports(props: Props) {
  const tab = ['history', 'archive'].includes(props.param) ? props.param : 'sheet'
  if (!['admin', 'supervisor', 'inspector'].includes(props.user.role))
    return <Alert type="info" showIcon title="当前账号无导入与归档权限" />
  return (
    <div className="im-page stack">
      <Tabs
        activeKey={tab}
        onChange={(key) => props.go('imports', key === 'sheet' ? '' : key)}
        items={[
          { key: 'sheet', label: '批量导入', icon: <FileSpreadsheet size={16} /> },
          { key: 'archive', label: '原件归档', icon: <FileText size={16} /> },
          { key: 'history', label: '导入记录', icon: <History size={16} /> },
        ]}
      />
      {tab === 'sheet' ? (
        <UploadSheet {...props} />
      ) : tab === 'archive' ? (
        <ArchiveOriginal {...props} />
      ) : (
        <ImportHistory {...props} />
      )}
    </div>
  )
}
