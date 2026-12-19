import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  Alert,
  App,
  AutoComplete,
  Button,
  Checkbox,
  Empty,
  Form,
  Input,
  Modal,
  Pagination,
  Select,
  Spin,
  Tag,
} from 'antd'
import { ArrowRight, Download, FileSpreadsheet, FileUp, Plus, Search } from 'lucide-react'
import { api, dateTime, send, type Props } from './api'
import { Scan } from './Scan'
import './master.css'

const sections = { objects: '对象台账', catalog: '资料字典', issues: '工单领料', erp: 'ERP 导入' }
const addTitle = { objects: '对象建档', catalog: '新增资料', issues: '登记领料', serial: '补录出厂编号' }
const kinds = ['整机', '转轴', '轴承', '定子', '转子', '端盖', '机座', '绕组', '其他']
const catalogKinds = ['机型', '物料', '图纸版次', '工单', '量具', '供应商', '客户', '设备', '工序', '生产线']
const options = (labels: string[]) => labels.map((label) => ({ label, value: label }))
const fields = {
  work_order: '工单',
  model: '机型',
  serial_no: '出厂编号',
  material: '物料',
  drawing: '图号',
  revision: '版次',
  supplier: '供应商',
  supplier_batch: '供应商批号',
  receipt: '入库单号',
  brand: '品牌',
  spec: '规格',
  customer: '客户',
  shipped_at: '发运时间',
}
const required = [{ required: true, whitespace: true, message: '请填写此项' }]
type Section = keyof typeof sections
type EditMode = keyof typeof addTitle
type Row = Record<string, any>
type Preview = {
  total: number
  created: number
  skipped: number
  errors: number
  token: string
  rows: { line: number; type: string; state: string; reason: string; code: string; summary?: string }[]
}

