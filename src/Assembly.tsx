import { useState, useEffect } from 'react'
import { Alert, App, AutoComplete, Button, Checkbox, Empty, Input, Pagination, Radio, Tag } from 'antd'
import { ArrowDownUp, Search, Wrench } from 'lucide-react'
import { Props, api, send, dateTime } from './api'
import Scan from './Scan'
const localTime = () => dateTime(new Date()).replace(' ', 'T')
export default function Assembly({ user, param, go }: Props) {
  const [motor, setMotor] = useState(param),
    [part, setPart] = useState(''),
    [pos, position] = useState('驱动端'),
    [action, choose] = useState('安装')
  const [reason, why] = useState(''),
    [at, time] = useState(localTime),
    [current, items] = useState<any>(null),
    [busy, wait] = useState(false)
  const [query, find] = useState(param),
    [q, search] = useState(param),
    [page, turn] = useState(1),
    [order, sort] = useState('desc'),
    [active, tick] = useState(false),
    [refresh, update] = useState(0)
  const [list, load] = useState<any>({ items: [], total: 0 }),
    [err, error] = useState(''),
    [warning, warn] = useState('')
  const { message } = App.useApp()
  const write = ['admin', 'assembler', 'supervisor'].includes(user.role)
  useEffect(() => {
    let live = true
    error('')
    api('/assemblies?' + new URLSearchParams({ q, page: String(page), order, active: String(active) }))
      .then((r) => live && load(r))
      .catch((e) => live && error(e.message))
    return () => {
      live = false
    }
  }, [q, page, order, active, refresh])
  useEffect(() => {
    items(null)
    warn('')
    let live = true
    const id = setTimeout(async () => {
      if (motor.trim()) {
        try {
          const r = await api('/trace?code=' + encodeURIComponent(motor.trim()))
          if (r.object.kind !== '整机') throw Error('请选择整机')
          if (live) items(r)
        } catch (e: any) {
          if (live) warn(e.message)
        }
      }
    }, 250)
    return () => {
      live = false
      clearTimeout(id)
    }
  }, [motor, refresh])
  const old = current?.parts.find((p: any) => p.position === pos.trim())
  async function save() {
    wait(true)
    try {
      await send('/assemblies', {
        motor: current.object.code,
        part,
        action,
        position: pos,
        reason,
        time: new Date(at + '+08:00').toISOString(),
        current_id: old?.id,
      })
      message.success(action + '记录已保存，已筛选该整机的履历')
      find(current.object.code)
      search(current.object.code)
      tick(false)
      sort('desc')
      setPart('')
      why('')
      choose('安装')
      time(localTime())
      turn(1)
      update((n) => n + 1)
    } catch (e: any) {
      message.error(e.message)
    } finally {
      wait(false)
    }
  }
  function act(r: any, a: string) {
    setMotor(r.motor)
    position(r.position)
    choose(a)
    setPart('')
    why('')
    time(localTime())
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }
  const blocked =
    !at ||
    !current ||
    !pos.trim() ||
    (action !== '拆下' && !part.trim()) ||
    (action === '安装' ? !!old : !old || !reason.trim())
  return (
    <div className="stack">
      {write && (
        <section className="card stack">
          <div className="between">
            <h3>登记装配</h3>
            <Radio.Group
              optionType="button"
              buttonStyle="solid"
              options={['安装', '更换', '拆下']}
              value={action}
              onChange={(e) => choose(e.target.value)}
            />
          </div>
          <div className="form-grid">
            <label>
              整机编号
              <div className="paired">
                <Input
                  placeholder="内部码或出厂编号"
                  value={motor}
                  onChange={(e) => setMotor(e.target.value)}
                  allowClear
                />
                <Scan onCode={setMotor} />
              </div>
            </label>
            <label>
              安装位置
              <AutoComplete
                value={pos}
                onChange={position}
                options={[
                  '驱动端',
                  '非驱动端',
                  '转轴',
                  '定子',
                  '转子',
                  ...(current?.parts || []).map((p: any) => p.position),
                ]
                  .filter((x, i, a) => a.indexOf(x) === i)
                  .map((value) => ({ value }))}
                placeholder="选择或输入位置"
                allowClear
              />
            </label>
            {action !== '拆下' && (
              <label>
                {action === '安装' ? '装入件' : '换入件'}
                <div className="paired">
                  <Input
                    placeholder="部件号或内部批号"
                    value={part}
                    onChange={(e) => setPart(e.target.value)}
                  />
                  <Scan onCode={setPart} />
                </div>
              </label>
            )}
            <label>
              操作时间（北京时间）
              <Input type="datetime-local" value={at} onChange={(e) => time(e.target.value)} />
            </label>
          </div>
          {warning && <Alert type="warning" title={warning} />}
          {current && (
            <div className="toolbar">
              <strong>{current.object.code}</strong>
              <span>{current.object.model}</span>
              <span>{current.object.work_order}</span>
              <Tag color={old ? 'blue' : 'default'}>
                {pos} · {old ? old.code : '未绑定'}
              </Tag>
              {old && action === '安装' && (
                <span className="muted">此位置已有装配记录，请选择更换或拆下</span>
              )}
            </div>
          )}
          <div className="toolbar">
            <Input
              style={{ flex: '1 1 230px' }}
              placeholder={action === '安装' ? '装配备注（可选）' : '请填写拆换原因'}
              value={reason}
              onChange={(e) => why(e.target.value)}
            />
            <span className="muted">经办人 {user.name}</span>
            <Button
              type="primary"
              disabled={blocked}
              loading={busy}
              icon={<Wrench size={15} />}
              onClick={save}
            >
              确认{action}
            </Button>
          </div>
        </section>
      )}
      <section className="card stack">
        <div className="between">
          <h3>装配履历</h3>
          <Button onClick={() => sort(order === 'desc' ? 'asc' : 'desc')} icon={<ArrowDownUp size={16} />}>
            {order === 'desc' ? '最新在前' : '最早在前'}
          </Button>
        </div>
        <div className="toolbar">
          <Input
            prefix={<Search size={16} />}
            style={{ maxWidth: 360 }}
            placeholder="整机、部件、批次或位置"
            value={query}
            allowClear
            onClear={() => {
              turn(1)
              search('')
            }}
            onChange={(e) => find(e.target.value)}
            onPressEnter={() => {
              turn(1)
              search(query)
            }}
          />
          <Button
            onClick={() => {
              turn(1)
              search(query)
            }}
          >
            查询
          </Button>
          <Checkbox
            checked={active}
            onChange={(e) => {
              tick(e.target.checked)
              turn(1)
            }}
          >
            只看在用
          </Checkbox>
        </div>
        {err ? (
          <Alert type="error" title={err} />
        ) : !list.items.length ? (
          <Empty description="暂无装配记录" />
        ) : (
          <div className="scroller">
            <table className="records fold">
              <thead>
                <tr>
                  {[
                    '整机',
                    '部件 / 批次',
                    '安装位置',
                    '装入时间',
                    '拆出时间',
                    '状态',
                    '备注 / 原因',
                    '操作',
                  ].map((x) => (
                    <th key={x}>{x}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {list.items.map((r: any) => (
                  <tr key={r.id}>
                    <td data-col="整机">
                      <button className="link" onClick={() => go('trace', r.motor)}>
                        {r.motor}
                      </button>
                    </td>
                    <td data-col="部件">
                      <button className="link" onClick={() => go('trace', r.part)}>
                        {r.part}
                      </button>
                    </td>
                    <td data-col="位置">{r.position}</td>
                    <td data-col="装入">
                      {dateTime(r.installed_at)} · {r.installer}
                    </td>
                    <td data-col="拆出">
                      {dateTime(r.removed_at)} {r.remover}
                    </td>
                    <td data-col="状态">
                      <Tag color={r.removed_at ? 'default' : 'green'}>{r.removed_at ? '已拆下' : '在用'}</Tag>
                    </td>
                    <td data-col="备注">{[r.note, r.removal_reason].filter(Boolean).join(' / ') || '—'}</td>
                    <td data-col="操作">
                      {write && !r.removed_at ? (
                        <div className="toolbar">
                          {['更换', '拆下'].map((a) => (
                            <button key={a} className="link" onClick={() => act(r, a)}>
                              {a}
                            </button>
                          ))}
                        </div>
                      ) : (
                        <button className="link" onClick={() => go('trace', r.motor)}>
                          查看档案
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <Pagination
          size="small"
          pageSize={15}
          current={page}
          total={list.total}
          onChange={turn}
          showSizeChanger={false}
        />
      </section>
    </div>
  )
}
