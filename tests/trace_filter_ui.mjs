// Browser acceptance is deliberately limited to the isolated test service.
import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
const origin = 'http://127.0.0.1:8821'
if ((await (await fetch(origin + '/api/health')).json()).test !== true) throw Error('仅允许独立测试库')
const browser = await chromium.launch({ headless: true, channel: process.env.CHROME_CHANNEL || 'chrome' })
const page = await browser.newPage({
  baseURL: origin,
  viewport: { width: 1366, height: 930 },
  locale: 'zh-CN',
  timezoneId: 'Asia/Shanghai',
})
const key = 'FILTER-' + Date.now(),
  part = 'B-' + key
const errors = []
page.on('pageerror', (e) => errors.push(String(e)))
page.setDefaultTimeout(8500)
const section = page.locator('.mt-reverse')
const rows = section.locator('.mt-table tbody tr')
async function post(path, data) {
  const response = await page.request.post('/api/' + path, { data })
  assert.equal(response.status(), 200, (await response.text()).slice(0, 300))
  return response.json()
}
async function search(action) {
  const [response] = await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === '/api/trace/motors'),
    action(),
  ])
  assert.equal(response.status(), 200, await response.text())
  const data = await response.json()
  // Two different filters can both fill ten rows. Wait for the response's
  // actual evidence rows and an enabled form before submitting the next filter.
  await page.waitForFunction(
    (codes) => {
      const list = document.querySelector('.mt-reverse')
      const submit = list?.querySelector('button[type="submit"]')
      const actual = [...(list?.querySelectorAll('tbody tr button.link') || [])]
      return (
        submit &&
        !submit.disabled &&
        !submit.classList.contains('ant-btn-loading') &&
        actual.length === codes.length &&
        actual.every((el, i) => el.textContent.trim() === codes[i])
      )
    },
    data.items.map((item) => item.code)
  )
  return data
}
const button = (name) => section.getByRole('button', { name })
const download = async () => {
  const [file] = await Promise.all([page.waitForEvent('download'), section.getByText('导出反查结果').click()])
  return (await fs.readFile(await file.path(), 'utf8')).trim().split(/\r?\n/)
}
try {
  await post('login', { username: 'admin', password: process.env.DEMO_PASSWORD })
  await post('objects', { code: part, kind: '轴承', work_order: key, is_batch: true })
  const motor = (n) => key + '-' + String(n).padStart(2, '0')
  for (let i = 0; i < 12; i++) await post('objects', { kind: '整机', code: motor(i), work_order: key })
  await post('issues', { work_order: key, code: part, issued_at: '2025-05-05T10:00' })
  const args = { motor: motor(0), position: '驱动端' }
  const link = await post('assemblies', { ...args, part, time: '2025-05-01T10:00', action: '安装' })
  await post('assemblies', {
    ...args,
    current_id: link.item.id,
    time: '2025-05-03T00:00',
    reason: '测试拆出',
    action: '拆下',
  })
  await post('inspections', {
    code: part,
    details: { 抽样数: 1 },
    readings: [{ sample: '1', item_code: 'ID', raw: '70.001', unit: 'mm' }],
  })
  await page.goto('/#/trace/' + part)
  await rows.first().waitFor()
  assert.equal(await rows.count(), 10)
  const second = await search(() => section.locator('.ant-pagination-item-2').click())
  assert.equal(second.total, 12)
  await rows.getByText(motor(11), { exact: true }).waitFor()
  assert.equal((await download()).length, 13)
  const possible = await search(() => button(/可能涉及/).click())
  assert.equal(possible.unique, 11)
  assert.equal((await download()).length, 12)
  await page.setViewportSize({ width: 390, height: 844 })
  await search(() => button(/全部/).click())
  await section.getByLabel('反查开始日期').fill('2025-05-02')
  await section.getByLabel('反查结束日期').fill('2025-05-02')
  const historical = await search(() => button(/^筛\s*选$/).click())
  assert.equal(historical.unique, 1)
  await rows.getByText('曾装后拆下', { exact: true }).waitFor()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
  await rows.getByText(motor(0), { exact: true }).click()
  await page.getByText('其他时段装用件', { exact: true }).waitFor()
  await page.getByText('仅看整机及所选时点装用件', { exact: true }).click()
  await page.getByText('暂无匹配记录', { exact: true }).waitFor()
  assert.deepEqual(errors, [])
  console.log('PASS server-paged reverse trace, evidence and date filters, full CSV, 390px timeline scope')
} catch (e) {
  console.error(errors, (await page.locator('body').innerText()).slice(-900))
  throw e
} finally {
  await browser.close()
}