function Grid({ heads, children }: { heads: string[]; children: ReactNode }) {
  return (
    <div className="scroller">
      <table className="ma-grid">
        <thead>
          <tr>
            {heads.map((label) => (
              <th key={label}>{label}</th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  )
}

function Erp({ done }: { done: () => void }) {
  const { message } = App.useApp()
  const picker = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<File>()
  const [preview, show] = useState<Preview>()
  const [busy, load] = useState(false)
  const [error, setError] = useState('')
  const [page, setPage] = useState(1)
  async function upload(f: File, confirm = false) {
    const data = new FormData()
    data.append('file', f)
    if (confirm && preview) data.append('token', preview.token)
    setFile(f)
    setError('')
    load(true)
    setPage(1)
    try {
      const response = await api<Preview>('/erp/' + (confirm ? 'confirm' : 'preview'), {
        method: 'POST',
        body: data,
      })
      if (confirm) {
        message.success('已新增 ' + response.created + ' 条，跳过 ' + response.skipped + ' 条相同资料')
        done()
      } else show(response)
    } catch (e: any) {
      setError(e.message)
      show(undefined)
    } finally {
      load(false)
    }
  }
  const heads = ['行号', '类别', '编号', '内容', '处理', '说明']
  return (
    <div className="stack">
      <div className="between">
        <h3>从模拟 ERP 导入</h3>
        <div className="toolbar">
          {['xlsx', 'csv'].map((fmt) => (
            <a href={'/api/erp/example?format=' + fmt} download key={fmt} className="ma-download">
              <Download size={15} />
              {fmt.toUpperCase()} 示例
            </a>
          ))}
        </div>
      </div>
      <div className="ma-note">
        仅从文件读取基础资料、对象与领料记录，不回写 ERP。相同资料自动跳过，内容冲突时整批不写入。每批最多
        2,000 行。
      </div>
      <div className="ma-file">
        <FileSpreadsheet size={24} />
        <div className="grow">{file?.name || '请按示例列名准备 Excel 或 CSV 文件'}</div>
        <input
          hidden
          type="file"
          aria-label="ERP 文件"
          accept=".xlsx,.csv"
          ref={picker}
          onChange={(e) => {
            const f = e.target.files?.[0]
            if (f) upload(f)
            e.target.value = ''
          }}
        />
        <Button icon={<FileUp size={16} />} onClick={() => picker.current?.click()} loading={busy}>
          {file ? '更换文件' : '选择文件并校验'}
        </Button>
      </div>
      {error && <Alert type="error" showIcon title={error} />}
      {preview && (
        <>
          <div className="between">
            <div className="toolbar">
              共 {preview.total} 行<Tag color="blue">新增 {preview.created}</Tag>
              <Tag>跳过 {preview.skipped}</Tag>
              {!!preview.errors && <Tag color="red">错误或冲突 {preview.errors}</Tag>}
            </div>
            <div className="toolbar">
              <Button
                disabled={busy}
                onClick={() => {
                  setFile(undefined)
                  show(undefined)
                }}
              >
                取消
              </Button>
              <Button
                type="primary"
                disabled={!preview.token || !file || !preview.created}
                loading={busy}
                onClick={() => file && upload(file, true)}
              >
                确认导入
              </Button>
            </div>
          </div>
          <Grid heads={heads}>
            {preview.rows.slice((page - 1) * 20, page * 20).map((r) => (
              <tr key={r.line}>
                {[
                  r.line,
                  r.type,
                  r.code,
                  r.summary,
                  <Tag color={r.state === '新增' ? 'blue' : r.state === '跳过' ? 'default' : 'red'}>
                    {r.state}
                  </Tag>,
                  r.reason,
                ].map((v, i) => (
                  <td key={i} data-label={heads[i]}>
                    {v || '—'}
                  </td>
                ))}
              </tr>
            ))}
          </Grid>
          <Pagination
            align="end"
            current={page}
            pageSize={20}
            total={preview.total}
            responsive
            onChange={setPage}
            hideOnSinglePage
            showSizeChanger={false}
          />
        </>
      )}
    </div>
  )
}

export default function Master({ user, go }: Props) {
  const { message } = App.useApp()
  const [section, select] = useState<Section>('objects')
  const [page, setPage] = useState(1)
  const [q, search] = useState('')
  const [kind, filter] = useState('')
  const [data, setData] = useState<{ items: Row[]; total: number }>({ items: [], total: 0 })
  const [detail, show] = useState<Row>()
  const [mode, edit] = useState<EditMode>()
  const [selected, setSelected] = useState<Row>()
  const [busy, load] = useState(true)
  const [posting, save] = useState(false)
  const [revision, refresh] = useState(0)
  const [error, setError] = useState('')
  const [form] = Form.useForm()
  const write = ['admin', 'supervisor'].includes(user.role)
  const sensitive = write || user.role === 'service'
  const listKinds = user.scope ? ['工单'] : catalogKinds.filter((k) => sensitive || k !== '客户')
  const visibleFields = Object.entries(fields).filter(
    ([key]) => sensitive || !['customer', 'shipped_at'].includes(key)
  )

  useEffect(() => {
    if (section === 'erp') return
    let alive = true
    load(true)
    setError('')
    const params = new URLSearchParams({ page: String(page), q, kind })
    const id = window.setTimeout(() => {
      api('/' + section + '?' + params)
        .then((res) => {
          if (alive) setData(res)
        })
        .catch((e) => {
          if (alive) setError(e.message)
        })
        .finally(() => {
          if (alive) load(false)
        })
    }, 150)
    return () => {
      alive = false
      window.clearTimeout(id)
    }
  }, [section, page, q, kind, revision])

  function tab(key: Section) {
    select(key)
    setPage(1)
    filter('')
    search('')
    setError('')
  }

  function open(mode: EditMode, row?: Row) {
    edit(mode)
    setSelected(row)
    show(undefined)
  }

  async function submit(values: Row) {
    if (!mode) return
    save(true)
    try {
      for (const key of ['issued_at', 'shipped_at']) if (!values[key]) delete values[key]
      const result = await send(
        mode === 'serial' ? '/objects/' + selected?.id + '/serial' : '/' + mode,
        values
      )
      message.success(addTitle[mode] + '成功')
      edit(undefined)
      refresh(revision + 1)
      if (mode === 'objects' || mode === 'serial') show(result)
      tab(mode === 'serial' ? 'objects' : mode)
    } catch (e: any) {
      message.error(e.message)
    } finally {
      save(false)
    }
  }

  const heads =
    section === 'objects'
      ? ['内部码', '类别', '出厂编号', '工单', '机型 / 物料', '来源', '操作']
      : section === 'catalog'
        ? ['类别', '编号', '名称', '备注', '来源']
        : ['领用工单', '零件 / 批次', '类别', '供应商批号', '领料时间', '来源']
  function cells(r: Row): ReactNode[] {
    if (section === 'catalog') return [r.kind, r.code, r.name, r.note, r.source]
    if (section === 'issues')
      return [
        r.work_order,
        <button className="link" onClick={() => go('trace', r.code)}>
          {r.code}
        </button>,
        r.kind,
        r.supplier_batch,
        dateTime(r.issued_at),
        r.source,
      ]
    return [
      <button className="link" onClick={() => show(r)}>
        {r.code}
      </button>,
      r.kind + (r.is_batch ? ' · 批次' : ''),
      r.serial_no,
      r.work_order,
      r.kind === '整机' ? r.model : r.material || r.model,
      r.source,
      <div className="toolbar">
        <button className="link" onClick={() => show(r)}>
          详情
        </button>
        <button className="link" onClick={() => go('trace', r.code)}>
          追溯
        </button>
      </div>,
    ]
  }

  return (
    <section className="ma-page stack card">
      <div className="between">
        <div className="ma-switch">
          {(Object.keys(sections) as Section[])
            .filter((k) => k !== 'erp' || write)
            .map((k) => (
              <button key={k} type="button" aria-pressed={k === section} onClick={() => tab(k)}>
                {sections[k]}
              </button>
            ))}
        </div>
        {write && section !== 'erp' && (
          <Button type="primary" icon={<Plus size={16} />} onClick={() => open(section)}>
            {addTitle[section]}
          </Button>
        )}
      </div>
      {section === 'erp' ? (
        <Erp done={() => tab('objects')} />
      ) : (
        <>
          <div className="toolbar ma-filter">
            <Input
              aria-label="搜索基础资料"
              placeholder={section === 'objects' ? '内部码、出厂编号、工单、物料或批号' : '编号、名称或工单'}
              value={q}
              onChange={(e) => {
                search(e.target.value)
                setPage(1)
              }}
              prefix={<Search size={16} />}
              allowClear
            />
            {section !== 'issues' && (
              <Select
                aria-label="筛选类别"
                placeholder="全部类别"
                allowClear
                value={kind || undefined}
                onChange={(value) => {
                  filter(value || '')
                  setPage(1)
                }}
                options={options(section === 'objects' ? kinds : listKinds)}
              />
            )}
            <span className="ma-note">共 {data.total} 条</span>
          </div>
          {section === 'issues' && (
            <div className="ma-note">
              工单领料只表示可能使用该零件或批次。实际安装与更换请在“装配与换件”中登记。
            </div>
          )}
          {error ? (
            <Alert type="error" title={error} />
          ) : busy ? (
            <Spin />
          ) : data.items.length ? (
            <Grid heads={heads}>
              {data.items.map((r, i) => (
                <tr key={r.id || i}>
                  {cells(r).map((cell, j) => (
                    <td key={j} data-label={heads[j]}>
                      {cell || '—'}
                    </td>
                  ))}
                </tr>
              ))}
            </Grid>
          ) : (
            <Empty description="暂无符合条件的资料" />
          )}
          <Pagination
            current={page}
            onChange={setPage}
            pageSize={20}
            total={data.total}
            align="end"
            responsive
            showSizeChanger={false}
            hideOnSinglePage
          />
        </>
      )}

      <Modal title="对象详情" open={!!detail} onCancel={() => show(undefined)} footer={null} width={720}>
        {detail && (
          <div className="stack ma-detail">
            <div className="toolbar">
              <Tag color="blue">{detail.kind}</Tag>
              <strong>{detail.code}</strong>
              <span className="ma-note">
                {detail.source}
                {detail.is_batch ? ' · 批次管理' : ''}
              </span>
            </div>
            <dl>
              {visibleFields.map(([k, label]) => (
                <div key={k}>
                  <dt>{label}</dt>
                  <dd>{k === 'shipped_at' ? dateTime(detail[k]) : detail[k] || '—'}</dd>
                </div>
              ))}
            </dl>
            <div className="toolbar">
              {write && !detail.serial_no && (
                <Button onClick={() => open('serial', detail)}>补录出厂编号</Button>
              )}
              {write && detail.kind !== '整机' && (
                <Button onClick={() => open('issues', detail)}>登记领料</Button>
              )}
              <Button type="primary" onClick={() => go('trace', detail.code)}>
                质量追溯 <ArrowRight size={15} />
              </Button>
            </div>
          </div>
        )}
      </Modal>

      <Modal
        title={mode && addTitle[mode]}
        open={!!mode}
        width={mode === 'objects' ? 820 : 510}
        destroyOnHidden
        onCancel={() => edit(undefined)}
        onOk={() => form.submit()}
        okText="保存"
        cancelText="取消"
        confirmLoading={posting}
      >
        {mode && (
          <Form
            form={form}
            layout="vertical"
            onFinish={submit}
            requiredMark
            clearOnDestroy
            initialValues={{
              work_order: user.scope || selected?.work_order || '',
              code: selected?.code,
              kind: mode === 'catalog' ? (user.scope ? '工单' : undefined) : undefined,
            }}
          >
            {mode === 'objects' && (
              <div className="ma-fields">
                <Form.Item name="code" label="内部码" rules={required}>
                  <Input maxLength={128} />
                </Form.Item>
                <Form.Item name="kind" label="对象类别" rules={required}>
                  <AutoComplete options={options(kinds)} placeholder="选择或输入类别" />
                </Form.Item>
                {visibleFields.map(([key, label]) => (
                  <Form.Item key={key} name={key} label={label}>
                    <Input
                      type={key === 'shipped_at' ? 'datetime-local' : 'text'}
                      maxLength={128}
                      disabled={key === 'work_order' && !!user.scope}
                      placeholder={key === 'serial_no' ? '可稍后补录' : ''}
                    />
                  </Form.Item>
                ))}
                <Form.Item name="is_batch" valuePropName="checked">
                  <Checkbox>按批次管理</Checkbox>
                </Form.Item>
              </div>
            )}
            {mode === 'catalog' && (
              <>
                <Form.Item name="kind" label="资料类别" rules={required}>
                  <Select options={options(listKinds)} />
                </Form.Item>
                <Form.Item name="code" label="编号" rules={required}>
                  <Input maxLength={128} />
                </Form.Item>
                <Form.Item name="name" label="资料名称" rules={required}>
                  <Input maxLength={128} />
                </Form.Item>
                <Form.Item name="note" label="备注">
                  <Input maxLength={128} />
                </Form.Item>
              </>
            )}
            {mode === 'serial' && (
              <>
                <p className="ma-note">对象 {selected?.code} 的内部码保持不变。出厂编号保存后不可覆盖。</p>
                <Form.Item name="serial_no" label="出厂编号" rules={required}>
                  <Input maxLength={128} />
                </Form.Item>
              </>
            )}
            {mode === 'issues' && (
              <>
                <Form.Item label="零件或批次编号" required>
                  <div className="ma-scan">
                    <Form.Item name="code" noStyle rules={required}>
                      <Input maxLength={128} />
                    </Form.Item>
                    <Scan onCode={(code) => form.setFieldValue('code', code)} />
                  </div>
                </Form.Item>
                <Form.Item name="work_order" label="领用工单" rules={required}>
                  <Input maxLength={128} disabled={!!user.scope} />
                </Form.Item>
                <Form.Item name="issued_at" label="领料时间（留空使用当前时间）">
                  <Input type="datetime-local" />
                </Form.Item>
              </>
            )}
          </Form>
        )}
      </Modal>
    </section>
  )
}
