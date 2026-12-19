import Assembly from './Assembly'
import Admin from './Admin'
import Account from './Account'
import Trace from './Trace'
import Imports from './Imports'
import { createRoot } from 'react-dom/client'
import { useState, useEffect, lazy, Suspense } from 'react'
import { App, Button, ConfigProvider, Input, Drawer, Spin, Alert, Empty, Tag, Form, Dropdown } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import {
  LayoutDashboard,
  ClipboardCheck,
  Layers,
  FolderUp,
  Network,
  Database,
  LogOut,
  Menu,
  ChevronRight,
  ArrowRight,
  ArrowUpRight,
  ScanLine,
  Plus,
  FileUp,
  Files,
  ClipboardClock,
  TriangleAlert,
  CircleAlert,
  FilePenLine,
  CalendarDays,
  KeyRound,
  UserRound,
  Users,
  ChevronDown,
  Search,
  PanelLeftClose,
  PanelLeftOpen,
  Hexagon,
  Activity,
} from 'lucide-react'
import { api, send, roles, Props, dateTime, mayLeave } from './api'
import { Motor } from './Motor'
import Inspection from './Inspection'
import './style.css'
import './incidents.css'

const Incidents = lazy(() => import('./Incidents'))
const reporting = (param: string) =>
  param === 'new' || param.startsWith('inspection-') || param.startsWith('object-')
const incidentWriter = (user: any) => ['admin', 'inspector', 'supervisor', 'assembler'].includes(user.role)

