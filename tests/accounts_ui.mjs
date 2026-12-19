import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { chromium } from 'playwright'

const origin = 'http://127.0.0.1:8821'
assert.equal((await (await fetch(origin + '/api/health')).json()).test, true, '仅允许独立测试库')
const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome' })
const pageOpts = { baseURL: origin, locale: 'zh-CN', timezoneId: 'Asia/Shanghai' }
const admin = await browser.newPage({ ...pageOpts, viewport: { width: 1440, height: 960 } })
const mobile = await browser.newPage({
  ...pageOpts,
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
})
const other = await browser.newContext({ baseURL: origin })
const errors = []
for (const p of [admin, mobile]) {
  p.setDefaultTimeout(6500)
  p.on('pageerror', (e) => errors.push(String(e)))
}
const secret = () => randomBytes(16).toString('hex')
const username = 'qc_' + Date.now()
const initial = secret(),
  password = secret(),
  reset = secret()
const btn = (p, name) => p.getByRole('button', { name, exact: true })
const menu = async (p, title) => {
  await btn(p, '账号菜单').click()
  await p.getByText(title, { exact: true }).click()
}
const noOverflow = async (p) =>
  assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1))
const login = async (value) => {
  await mobile.getByPlaceholder('请输入账号').fill(username)
  await mobile.getByPlaceholder('请输入密码').fill(value)
  await btn(mobile, '登录系统').click()
}
const row = admin.locator('tr').filter({ hasText: username })
const dialog = admin.getByRole('dialog')
const save = () => dialog.locator('.ant-btn-primary').click()
const change = () => btn(mobile, '修改密码并退出').click()
try {
  const loginAdmin = await admin.request.post('/api/login', {
    data: { username: 'admin', password: process.env.DEMO_PASSWORD },
  })
  assert.equal(loginAdmin.status(), 200)
  await admin.goto('/')
  await menu(admin, '账户管理')
  await btn(admin, '新增人员').click()
  await dialog.locator('#username').fill(username)
  await dialog.locator('#name').fill('一号工位')
  await dialog.locator('#scope').fill('WO-086')
  await dialog.locator('#password').fill(initial)
  await save()
  await row.getByText('待改密').waitFor()
  await dialog.waitFor({ state: 'hidden' })
  await admin.screenshot({ path: '.local/accounts-desktop.png' })
  await mobile.goto('/')
  await login(initial)
  await mobile.getByText('首次登录请修改临时密码').waitFor()
  assert.equal((await mobile.request.get('/api/home')).status(), 403)
  await noOverflow(mobile)
  await mobile.locator('#account_current_password').fill('incorrect')
  await mobile.locator('#account_new_password').fill(password)
  await mobile.locator('#account_confirm').fill(initial)
  await change()
  await mobile.getByText('两次输入的密码不一致').waitFor()
  await mobile.locator('#account_confirm').fill(password)
  await change()
  await mobile.getByText('当前密码不正确').waitFor()
  await mobile.locator('#account_current_password').fill(initial)
  await change()
  await login(password)
  await mobile.getByText('最近检验记录').waitFor()
  const second = await other.request.post('/api/login', { data: { username, password } })
  assert.equal(second.status(), 200)
  await menu(mobile, '个人账户')
  await mobile.getByText('有效会话 2 个').waitFor()
  await noOverflow(mobile)
  await mobile.waitForTimeout(400)
  await mobile.screenshot({ path: '.local/account-phone.png' })
  await btn(mobile, '退出其他会话').click()
  await btn(mobile, '确认退出').click()
  await mobile.getByText('有效会话 1 个').waitFor()
  assert.equal((await other.request.get('/api/me')).status(), 401)
  assert.equal((await mobile.request.get('/api/me')).status(), 200)
  await admin.setViewportSize({ width: 390, height: 844 })
  await btn(admin, '刷新列表').click()
  await row.getByText('1 个', { exact: true }).waitFor()
  await noOverflow(admin)
  await admin.screenshot({ path: '.local/accounts-phone.png' })
  await btn(row, '更多操作 ' + username).click()
  await admin.getByText('重置密码', { exact: true }).click()
  await dialog.locator('#password').fill(reset)
  await dialog.locator('#confirm').fill(reset)
  await save()
  await dialog.waitFor({ state: 'hidden' })
  assert.equal((await mobile.request.get('/api/me')).status(), 401)
  await mobile.reload()
  await login(reset)
  await mobile.getByText('首次登录请修改临时密码').waitFor()
  await row.getByText('编辑', { exact: true }).click()
  await dialog.getByRole('switch').click()
  await save()
  await row.getByText('停用', { exact: true }).waitFor()
  assert.equal((await mobile.request.get('/api/me')).status(), 401)
  assert.deepEqual(errors, [])
  console.log('PASS accounts, first login, mobile validation, session revocation, reset and disabling')
} finally {
  await browser.close()
}
