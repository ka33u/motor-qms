import { useRef, useState } from 'react'
import { Alert, Button, Empty, Modal, Select, Spin, Tag } from 'antd'
import { FileSpreadsheet, Upload, ArrowRight } from 'lucide-react'
import type { Rule, Template } from './Inspection'
import { api } from './api'
import './hd02.css'

type Item = Pick<
  Rule,
  'name' | 'code' | 'unit' | 'control_class' | 'requirement' | 'required' | 'source_ref'
> & {
  row: number
  sequence: string
  original: string
}
type Sheet = { name: string; items: Item[]; references: string[]; warnings: string[]; note: string }
type Catalog = { form: string; sha256: string; item_count: number; populated: number; sheets: Sheet[] }

function draftFrom(sheet: Sheet, catalog: Catalog): Template {
  const now = new Date()
  const today = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
  return {
    name: sheet.name + '检验记录 · ' + catalog.form,
    kind: sheet.name,
    material: '',
    drawing: '',
    revision: '',
    process: '',
    effective: today,
    status: '草稿',
    items: sheet.items.map(({ name, code, unit, control_class, requirement, required, source_ref }) => ({
      name,
      code,
      unit,
      control_class,
      requirement,
      required,
      source_ref,
      source_sha256: catalog.sha256,
      type: unit ? 'number' : 'text',
      precision: 3,
      point: '',
      min: null,
      max: null,
      min_inclusive: true,
      max_inclusive: true,
      repeat: 1,
      attachment: false,
      options: [],
    })),
  }
}

