import { chromium } from 'playwright'
import assert from 'node:assert/strict'
const origin = 'http://127.0.0.1:8821'
if ((await (await fetch(origin + '/api/health')).json()).test !== true) throw Error('仅允许独立测试库')
const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome' })
const page = await browser.newPage({
  baseURL: origin,
  viewport: { width: 1366, height: 940 },
  locale: 'zh-CN',
  timezoneId: 'Asia/Shanghai',
})
const serial = Date.now()
const m = 'E2E-M-' + serial,
  a = 'E2E-A-' + serial,
  b = 'E2E-B-' + serial
const faults = []
page.on('pageerror', (e) => faults.push(String(e)))
page.setDefaultTimeout(5500)
const btn = (name) => page.getByRole('button', { name, exact: true })
const save = async (action) => {
  const send = btn('确认' + action)
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/assemblies') && r.request().method() === 'POST'),
    send.click(),
  ])
  assert.equal(response.status(), 200, await response.text())
}
const row = (v) => page.locator('tr').filter({ hasText: v })
try {
  const login = await page.request.post('/api/login', {
    data: { username: 'admin', password: process.env.DEMO_PASSWORD },
  })
  assert.equal(login.status(), 200)
  for (const code of [m, a, b]) {
    const res = await page.request.post('/api/objects', {
      data: { kind: code === m ? '整机' : '轴承', code, is_batch: code !== m },
    })
    assert.equal(res.status(), 200)
  }
  await page.goto('/#/assembly')
  const t = page.locator('input[type=datetime-local]')
  await page.getByPlaceholder('内部码或出厂编号').fill(m)
  await page.getByPlaceholder('部件号或内部批号').fill(a)
  await t.fill('2025-01-01T09:00')
  await save('安装')
  await row(a).getByText('更换', { exact: true }).click()
  await page.getByPlaceholder('部件号或内部批号').fill(b)
  await page.getByPlaceholder('请填写拆换原因').fill('模拟更换')
  await t.fill('2025-02-02T09:00')
  await save('更换')
  await row(b).getByText('在用').waitFor()
  await row(a).getByText('已拆下').waitFor()
  await row(b).getByText('拆下', { exact: true }).click()
  await page.getByPlaceholder('请填写拆换原因').fill('模拟拆卸')
  await t.fill('2025-03-03T09:00')
  await save('拆下')
  await row(b).getByText('已拆下').waitFor()
  console.log('PASS install, replace and remove on desktop')
  await page.goto('/#/admin')
  await page.getByText('人员与角色', { exact: true }).click()
  await btn('新增人员').click()
  const modal = page.locator('.ant-modal')
  const username = 'qa' + serial
  await modal.locator('input#username').fill(username)
  await modal.locator('input#name').fill('模拟检验员')
  await modal.locator('input#password').fill(process.env.DEMO_PASSWORD)
  await modal.locator('.ant-btn-primary').click()
  await row(username).waitFor()
  await page.getByText('审计日志', { exact: true }).click()
  await row(username).waitFor()
  await page.getByPlaceholder('操作人、动作或对象').fill(m)
  await page.getByPlaceholder('操作人、动作或对象').press('Enter')
  await row(m).getByText('更换', { exact: true }).waitFor()
  await row(m).filter({ hasText: '更换' }).getByText('详情').click()
  await modal.getByText('变更前').waitFor()
  assert.ok((await modal.innerText()).includes('模拟更换'))
  console.log('PASS create account and check before/after audit')
  assert.deepEqual(faults, [])
} catch (e) {
  console.error(faults, (await page.locator('body').innerText()).slice(-1050))
  await page.screenshot({ path: '.local/assembly-error.png' })
  throw e
} finally {
  await browser.close()
}
