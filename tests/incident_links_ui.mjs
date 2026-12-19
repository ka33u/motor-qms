// Run with the isolated acceptance service from scripts/accept.sh.
import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const origin = 'http://127.0.0.1:8821'
const health = await fetch(origin + '/api/health', { redirect: 'error' })
assert.ok(health.ok)
assert.equal((await health.json()).test, true, '仅允许独立测试库')
const password = process.env.DEMO_PASSWORD
assert.ok(password, '缺少 DEMO_PASSWORD')
const browser = await chromium.launch({ headless: true, channel: process.env.CHROME_CHANNEL || 'chrome' })
const page = await browser.newPage({
  baseURL: origin,
  viewport: { width: 1440, height: 960 },
  locale: 'zh-CN',
  timezoneId: 'Asia/Shanghai',
})
page.setDefaultTimeout(10000)
const errors = []
page.on('pageerror', (e) => errors.push(e.message))
const links = page.locator('.incident-links')
const form = page.locator('.ir-report')
const info = page.locator('.inc-info')
const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const route = (path) => page.waitForURL(origin + '/#/' + path)
const title = '关联入口验收-' + Date.now()
const code = 'S-001'

async function checkSummary(incident) {
  const row = links.locator('[data-incident-id="' + incident.id + '"]')
  await row.getByText(incident.no, { exact: true }).waitFor()
  assert.ok((await row.innerText()).includes(title))
  await row.getByText('严重', { exact: true }).waitFor()
  await row.getByText('待处理', { exact: true }).waitFor()
  assert.ok((await links.locator('.incident-link-row').count()) <= 3)
  assert.ok(await links.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
  return row
}

async function checkAll(incident, filter, value, tag) {
  const [response] = await Promise.all([
    page.waitForResponse((r) => {
      const url = new URL(r.url())
      return (
        url.pathname === '/api/incidents' &&
        url.searchParams.get(filter) === String(value) &&
        url.searchParams.get('size') !== '3'
      )
    }),
    button(links, '查看全部').click(),
  ])
  await route('incidents/' + (filter === 'code' ? 'code-' : 'sheet-') + value)
  assert.equal(response.status(), 200)
  const { items } = await response.json()
  assert.ok(items.every((row) => row[filter] === value))
  await page.locator('.inc-tags').getByText(tag).waitFor()
  const row = page.locator('.inc-table [data-incident-id="' + incident.id + '"]')
  await row.getByText(title, { exact: true }).waitFor()
  await button(row, incident.no).click()
  await route('incidents/' + incident.id)
  await info.getByText(title, { exact: true }).waitFor()
}

try {
  await page.goto('/')
  await page.getByPlaceholder('请输入账号').fill('inspector')
  await page.getByPlaceholder('请输入密码').fill(password)
  await button(page, '登录系统').click()
  await page.getByText('最近检验记录').waitFor()
  const saved = await page.request.get('/api/inspections?q=' + code)
  assert.equal(saved.status(), 200)
  const sheet = (await saved.json()).items.find((item) => item.code === code && item.work_order)
  assert.ok(sheet?.id && sheet.no)
  await page.goto('/#/detail/' + sheet.id)
  await button(links, '提交异常').click()
  await route('incidents/inspection-' + sheet.id)
  await form.locator('.ir-linked').getByText(sheet.no).waitFor()
  await form.locator('.ir-linked').getByText(code).waitFor()
  assert.equal(await form.getByLabel('工单编号').inputValue(), sheet.work_order)
  await form.getByLabel('异常标题').fill(title)
  await form.getByLabel('异常描述').fill('检验时发现转轴表面有明显划痕。')
  await form.locator('label.ant-segmented-item').filter({ hasText: '严重' }).click()
  // Include seconds so earlier API tests within this same minute do not displace this report.
  const shanghai = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 19)
  await form.locator('input[type=datetime-local]').fill(shanghai)
  const [sent] = await Promise.all([
    page.waitForResponse(
      (r) => r.url() === origin + '/api/incidents/report' && r.request().method() === 'POST'
    ),
    button(form, '提交异常').click(),
  ])
  assert.equal(sent.status(), 200)
  const incident = await sent.json()
  assert.ok(incident.id && incident.no)
  await route('incidents/' + incident.id)
  await info.getByText(title, { exact: true }).waitFor()
  await button(info, code).waitFor()
  await button(info, sheet.no).click()
  await route('detail/' + sheet.id)
  const sheetRow = await checkSummary(incident)
  await page.emulateMedia({ media: 'print' })
  assert.equal(await links.isVisible(), false)
  await page.emulateMedia({ media: 'screen' })
  await button(sheetRow, '查看详情').click()
  await route('incidents/' + incident.id)
  await button(info, sheet.no).click()
  await checkAll(incident, 'inspection_id', sheet.id, '检验单 ' + sheet.no)
  console.log('PASS inspection prefill, submit, linked detail, print exclusion and filtered register')

  await page.setViewportSize({ width: 390, height: 844 })
  await button(info, code).click()
  await route('trace/' + code)
  const traceRow = await checkSummary(incident)
  await traceRow.getByText(incident.no, { exact: true }).click()
  await route('incidents/' + incident.id)
  await button(info, code).click()
  await checkAll(incident, 'code', code, '对象 ' + code)
  await button(info, code).click()
  await button(links, '提交异常').click()
  await route('incidents/object-' + code)
  await form.locator('.ir-linked').getByText(code).waitFor()
  assert.equal(
    await form
      .locator('.ir-linked')
      .getByText(/检验单/)
      .count(),
    0
  )
  assert.equal(await form.getByLabel('工单编号').inputValue(), sheet.work_order)
  assert.deepEqual(errors, [])
  console.log('PASS 390px trace summary, detail, filtered register and object-only prefill')
} catch (e) {
  console.error(errors, (await page.locator('body').innerText()).slice(-1400))
  await page.screenshot({ path: '.local/incident-links-error.png' })
  throw e
} finally {
  await browser.close()
}
