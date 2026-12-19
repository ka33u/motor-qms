// Real exports against a dedicated user in the isolated acceptance database only.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { chromium } from 'playwright'

const origin = 'http://127.0.0.1:8821'
if ((await (await fetch(origin + '/api/health')).json()).test !== true) throw Error('仅允许独立测试库')
const password = process.env.DEMO_PASSWORD
if (!password) throw Error('Load DEMO_PASSWORD first')
const browser = await chromium.launch({ headless: true, channel: process.env.CHROME_CHANNEL || 'chrome' })
const page = await browser.newPage({
  baseURL: origin,
  viewport: { width: 1440, height: 960 },
  locale: 'zh-CN',
  timezoneId: 'Asia/Shanghai',
})
page.setDefaultTimeout(9000)
const errors = []
page.on('pageerror', (e) => errors.push(e.message))
const key = 'export-' + Date.now()
const query = page.locator('.mq')
const history = page.locator('.mq-history')
const field = (label) => query.locator('label').filter({ hasText: label }).locator('input').first()
const button = (scope, label) =>
  scope.getByRole('button', { name: new RegExp('^' + label.split('').join('\\s*') + '$') })
async function post(path, data) {
  const response = await page.request.post('/api/' + path, { data })
  assert.equal(response.status(), 200, 'POST ' + path + ' ' + response.status())
  return response.json()
}
async function openQuery() {
  await page.goto('/#/trace')
  await button(page, '明细查询').click()
  await button(query, '导出记录').waitFor()
}
async function waitForSearch(action) {
  const [response] = await Promise.all([
    page.waitForResponse((r) => {
      const url = new URL(r.url())
      return url.pathname === '/api/readings' && url.searchParams.get('process') === key
    }),
    action(),
  ])
  assert.equal(response.status(), 200)
  const params = new URL(response.url()).searchParams
  for (const [name, value] of Object.entries({
    process: key,
    instrument: key,
    min: '0',
    q: 'S-001',
    sort: 'value',
    order: 'asc',
    page: '1',
  })) {
    assert.equal(params.get(name), value)
  }
  assert.equal((await response.json()).total, 1)
}
async function submitExport() {
  const [response] = await Promise.all([
    page.waitForResponse(
      (r) => new URL(r.url()).pathname === '/api/exports' && r.request().method() === 'POST'
    ),
    button(query, '导出全部').click(),
  ])
  assert.equal(response.status(), 200)
  const data = await response.json()
  await query.getByText('下载文件', { exact: true }).waitFor()
  return data.id
}
async function download(scope) {
  const [item] = await Promise.all([
    page.waitForEvent('download'),
    scope.getByText('下载文件', { exact: true }).click(),
  ])
  return fs.readFile(await item.path())
}
try {
  await post('login', { username: 'admin', password })
  await post('people', {
    username: key,
    name: '导出历史试用',
    password,
    role: 'engineer',
    scope: 'WO-086',
    must_change: false,
  })
  await post('inspections', {
    code: 'S-001',
    process: key,
    readings: [{ item_code: 'DIA_DE', unit: 'mm', raw: '70.006', instrument: key }],
  })
  await post('login', { username: key, password })
  await openQuery()
  await button(query, '导出记录').click()
  await history.getByText('暂无导出记录').waitFor()
  await page.locator('.mq-history-panel .ant-drawer-close').click()
  await history.waitFor({ state: 'hidden' })
  await query.locator('.mq-results .ant-select').click()
  await page.locator('.ant-select-item-option:visible').filter({ hasText: '实测数值' }).click()
  await button(query, '切换为升序').click()
  await button(query, '更多条件').click()
  await field('对象、单号或工单').fill('S-001')
  await field('量具编号').fill(key)
  await field('工序').fill(key)
  await field('实测下限').fill('0')
  await waitForSearch(() => button(query, '查询').click())
  const original = await submitExport()
  const first = await download(query)
  assert.ok(first.toString('utf8').includes(key))

  // Leave the query, discard all React state and push our original job onto the next page.
  await page.goto('/#/home')
  await page.reload()
  await page.getByText('最近检验记录').waitFor()
  for (let i = 0; i < 10; i++) await post('exports', { instrument: key, sort: 'inspected_at', order: 'desc' })
  await openQuery()
  assert.equal(await query.getByText('下载文件', { exact: true }).count(), 0)
  await button(query, '导出记录').click()
  await history.locator('.ant-pagination-item-2').click()
  const originalRow = history.locator('[data-export-id="' + original + '"]')
  await originalRow.getByText('已完成', { exact: true }).waitFor()
  assert.ok((await originalRow.innerText()).includes(key))
  await originalRow.getByText('实测数值升序', { exact: true }).waitFor()
  await originalRow.getByText('1 条明细', { exact: true }).waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  assert.ok(
    await history.evaluate(
      (el) => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth + 1
    )
  )
  const restored = await download(originalRow)
  assert.deepEqual(restored, first)
  await waitForSearch(() => button(originalRow, '恢复筛选').click())
  await history.waitFor({ state: 'hidden' })
  assert.equal(await field('工序').inputValue(), key)
  assert.equal(await field('实测下限').inputValue(), '0')
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
  assert.notEqual(await submitExport(), original)
  assert.deepEqual(await download(query), first)
  assert.deepEqual(errors, [])
  console.log('PASS export history, desktop page 2, 390px recovery, original bytes and restored filters/sort')
} catch (e) {
  console.error(errors, (await page.locator('body').innerText()).slice(-1000))
  throw e
} finally {
  await browser.close()
}
