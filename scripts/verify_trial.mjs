// Non-destructive smoke check of the simulated trial. No inspection or attachment writes.
import { chromium } from 'playwright'
import assert from 'node:assert/strict'
const origin = 'http://127.0.0.1:8820'
const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome' })
let session
try {
  const p = await browser.newPage({
    viewport: { width: 1440, height: 960 },
    baseURL: origin,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
  })
  const errors = []
  p.on('pageerror', (e) => errors.push(e.message))
  const health = await (await p.request.get('/api/health')).json()
  assert.equal(health.status, 'ok')
  await p.goto('/')
  await p.getByPlaceholder('请输入账号').waitFor()
  await p.screenshot({ path: '.local/login.png' })
  await p.getByPlaceholder('请输入账号').fill('admin')
  await p.getByPlaceholder('请输入密码').fill(process.env.DEMO_PASSWORD)
  await p.getByRole('button', { name: '登录系统' }).click()
  await p.getByText('模拟数据').waitFor()
  session = p.request
  await p.getByText('最近检验记录').waitFor()
  await p.screenshot({ path: '.local/trial-home.png' })
  await p.locator('.inc-strip').getByRole('button', { name: '提交异常' }).click()
  await p.getByLabel('异常标题').waitFor()
  await p.screenshot({ path: '.local/trial-report.png', fullPage: true })
  await p.setViewportSize({ width: 390, height: 844 })
  await p.getByText('现场附件', { exact: true }).scrollIntoViewIfNeeded()
  assert.equal(await p.locator('.ir-tools input:visible').count(), 0)
  assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1))
  await p.screenshot({ path: '.local/trial-report-phone.png' })
  await p
    .locator('.ir-report')
    .getByRole('button', { name: /取\s*消/ })
    .click()
  await p.locator('.inc-register').waitFor()
  await p.locator('.inc-register .ant-spin-spinning').waitFor({ state: 'hidden' })
  await p.screenshot({ path: '.local/trial-incidents-phone.png' })
  assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1))
  await p.setViewportSize({ width: 1440, height: 960 })
  await p.goto('/#/home')
  await p.getByText('最近检验记录').waitFor()
  await p.getByRole('button', { name: '账号菜单' }).click()
  await p.getByText('账户管理', { exact: true }).click()
  await p.getByRole('button', { name: '新增人员' }).waitFor()
  await p.locator('tr').filter({ hasText: 'admin' }).getByText('本人').waitFor()
  await p.locator('.ant-dropdown:visible').waitFor({ state: 'hidden' })
  await p.screenshot({ path: '.local/trial-accounts.png' })
  await p.setViewportSize({ width: 390, height: 844 })
  await p.waitForTimeout(400)
  await p.screenshot({ path: '.local/trial-accounts-phone.png' })
  if (await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)) {
    console.log(
      await p.evaluate(() =>
        Array.from(document.querySelectorAll('body *'))
          .filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1)
          .slice(0, 10)
          .map((el) => [el.tagName, el.className, el.getBoundingClientRect().right])
      )
    )
  }
  assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1))
  await p.getByRole('button', { name: '账号菜单' }).click()
  await p.getByText('个人账户', { exact: true }).click()
  await p.getByText(/本次登录有效至/).waitFor()
  await p
    .getByRole('dialog')
    .getByRole('button', { name: /取\s*消/ })
    .click()
  await p.getByRole('dialog').waitFor({ state: 'hidden' })
  await p.setViewportSize({ width: 1440, height: 960 })
  await p.goto('/#/home')
  await p.getByRole('button', { name: 'B-1208', exact: true }).click()
  await p.getByText('曾装后拆下', { exact: true }).first().waitFor()
  const count = await p.locator('.mt-table tbody tr').count()
  assert.equal(count, 3)
  await p.screenshot({ path: '.local/trial-trace.png', fullPage: true })
  await p.setViewportSize({ width: 390, height: 844 })
  await p.screenshot({ path: '.local/trial-phone.png' })
  const lastMotor = p.locator('.mt-table tbody tr').last()
  await lastMotor.scrollIntoViewIfNeeded()
  assert.ok(await p.evaluate(() => window.scrollY > 0))
  assert.ok(await lastMotor.evaluate((el) => el.getBoundingClientRect().bottom <= window.innerHeight + 1))
  assert.equal(await p.locator('.mt-summary').count(), 1)
  await p.screenshot({ path: '.local/trial-phone-motors.png' })
  await p.goto('/#/trace/F-55-001')
  await p.locator('.mt-tree').getByText('S-001').first().waitFor()
  const timeline = await p.locator('.mt-timeline li').count()
  assert.ok(timeline >= 3)
  if (process.env.CHECK_HD02) {
    await p.setViewportSize({ width: 1440, height: 960 })
    await p.goto('/#/templates')
    await p.getByRole('button', { name: '从部件原表新建' }).click()
    await p.getByText('本机原表').waitFor()
    const catalog = await (await p.request.get('/api/hd02/catalog')).json()
    const rowsFor = (name) => catalog.sheets.find((s) => s.name === name).items.length
    await p.getByText(new RegExp(catalog.populated + ' 张含项目.*' + catalog.item_count + ' 项')).waitFor()
    assert.equal(await p.locator('.hd-preview tbody tr').count(), rowsFor('转轴'))
    await p.waitForTimeout(400)
    await p.screenshot({ path: '.local/trial-original-form.png' })
    await p
      .locator('.hd-shortcuts button')
      .filter({ hasText: /轴\s*承/ })
      .click()
    assert.equal(await p.locator('.hd-preview tbody tr').count(), rowsFor('轴承'))
    await p.setViewportSize({ width: 390, height: 844 })
    await p.screenshot({ path: '.local/trial-original-form-mobile.png' })
    console.log('Trial mapping available in read-only preview')
  }
  assert.deepEqual(errors, [])
  console.log('Trial ready', health, 'reverse rows', count, 'timeline', timeline)
} finally {
  if (session) await session.post('/api/logout')
  await browser.close()
}
