import { useEffect, useState } from 'react'
import {
  App,
  Button,
  Form,
  Input,
  Select,
  Switch,
  Modal,
  Pagination,
  Alert,
  Empty,
  Tag,
  Tabs,
  Spin,
  Dropdown,
} from 'antd'
import { ArrowUpDown, Plus, Search, KeyRound, LogOut, RefreshCw, ChevronDown } from 'lucide-react'
import { api, send, dateTime, roles, Props } from './api'
import { ConfirmPassword, passwordRules } from './Account'
import Master from './Master'

const roleList = Object.keys(roles).map((value) => ({ value, label: roles[value] }))
const help: Record<string, string> = {
  admin: '管理全体人员、角色与业务，可查全部工单。仍须双人复核。',
  supervisor: '维护模板、复核放行、装配、导入及导出。全部工单范围可查审计。',
  inspector: '新建检验、维护本人草稿、上传原件、提交、导入及归档。',
  assembler: '安装、拆卸、更换部件，查询装配历史。',
  engineer: '查询质量记录并导出授权范围内的明细。',
  service: '只读查询质量记录、客户和发运信息。',
}
type Options = { user: any; refreshUser: () => void; audit?: boolean }
type Dialog = { mode: 'create' | 'edit' | 'reset' | 'audit'; row: any }

