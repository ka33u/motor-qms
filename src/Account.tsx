import { useEffect, useState } from 'react'
import { Alert, App, Button, Form, Input, Modal } from 'antd'
import { KeyRound, LogOut, ShieldCheck } from 'lucide-react'
import { api, dateTime, roles, send } from './api'
import './account.css'

export function ConfirmPassword({ name = 'new_password' }: { name?: string }) {
  return (
    <Form.Item
      name="confirm"
      label="确认新密码"
      dependencies={[name]}
      rules={[
        { required: true, message: '请再次输入新密码' },
        ({ getFieldValue }) => ({
          validator(_, value) {
            return !value || getFieldValue(name) === value
              ? Promise.resolve()
              : Promise.reject(new Error('两次输入的密码不一致'))
          },
        }),
      ]}
    >
      <Input.Password autoComplete="new-password" maxLength={256} />
    </Form.Item>
  )
}

export const passwordRules = [
  { required: true, min: 10, max: 256, whitespace: true, message: '请输入 10 至 256 位密码，不能全为空格' },
]

type Info = { session_count: number; expires: string }
type Options = { user: any; close: () => void; exit: () => void }
export default function Account({ user, close, exit }: Options) {
  const { message, modal } = App.useApp()
  const [info, setInfo] = useState<Info>()
  const [error, fail] = useState('')
  const [saving, setSaving] = useState(false)
  const forced = user.must_change
  useEffect(() => {
    if (forced) return
    const controller = new AbortController()
    api<Info>('/account', { signal: controller.signal })
      .then(setInfo)
      .catch((e) => {
        if (!controller.signal.aborted) fail(e.message)
      })
    return () => controller.abort()
  }, [forced])
  function otherSessions() {
    modal.confirm({
      title: '退出其他会话？',
      content: '其他浏览器将需要重新登录，请先确认已保存工作。当前会话会保留。',
      okText: '确认退出',
      async onOk() {
        try {
          const { revoked } = await send('/account/logout-others', {})
          message.success('已退出 ' + revoked + ' 个其他会话')
          setInfo(await api<Info>('/account'))
        } catch (e: any) {
          fail(e.message)
        }
      },
    })
  }
  async function submit({ current_password, new_password }: any) {
    if (saving) return
    fail('')
    setSaving(true)
    try {
      await send('/account/password', { current_password, new_password })
      message.success('密码已修改，请使用新密码登录')
      exit()
    } catch (e: any) {
      fail(e.message)
    } finally {
      setSaving(false)
    }
  }
  async function logout() {
    try {
      await send('/logout', {})
      exit()
    } catch (e: any) {
      fail(e.message)
    }
  }
  return (
    <Modal
      open
      width={480}
      footer={null}
      mask={{ closable: false }}
      closable={!forced && !saving}
      title={forced ? '首次登录请修改临时密码' : '个人账户'}
      onCancel={close}
      keyboard={!forced && !saving}
    >
      <div className="account-heading">
        <div className="account-badge">
          <ShieldCheck size={23} />
        </div>
        <div>
          <strong>
            {user.name} · {user.username}
          </strong>
          <div className="muted">
            {roles[user.role]}　{user.scope || '全部工单'}
          </div>
        </div>
      </div>
      {forced ? (
        <Alert type="info" showIcon title="输入分配的临时密码，设置个人密码后重新登录。" />
      ) : (
        <div className="between account-sessions">
          <span>
            {info ? '有效会话 ' + info.session_count + ' 个' : '正在读取会话'}
            {info && <small className="muted">本次登录有效至 {dateTime(info.expires)}</small>}
          </span>
          <Button
            size="small"
            icon={<LogOut size={14} />}
            disabled={!info || info.session_count <= 1 || saving}
            onClick={otherSessions}
          >
            退出其他会话
          </Button>
        </div>
      )}
      <Form layout="vertical" name="account" className="account-form" onFinish={submit} requiredMark={false}>
        <input hidden readOnly value={user.username} autoComplete="username" />
        {!forced && <h3>修改密码</h3>}
        <Form.Item
          name="current_password"
          label={forced ? '临时密码' : '当前密码'}
          rules={[{ required: true, message: '请输入当前密码' }]}
        >
          <Input.Password autoComplete="current-password" maxLength={256} />
        </Form.Item>
        <Form.Item name="new_password" label="新密码" rules={passwordRules}>
          <Input.Password
            autoComplete="new-password"
            placeholder="至少 10 位，须与当前密码不同"
            maxLength={256}
          />
        </Form.Item>
        <ConfirmPassword />
        {error && <Alert type="error" title={error} showIcon />}
        <p className="muted">改密后所有会话将退出，请先保存已填写的检验记录。</p>
        <div className="account-controls">
          <Button onClick={forced ? logout : close} disabled={saving}>
            {forced ? '退出登录' : '取消'}
          </Button>
          <Button icon={<KeyRound size={16} />} type="primary" htmlType="submit" loading={saving}>
            修改密码并退出
          </Button>
        </div>
      </Form>
    </Modal>
  )
}
