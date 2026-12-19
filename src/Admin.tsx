import { useEffect, useState } from 'react'
import { App, Button, Form, Input, Select, Switch, Modal, Pagination, Alert, Empty, Tag, Tabs } from 'antd'
import { ArrowUpDown, Plus, Search } from 'lucide-react'
import { api, send, dateTime, roles, Props } from './api'
import Master from './Master'
function Directory({ audit = false }: { audit?: boolean }) {
  const [form] = Form.useForm()
  const [rows, set] = useState<any>({ items: [], total: 0 }),
    [edit, show] = useState<any>(null),
    [err, error] = useState(''),
    [term, write] = useState(''),
    [q, query] = useState(''),
    [page, turn] = useState(1),
    [order, sort] = useState('desc'),
    [rev, refresh] = useState(0)
  const { message } = App.useApp()
  useEffect(() => {
    let live = true
    error('')
    api((audit ? '/audit?' : '/people?') + new URLSearchParams({ q, page: String(page), order }))
      .then((r) => live && set(r))
      .catch((e) => live && error(e.message))
    return () => {
      live = false
    }
  }, [page, q, rev, order])
  function open(r: any) {
    show(r)
    form.setFieldsValue({ ...r, password: '' })
  }
  async function save(data: any) {
    try {
      await send('/people' + (edit.id ? '/' + edit.id : ''), data, edit.id ? 'PUT' : 'POST')
      message.success('人员设置已保存')
      show(null)
      refresh((n) => n + 1)
    } catch (e: any) {
      message.error(e.message)
    }
  }
  const labels = audit
    ? ['时间', '操作人', '动作', '对象', '变更']
    : ['账号', '姓名', '角色', '工单范围', '状态', '操作']
  return (
    <section className="card stack">
      <div className="between">
        <div className="toolbar">
          <Input
            style={{ maxWidth: 290 }}
            prefix={<Search size={16} />}
            allowClear
            onClear={() => {
              turn(1)
              query('')
            }}
            placeholder={audit ? '操作人、动作或对象' : '账号、姓名或授权工单'}
            value={term}
            onChange={(e) => write(e.target.value)}
            onPressEnter={() => {
              turn(1)
              query(term)
            }}
          />
          <Button
            onClick={() => {
              turn(1)
              query(term)
            }}
          >
            查询
          </Button>
          <Button icon={<ArrowUpDown size={15} />} onClick={() => sort(order === 'desc' ? 'asc' : 'desc')}>
            {order === 'desc' ? '最新在前' : '最早在前'}
          </Button>
        </div>
        {!audit && (
          <Button
            type="primary"
            icon={<Plus size={16} />}
            onClick={() => open({ role: 'inspector', active: true, name: '', scope: '', username: '' })}
          >
            新增人员
          </Button>
        )}
      </div>
      {err ? (
        <Alert type="error" title={err} />
      ) : !rows.total ? (
        <Empty description="未查到记录" />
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
                        r.username,
                        r.name,
                        roles[r.role],
                        r.scope || '全部工单',
                        <Tag color={r.active ? 'green' : 'default'}>{r.active ? '启用' : '停用'}</Tag>,
                      ]
                  ).map((v: any, i: number) => (
                    <td data-col={labels[i]} key={i}>
                      {v}
                    </td>
                  ))}
                  <td data-col={labels.at(-1)}>
                    <button className="link" onClick={() => (audit ? show(r) : open(r))}>
                      {audit ? '详情' : '编辑'}
                    </button>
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
        showSizeChanger={false}
        total={rows.total}
        current={page}
        onChange={turn}
      />
      {audit ? (
        <Modal
          title={edit?.action + ' · ' + edit?.target}
          open={!!edit}
          onCancel={() => show(null)}
          footer={null}
          width={780}
        >
          {['变更前', '变更后'].map((name, i) => (
            <div key={name}>
              <strong>{name}</strong>
              <pre className="diff">
                {JSON.stringify((i ? edit?.after_data : edit?.before_data) ?? '—', null, 2)}
              </pre>
            </div>
          ))}
        </Modal>
      ) : (
        <Modal
          title={edit?.id ? '编辑人员' : '新增人员'}
          open={!!edit}
          onCancel={() => show(null)}
          onOk={() => form.submit()}
          okText="保存"
          forceRender
        >
          <Form form={form} onFinish={save} layout="vertical">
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
              <Input disabled={!!edit?.id} />
            </Form.Item>
            <Form.Item label="姓名" name="name" rules={[{ required: true }]}>
              <Input />
            </Form.Item>
            <Form.Item label="角色" name="role">
              <Select options={Object.keys(roles).map((value) => ({ value, label: roles[value] }))} />
            </Form.Item>
            <Form.Item label="工单范围" name="scope">
              <Input placeholder="填写单个工单编号，留空授权全部" />
            </Form.Item>
            <Form.Item
              label={edit?.id ? '重设密码（留空不变）' : '初始密码'}
              name="password"
              rules={[{ required: !edit?.id, min: 10, message: '请输入至少 10 位密码' }]}
            >
              <Input.Password autoComplete="new-password" />
            </Form.Item>
            <Form.Item name="active" label="启用账号" valuePropName="checked">
              <Switch />
            </Form.Item>
          </Form>
        </Modal>
      )}
    </section>
  )
}
export default function Admin(props: Props) {
  const { user } = props
  return (
    <Tabs
      items={[
        { key: 'master', label: '基础资料', children: <Master {...props} /> },
        ...(user.role === 'admin' ? [{ key: 'people', label: '人员与角色', children: <Directory /> }] : []),
        ...(!user.scope && ['admin', 'supervisor'].includes(user.role)
          ? [{ key: 'audit', label: '审计日志', children: <Directory audit /> }]
          : []),
      ]}
      destroyOnHidden
    />
  )
}