export default function HdTemplatePicker({ onChoose }: { onChoose: (draft: Template) => void }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [catalog, setCatalog] = useState<Catalog | null>(null)
  const [selected, select] = useState('')
  const [local, setLocal] = useState(true)
  const input = useRef<HTMLInputElement>(null)
  const active = useRef<AbortController | null>(null)
  const sheet = catalog?.sheets.find((s) => s.name === selected)

  function close() {
    active.current?.abort()
    setOpen(false)
    setCatalog(null)
    setError('')
  }
  async function load(file?: File) {
    active.current?.abort()
    const controller = new AbortController()
    active.current = controller
    setCatalog(null)
    setBusy(true)
    setError('')
    setLocal(!file)
    try {
      const form = new FormData()
      if (file) {
        if (file.size > 2 * 1024 * 1024) throw new Error('请选择不超过 2 MB 的空白 .xls 原表')
        form.append('file', file)
      }
      const result = await api<Catalog | null>(file ? '/hd02/preview' : '/hd02/catalog', {
        signal: controller.signal,
        ...(file ? { method: 'POST', body: form } : {}),
      })
      if (controller.signal.aborted) return
      setCatalog(result)
      select(
        result?.sheets.find((s) => s.name === '转轴')?.name ||
          result?.sheets.find((s) => s.items.length)?.name ||
          result?.sheets[0]?.name ||
          ''
      )
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : '读取失败，请检查文件')
    } finally {
      if (!controller.signal.aborted) setBusy(false)
    }
  }
  return (
    <>
      <Button
        icon={<FileSpreadsheet size={16} />}
        onClick={() => {
          setOpen(true)
          void load()
        }}
      >
        从部件原表新建
      </Button>
      <Modal
        className="hd-picker"
        title="部件原表 · HD/JL-ZL-02"
        width={900}
        open={open}
        destroyOnHidden
        onCancel={close}
        footer={
          <div className="hd-footer">
            <span>预览和编辑不会自动保存或发布</span>
            <Button onClick={close}>取消</Button>
            <Button
              type="primary"
              icon={<ArrowRight size={15} />}
              disabled={!sheet?.items.length || busy}
              onClick={() => {
                if (!sheet?.items.length || !catalog) return
                const draft = draftFrom(sheet, catalog)
                close()
                onChoose(draft)
              }}
            >
              带入模板编辑器
            </Button>
          </div>
        }
      >
        <div className="hd-tools">
          <input
            aria-label="部件空白原表"
            hidden
            ref={input}
            type="file"
            accept=".xls"
            onChange={(e) => {
              const file = e.target.files?.[0]
              if (file) void load(file)
              e.target.value = ''
            }}
          />
          <div>
            {catalog ? (
              <>
                <strong>{local ? '本机原表' : '本次预览'}</strong>　{catalog.sheets.length} 张表 ·{' '}
                {catalog.populated} 张含项目 · {catalog.item_count} 项
              </>
            ) : (
              '仅支持 HD/JL-ZL-02 空白 .xls 表，最大 2 MB'
            )}
          </div>
          <div className="hd-file">
            {(!local || error) && (
              <Button size="small" disabled={busy} onClick={() => void load()}>
                读取本机映射
              </Button>
            )}
            <Button
              size="small"
              icon={<Upload size={14} />}
              disabled={busy}
              onClick={() => input.current?.click()}
            >
              选择空白原表
            </Button>
          </div>
        </div>
        {error ? (
          <Alert type="error" title={error} showIcon />
        ) : busy ? (
          <div className="hd-wait">
            <Spin />
          </div>
        ) : !catalog || !sheet ? (
          <Empty description="请从本机选择部件通用检验记录表。预览不会写入检验记录。" />
        ) : (
          <>
            <div className="hd-choose">
              <Select
                aria-label="选择部件工作表"
                showSearch={{ optionFilterProp: 'label' }}
                value={selected}
                onChange={select}
                options={catalog.sheets.map((s) => ({
                  label: s.name + '　' + (s.items.length ? s.items.length + ' 项' : '空白参考'),
                  value: s.name,
                }))}
              />
              <div className="hd-shortcuts">
                {['转轴', '轴承', '机座', '端盖']
                  .filter((n) => catalog.sheets.some((s) => s.name === n))
                  .map((n) => (
                    <Button
                      key={n}
                      size="small"
                      type={n === sheet.name ? 'primary' : 'default'}
                      onClick={() => select(n)}
                    >
                      {n}
                    </Button>
                  ))}
              </div>
            </div>
            <section key={sheet.name} className="hd-preview">
              {!!sheet.warnings.length && (
                <div className="hd-review">
                  {sheet.warnings.map((w) => (
                    <div key={w}>{w}</div>
                  ))}
                </div>
              )}
              {sheet.references.map((r) => (
                <div key={r} className="hd-reference">
                  {r}　·　仅供核对
                </div>
              ))}
              {sheet.items.length ? (
                <table>
                  <thead>
                    <tr>
                      <th>原行</th>
                      <th>检测项目</th>
                      <th>级别</th>
                      <th>要求 / 规格</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sheet.items.map((i) => (
                      <tr key={i.code}>
                        <td>B{i.row}</td>
                        <td>
                          <strong>{i.name}</strong>
                          <small>
                            {i.sequence && (/^\d+$/.test(i.sequence) ? '序号 ' : '') + i.sequence}　{i.code}
                          </small>
                        </td>
                        <td>
                          {i.control_class ? (
                            <Tag color={{ A: 'red', B: 'gold', C: 'blue' }[i.control_class]}>
                              {i.control_class} 类
                            </Tag>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td>{i.requirement || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <Empty description="通用空白表没有检测项目，可返回列表使用「新建模板」。" />
              )}
            </section>
            <div className="hd-notice">
              <details>
                <summary>原表注记和文件校验值</summary>
                <p>{sheet.note}</p>
                <small>SHA-256　{catalog.sha256}</small>
              </details>
              <p>
                仅按表尾说明预选 A 类必检。5
                个样件栏不限定抽样数。只预填原文明确的单位，其他项目暂作文本，判据留空。请核实后发布。
              </p>
            </div>
          </>
        )}
      </Modal>
    </>
  )
}