function Directory({ user, refreshUser, audit = false }: Options) {
  const [form] = Form.useForm()
  const [rows, set] = useState<any>({ items: [], total: 0 }),
    [edit, show] = useState<Dialog | null>(null),
    [err, error] = useState(''),
    [loading, busy] = useState(true),
    [saving, saveBusy] = useState(false),
    [term, write] = useState(''),
    [q, query] = useState(''),
    [role, filterRole] = useState(''),
    [active, filterActive] = useState(''),
    [page, turn] = useState(1),
    [order, sort] = useState('desc'),
    [rev, refresh] = useState(0)
  const { message, modal } = App.useApp()
  const reload = () => refresh((n) => n + 1)
  const reset = edit?.mode === 'reset',
    creating = edit?.mode === 'create',
    self = edit?.row.id === user.id
  useEffect(() => {
    const controller = new AbortController()
    error('')
    busy(true)
    const params = new URLSearchParams({ q, page: String(page), order })
    if (role) params.set('role', role)
    if (active) params.set('active', active)
    api((audit ? '/audit?' : '/people?') + params, { signal: controller.signal })
      .then((r) => {
        if (controller.signal.aborted) return
        set(r)
        if (!r.items.length && page > 1) turn(1)
      })
      .catch((e) => !controller.signal.aborted && error(e.message))
      .finally(() => {
        if (!controller.signal.aborted) busy(false)
      })
    return () => controller.abort()
  }, [page, q, rev, order, role, active, audit])
  function search(value: string) {
    turn(1)
    query(value.trim())
    reload()
  }
  function revoke(row: any) {
    modal.confirm({
      title: '强制退出 ' + row.name + ' 的所有会话？',
      content: '账号 ' + row.username + ' 需要重新登录。此操作可能导致未保存的录入丢失。',
      okText: '确认退出',
      okButtonProps: { danger: true },
      async onOk() {
        try {
          const result = await send('/people/' + row.id + '/revoke', {})
          message.success('已退出 ' + result.revoked + ' 个会话')
          reload()
        } catch (e: any) {
          message.error(e.message)
        }
      },
    })
  }
  async function save(data: any) {
    if (!edit || saving) return
    const { id, account_version } = edit.row
    saveBusy(true)
    try {
      if (creating) {
        await send('/people', data)
        turn(1)
        query('')
        write('')
        filterActive('')
        filterRole('')
        sort('desc')
        message.success('人员已创建')
      } else if (reset) {
        await send('/people/' + id + '/password', { password: data.password, account_version })
        message.success('已重置，下次登录时须修改密码')
      } else {
        const res = await send('/people/' + id, { ...data, account_version }, 'PUT')
        if (self) refreshUser()
        message.success('人员设置已保存' + (res.revoked ? '，已退出 ' + res.revoked + ' 个会话' : ''))
      }
      show(null)
      reload()
    } catch (e: any) {
      message.error(e.message)
      if (!creating && e.status === 409) {
        show(null)
        reload()
      }
    } finally {
      saveBusy(false)
    }
  }
  const labels = audit
    ? ['时间', '操作人', '动作', '对象', '变更']
    : ['姓名 / 账号', '角色', '工单范围', '状态', '最近登录', '有效会话', '操作']
  return (
    <section className="card stack account-list">
      <div className="between directory-tools">
        <div className="toolbar">
          <Input
            style={{ maxWidth: audit ? 290 : 226 }}
            prefix={<Search size={16} />}
            allowClear
            onClear={() => search('')}
            placeholder={audit ? '操作人、动作或对象' : '账号、姓名或授权工单'}
            value={term}
            onChange={(e) => write(e.target.value)}
            onPressEnter={() => search(term)}
          />
          <Button onClick={() => search(term)}>查询</Button>
          {!audit && (
            <>
              <Select
                aria-label="筛选角色"
                value={role}
                onChange={(v) => {
                  turn(1)
                  filterRole(v)
                }}
                options={[{ value: '', label: '全部角色' }, ...roleList]}
              />
              <Select
                aria-label="筛选状态"
                value={active}
                onChange={(v) => {
                  turn(1)
                  filterActive(v)
                }}
                options={[
                  { value: '', label: '全部状态' },
                  { value: 'true', label: '启用' },
                  { value: 'false', label: '停用' },
                ]}
              />
            </>
          )}
          <Button
            icon={<ArrowUpDown size={15} />}
            onClick={() => {
              turn(1)
              sort(order === 'desc' ? 'asc' : 'desc')
            }}
          >
            {order === 'desc' ? '最新在前' : '最早在前'}
          </Button>
          <Button icon={<RefreshCw size={15} />} aria-label="刷新列表" loading={loading} onClick={reload} />
        </div>
        {!audit && (
          <Button
            type="primary"
            icon={<Plus size={16} />}
            onClick={() =>
              show({ mode: 'create', row: { role: 'inspector', active: true, scope: '', must_change: true } })
            }
          >
            新增人员
          </Button>
        )}
      </div>
      <Spin spinning={loading}>
        {err ? (
          <Alert type="error" title={err} />
        ) : !rows.total ? (
          <Empty description={loading ? '正在读取' : '未查到记录'} />
        ) : (
          <div className="scroller">
            <table className="records fold">
              <thead>
                <tr>
                  {labels.map((l) => (
                    <th key={l}>{l}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.items.map((r: any) => (
                  <tr key={r.id}>
                    {(audit
                      ? [dateTime(r.created_at), r.name + ' / ' + r.username, r.action, r.target]
                      : [
                          <div className="person-details">
                            <strong>{r.name}</strong>
                            {r.id === user.id && <Tag color="blue">本人</Tag>}{' '}
                            <span className="muted">{r.username}</span>
                          </div>,
                          roles[r.role],
                          r.scope || '全部工单',
                          <span>
                            <Tag color={r.active ? 'green' : 'default'}>{r.active ? '启用' : '停用'}</Tag>
                            {r.active && r.must_change && <Tag color="orange">待改密</Tag>}
                          </span>,
                          r.last_login_at ? dateTime(r.last_login_at) : '尚未登录',
                          r.session_count + ' 个',
                        ]
                    ).map((v: any, i: number) => (
                      <td data-col={labels[i]} key={i}>
                        {v}
                      </td>
                    ))}
                    <td data-col={labels.at(-1)}>
                      <div className="person-actions">
                        <button
                          className="link"
                          onClick={() => show({ row: r, mode: audit ? 'audit' : 'edit' })}
                        >
                          {audit ? '详情' : '编辑'}
                        </button>
                        {!audit && r.id !== user.id && (
                          <Dropdown
                            trigger={['click']}
                            menu={{
                              items: [
                                {
                                  key: 'reset',
                                  label: '重置密码',
                                  icon: <KeyRound size={14} />,
                                  onClick: () => show({ mode: 'reset', row: r }),
                                },
                                {
                                  key: 'revoke',
                                  label: '强制退出',
                                  disabled: !r.session_count,
                                  icon: <LogOut size={14} />,
                                  onClick: () => revoke(r),
                                },
                              ],
                            }}
                          >
                            <button className="link" aria-label={'更多操作 ' + r.username}>
                              更多 <ChevronDown size={12} />
                            </button>
                          </Dropdown>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Spin>
      <Pagination
        size="small"
        pageSize={15}
        showSizeChanger={false}
        total={rows.total}
        current={page}
        showTotal={(n) => '共 ' + n + ' 条'}
        onChange={turn}
      />
      {audit ? (
        <Modal
          title={edit?.row.action + ' · ' + edit?.row.target}
          open={!!edit}
          onCancel={() => show(null)}
          footer={null}
          width={780}
        >
          {['变更前', '变更后'].map((name, i) => (
            <div key={name}>
              <strong>{name}</strong>
              <pre className="diff">
                {JSON.stringify((i ? edit?.row.after_data : edit?.row.before_data) ?? '—', null, 2)}
              </pre>
            </div>
          ))}
        </Modal>
      ) : (
        <Modal
          title={reset ? '重置密码 · ' + edit.row.username : creating ? '新增人员' : '编辑人员'}
          open={!!edit}
          onCancel={() => show(null)}
          onOk={() => form.submit()}
          okText={reset ? '确认重置' : '保存'}
          confirmLoading={saving}
          destroyOnHidden
          mask={{ closable: false }}
        >
          <Form
            form={form}
            initialValues={reset ? {} : edit?.row}
            onFinish={save}
            layout="vertical"
            className="people-editor"
            clearOnDestroy
          >
            {reset ? (
              <Alert type="warning" showIcon title="保存后将退出该账号的全部会话，下次登录须修改临时密码。" />
            ) : (
              <>
                <Form.Item
                  label="账号"
                  name="username"
                  rules={[
                    {
                      required: true,
                      pattern: /^[a-zA-Z0-9._-]{2,60}$/,
                      message: '使用 2 至 60 位英文、数字、点、横线或下划线',
                    },
                  ]}
                >
                  <Input disabled={!creating} autoComplete="off" />
                </Form.Item>
                <Form.Item
                  label="姓名"
                  name="name"
                  rules={[{ required: true, whitespace: true, message: '请输入姓名' }]}
                >
                  <Input maxLength={60} />
                </Form.Item>
                <Form.Item label="角色" name="role" style={{ marginBottom: 0 }}>
                  <Select
                    disabled={self}
                    options={roleList}
                    onChange={(v) => {
                      if (v === 'admin') form.setFieldValue('scope', '')
                    }}
                  />
                </Form.Item>
                <Form.Item noStyle shouldUpdate={(prev, next) => prev.role !== next.role}>
                  {({ getFieldValue }) => (
                    <>
                      <div className="role-help">{help[getFieldValue('role')]}</div>
                      <Form.Item label="工单范围" name="scope">
                        <Input
                          disabled={getFieldValue('role') === 'admin'}
                          maxLength={128}
                          placeholder="填写单个工单编号，留空授权全部"
                        />
                      </Form.Item>
                    </>
                  )}
                </Form.Item>
              </>
            )}
            {(reset || creating) && (
              <Form.Item label={reset ? '临时密码' : '初始密码'} name="password" rules={passwordRules}>
                <Input.Password placeholder="至少 10 位" maxLength={256} autoComplete="new-password" />
              </Form.Item>
            )}
            {reset && <ConfirmPassword name="password" />}
            {!reset && (
              <div className="toolbar">
                <Form.Item name="active" label="启用账号" valuePropName="checked">
                  <Switch disabled={self} />
                </Form.Item>
                {creating && (
                  <Form.Item name="must_change" label="首次登录须改密" valuePropName="checked">
                    <Switch />
                  </Form.Item>
                )}
              </div>
            )}
            {!reset && !creating && !self && (
              <Alert type="info" showIcon title="更改角色、工单范围或启用状态会退出该账号的全部会话。" />
            )}
          </Form>
        </Modal>
      )}
    </section>
  )
}
export default function Admin(props: Props & { refreshUser: () => void }) {
  const { user, go, param } = props
  const items = [
    { key: 'master', label: '基础资料', children: <Master {...props} /> },
    ...(user.role === 'admin' && !user.scope
      ? [{ key: 'people', label: '人员与角色', children: <Directory {...props} /> }]
      : []),
    ...(!user.scope && ['admin', 'supervisor'].includes(user.role)
      ? [{ key: 'audit', label: '审计日志', children: <Directory {...props} audit /> }]
      : []),
  ]
  return (
    <Tabs
      activeKey={items.some((x) => x.key === param) ? param : 'master'}
      onChange={(key) => go('admin', key)}
      items={items}
      destroyOnHidden
    />
  )
}