const nav: any[] = [
  ['home', '工作台', LayoutDashboard],
  ['inspections', '检验中心', ClipboardCheck],
  ['incidents', '每日异常', CircleAlert],
  ['imports', '导入与归档', FolderUp],
  ['assembly', '装配与换件', Layers],
  ['trace', '质量追溯', Network],
  ['templates', '检验模板', Files],
  ['admin', '基础资料与管理', Database],
]
const title: any = {
  ...Object.fromEntries(nav.map(([id, name]) => [id, name])),
  new: '新建检验',
  detail: '检验单详情',
}
function decodeParam(encoded: string) {
  try {
    return decodeURIComponent(encoded)
  } catch {
    return ''
  }
}
function go(page: string, param = '') {
  location.hash = '/' + page + (param ? '/' + encodeURIComponent(param) : '')
}
function Logo() {
  return (
    <div className="brand">
      <span className="mark">
        <Hexagon size={36} strokeWidth={2.2} />
        <Activity size={20} strokeWidth={2.6} />
      </span>
      <div>
        电机质量管理<small>MOTOR QMS</small>
      </div>
    </div>
  )
}
function Login({ login }: any) {
  const [fail, error] = useState(''),
    [busy, set] = useState(false)
  return (
    <div className="gate">
      <section>
        <Logo />
        <div className="login-art">
          <Motor />
          <h1>电机检验与质量追溯</h1>
          <p>来料检验　/　加工检验　/　出厂试验　/　装配追溯</p>
        </div>
        <span>质量管理系统　·　V1.2</span>
      </section>
      <main>
        <div className="signin">
          <Logo />
          <h1>登录工作台</h1>
          <p className="muted">请使用分配的账号登录系统</p>
          <Form
            layout="vertical"
            onFinish={async (data) => {
              set(true)
              error('')
              try {
                login(await send('/login', data))
              } catch (e: any) {
                error(e.message)
              } finally {
                set(false)
              }
            }}
          >
            <Form.Item name="username" label="账号" rules={[{ required: true, message: '请输入账号' }]}>
              <Input
                size="large"
                autoComplete="username"
                prefix={<UserRound size={17} />}
                placeholder="请输入账号"
              />
            </Form.Item>
            <Form.Item name="password" label="密码" rules={[{ required: true, message: '请输入密码' }]}>
              <Input.Password
                size="large"
                autoComplete="current-password"
                prefix={<KeyRound size={17} />}
                placeholder="请输入密码"
              />
            </Form.Item>
            {fail && <Alert type="error" title={fail} />}
            <Button size="large" type="primary" loading={busy} block htmlType="submit">
              登录系统
            </Button>
          </Form>
        </div>
      </main>
    </div>
  )
}
function Home({ user, go }: Props) {
  const [data, set] = useState<any>(),
    [error, fail] = useState(''),
    [query, write] = useState('')
  useEffect(() => {
    api('/home')
      .then(set)
      .catch((e) => fail(e.message))
  }, [])
  if (error) return <Alert type="error" title={error} />
  if (!data) return <Spin />
  return (
    <div className="stack dash">
      <section className="stats">
        {['本人草稿', '待复核', '异常', '待补录'].map((label, i) => {
          const Icon = [FilePenLine, ClipboardClock, TriangleAlert, FolderUp][i]
          return (
            <button className={'stat s' + i} key={label} onClick={() => go('inspections', label)}>
              <span className="stat-icon">
                <Icon size={22} />
              </span>
              <div>
                {i === 2 ? '检验不合格' : label}
                <b>{data.counts[i]}</b>
              </div>
              <ArrowUpRight size={17} />
            </button>
          )
        })}
      </section>
      {data.incidents && (
        <section className="card inc-strip">
          <button className="inc-home-title" onClick={() => go('incidents')}>
            <CircleAlert size={19} />
            每日异常 <ChevronRight size={15} />
          </button>
          <div className="inc-home-nums">
            {[
              ['today', '今日发生'],
              ['pending', '全部未结'],
              ['assigned', '待我处理'],
              ['urgent', '紧急未结'],
            ].map(([key, label]) => (
              <button key={key} onClick={() => go('incidents', key)}>
                {label}
                <b className={key === 'urgent' && data.incidents[key] ? 'inc-red' : ''}>
                  {data.incidents[key]}
                </b>
              </button>
            ))}
          </div>
          {incidentWriter(user) && (
            <Button icon={<Plus size={16} />} onClick={() => go('incidents', 'new')}>
              提交异常
            </Button>
          )}
        </section>
      )}
      <div className="home-body">
        <section className="card recent">
          <div className="between">
            <h3>最近检验记录</h3>
            <Button type="link" onClick={() => go('inspections')}>
              全部记录 <ArrowRight size={15} />
            </Button>
          </div>
          {data.recent.length ? (
            <div className="scroller">
              <table className="records">
                <thead>
                  <tr>
                    {['检验单号', '对象编号', '检验类型', '检验员', '单据状态', '更新时间'].map((v) => (
                      <th key={v}>{v}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {data.recent.map((r: any) => (
                    <tr key={r.id} onClick={() => go('detail', String(r.id))}>
                      <td>
                        <button className="link">{r.no}</button>
                      </td>
                      <td>{r.code}</td>
                      <td>{r.template_name}</td>
                      <td>{r.inspector}</td>
                      <td>
                        <Status text={r.status} />
                      </td>
                      <td className="muted">{dateTime(r.updated_at).slice(5)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty description="还没有检验记录" />
          )}
        </section>
        <aside className="stack">
          <section className="lookup card">
            <h3>快速追溯</h3>
            <Motor />
            <Input.Search
              allowClear
              size="large"
              placeholder="整机、零件或批号"
              value={query}
              onChange={(e) => write(e.target.value)}
              enterButton={<Search size={17} />}
              onSearch={(v) => go('trace', v.trim())}
            />
            {user.demo && (
              <div className="example">
                试查{' '}
                {['M-001', 'B-1208', 'S-001'].map((c) => (
                  <button key={c} className="link" onClick={() => go('trace', c)}>
                    {c}
                  </button>
                ))}
              </div>
            )}
          </section>
          <section className="card fast">
            <h3>常用功能</h3>
            {nav
              .filter(([k]) => ['assembly', 'templates', 'admin'].includes(k))
              .map(([key, label, Icon]) => (
                <button key={key} onClick={() => go(key)}>
                  <Icon size={17} />
                  {label}
                  <ChevronRight size={16} />
                </button>
              ))}
          </section>
        </aside>
      </div>
    </div>
  )
}
function Status({ text }: any) {
  return (
    <Tag
      bordered={false}
      color={
        ({ 草稿: 'default', 待复核: 'orange', 已审核: 'green', 已退回: 'red', 仅归档: 'purple' } as any)[text]
      }
    >
      {text}
    </Tag>
  )
}
function Shell() {
  const { message } = App.useApp()
  const [user, login] = useState<any>(undefined),
    [path, set] = useState(location.hash),
    [account, showAccount] = useState(false),
    [drawer, toggle] = useState(false),
    [mini, collapse] = useState(false)
  const [, raw, encoded = ''] = path.split('/'),
    page = title[raw] ? raw : 'home',
    param = decodeParam(encoded)
  useEffect(() => {
    api('/me')
      .then(login)
      .catch(() => login(null))
    const expire = () => {
        showAccount(false)
        login(null)
      },
      change = (event: HashChangeEvent) => {
        const hash = new URL(event.newURL).hash
        if (
          !mayLeave(() => {
            location.hash = hash
          })
        ) {
          history.replaceState(history.state, '', event.oldURL)
          toggle(false)
          return
        }
        set(location.hash)
        toggle(false)
        window.scrollTo(0, 0)
      }
    window.addEventListener('expired', expire)
    window.addEventListener('hashchange', change)
    return () => {
      window.removeEventListener('expired', expire)
      window.removeEventListener('hashchange', change)
    }
  }, [])
  if (user === undefined) return <Spin fullscreen />
  if (!user) return <Login login={login} />
  function signOut() {
    showAccount(false)
    login(null)
    go('home')
  }
  async function logout() {
    try {
      await send('/logout', {})
      signOut()
    } catch (e: any) {
      message.error(e.message)
    }
  }
  const profile = <Account user={user} close={() => showAccount(false)} exit={signOut} />
  if (user.must_change) return profile
  const active = ['new', 'detail'].includes(page) ? 'inspections' : page
  const writable = ['admin', 'inspector', 'supervisor'].includes(user.role)
  const incidentPage = page === 'incidents'
  const incidentTitle = reporting(param) ? '提交异常' : /^\d+$/.test(param) ? '异常单详情' : '每日异常'
  const side = (
    <div className="side-content">
      <Logo />
      {nav.map(([key, label, Icon], i) =>
        key === 'imports' && !writable ? null : (
          <div key={key}>
            {[0, 4, 6].includes(i) && (
              <div className="side-label">{i === 0 ? '日常检验' : i === 4 ? '质量追溯' : '系统管理'}</div>
            )}
            <button
              className={active === key ? 'chosen' : ''}
              title={label}
              onClick={() => {
                go(key)
                toggle(false)
              }}
            >
              <Icon size={19} />
              <span>{label}</span>
            </button>
          </div>
        )
      )}
      <footer>
        <span className="light" /> <span>本地服务在线</span>
      </footer>
    </div>
  )
  const props = { user, page, param, go }
  return (
    <div className={'layout' + (mini ? ' mini' : '')}>
      {account && profile}
      <nav>{side}</nav>
      <Drawer
        size={235}
        closable={false}
        placement="left"
        styles={{ body: { padding: 0 } }}
        open={drawer}
        onClose={() => toggle(false)}
      >
        {side}
      </Drawer>
      <main className="workspace">
        <header>
          <button className="mobile" aria-label="导航菜单" onClick={() => toggle(true)}>
            <Menu size={21} />
          </button>
          <button className="desktop" aria-label="收起导航" onClick={() => collapse(!mini)}>
            {mini ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}
          </button>
          <span className="crumb">
            检验与追溯系统 <ChevronRight size={14} /> {title[page]}
          </span>
          <div className="grow" />
          {user.demo && <span className="demo">模拟数据</span>}
          <Dropdown
            trigger={['click']}
            menu={{
              items: [
                {
                  key: 'me',
                  icon: <UserRound size={15} />,
                  label: '个人账户',
                  onClick: () => showAccount(true),
                },
                ...(user.role === 'admin' && !user.scope
                  ? [
                      {
                        key: 'people',
                        icon: <Users size={15} />,
                        label: '账户管理',
                        onClick: () => go('admin', 'people'),
                      },
                    ]
                  : []),
                { type: 'divider' },
                {
                  key: 'out',
                  icon: <LogOut size={14} />,
                  label: '退出登录',
                  onClick: () => {
                    if (mayLeave(logout)) void logout()
                  },
                },
              ],
            }}
          >
            <button className="profile" aria-label="账号菜单">
              <b>{user.name.slice(0, 1)}</b>
              <span>
                {user.name}
                <small>{roles[user.role]}</small>
              </span>
              <ChevronDown size={14} />
            </button>
          </Dropdown>
        </header>
        <div className="content">
          <div className={'title-bar' + (incidentPage ? ' inc-heading' : '')}>
            <div>
              <h1>{incidentPage ? incidentTitle : title[page]}</h1>
              {page === 'home' && (
                <div className="today">
                  <CalendarDays size={15} />
                  {new Date().toLocaleDateString('zh-CN', {
                    weekday: 'long',
                    year: 'numeric',
                    month: 'long',
                    day: 'numeric',
                  })}
                </div>
              )}
            </div>
            {incidentPage && incidentTitle === '每日异常' && incidentWriter(user) && (
              <Button type="primary" icon={<Plus size={17} />} onClick={() => go('incidents', 'new')}>
                提交异常
              </Button>
            )}
            {page === 'home' && (
              <div className="main-actions">
                {writable && (
                  <>
                    <Button type="primary" icon={<Plus size={18} />} onClick={() => go('new')}>
                      新建检验
                    </Button>
                    <Button icon={<FileUp size={17} />} onClick={() => go('imports', 'archive')}>
                      上传报告
                    </Button>
                  </>
                )}
                <Button icon={<ScanLine size={18} />} onClick={() => go('trace', 'scan')}>
                  扫码追溯
                </Button>
              </div>
            )}
          </div>
          {page === 'home' ? (
            <Home {...props} />
          ) : page === 'incidents' ? (
            <Suspense fallback={<Spin />}>
              <Incidents {...props} />
            </Suspense>
          ) : page === 'trace' ? (
            <Trace {...props} />
          ) : page === 'imports' ? (
            <Imports {...props} />
          ) : page === 'assembly' ? (
            <Assembly {...props} />
          ) : page === 'admin' ? (
            <Admin
              {...props}
              refreshUser={() =>
                api('/me')
                  .then(login)
                  .catch((e) => message.error(e.message))
              }
            />
          ) : (
            <Inspection {...props} />
          )}
        </div>
      </main>
    </div>
  )
}
createRoot(document.getElementById('root')!).render(
  <ConfigProvider
    locale={zhCN}
    theme={{
      token: {
        colorPrimary: '#155bdb',
        colorText: '#192941',
        colorBorder: '#d9e1ea',
        borderRadius: 7,
        controlHeight: 36,
        fontFamily: 'Inter, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif',
      },
    }}
  >
    <App>
      <Shell />
    </App>
  </ConfigProvider>
)
