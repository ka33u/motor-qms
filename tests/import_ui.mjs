// Use only the isolated test service. No trial installation URL overrides.
import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'

const origin = 'http://127.0.0.1:8821'
if ((await (await fetch(origin + '/api/health')).json()).test !== true) throw Error('仅允许独立测试库')
const password = process.env.DEMO_PASSWORD
if (!password) throw Error('Load DEMO_PASSWORD first')
const browser = await chromium.launch({ headless: true, channel: process.env.CHROME_CHANNEL || 'chrome' })
const errors = []
const run = 'UI-' + Date.now()
let p
const button = (name, scope = p) =>
  scope.getByRole('button', { name: new RegExp('^' + name.split('').join('\\s*') + '$') })
const go = (route) => p.goto(origin + '/#/' + route)
async function login(user, mobile = false) {
  p = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 960 },
    isMobile: mobile,
    hasTouch: mobile,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
  })
  p.setDefaultTimeout(8500)
  p.on('pageerror', (e) => errors.push(String(e)))
  p.on('response', (r) => {
    if (r.status() >= 400 && !r.url().endsWith('/me')) errors.push(r.status() + ' ' + r.url())
  })
  await p.goto(origin)
  await p.getByPlaceholder('请输入账号').fill(user)
  await p.getByPlaceholder('请输入密码').fill(password)
  await button('登录系统').click()
  await p.getByText('最近检验记录').waitFor()
}
async function apiAction(path, action, method = 'POST') {
  const [response] = await Promise.all([
    p.waitForResponse((r) => r.url() === origin + '/api/' + path && r.request().method() === method),
    action(),
  ])
  assert.equal(response.status(), 200, (await response.text()).slice(0, 400))
  return response.json()
}
async function download(link) {
  const [item] = await Promise.all([p.waitForEvent('download'), link.click()])
  return { name: item.suggestedFilename(), buffer: await fs.readFile(await item.path()) }
}
async function check(name) {
  await p.waitForLoadState('networkidle')
  const overflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  assert.ok(overflow < 2, name + ' overflow ' + overflow)
  await p.screenshot({ path: '.local/import-' + name + '.png', fullPage: true })
}
async function sheets() {
  await go('imports')
  for (const label of ['转轴加工检验', '轴承来料检验', '整机出厂试验']) {
    const xlsx = await download(p.getByRole('link', { name: new RegExp(label) }))
    assert.equal(xlsx.name, label + '.xlsx')
    assert.equal(xlsx.buffer.subarray(0, 2).toString(), 'PK')
  }
  const csv = await download(p.getByRole('link', { name: /模拟试验台导出/ }))
  assert.equal(csv.name, '模拟试验台导出.csv')
  const content = csv.buffer.toString('utf8').replaceAll('DEMO-', run + '-')
  const upload = (content) =>
    p
      .locator('.im-picker input[type=file]')
      .setInputFiles({ name: run + '.csv', mimeType: 'text/csv', buffer: Buffer.from(content) })
  const bad = await apiAction('imports/preview', () => upload(content.replace('Ω', 'A')))
  assert.equal(bad.errors, 1)
  const report = await download(button('下载错误行'))
  assert.match(report.buffer.toString('utf8'), /2,单位,.*Ω/)
  await button('取消导入').click()
  const preview = await apiAction('imports/preview', () => upload(content))
  assert.equal(preview.created, 2)
  assert.equal(preview.total, 6)
  await check('preview')
  const result = await apiAction('imports/confirm', () => button('确认导入').click())
  assert.equal(result.created, 2)
  await button('继续导入').click()
  const again = await apiAction('imports/preview', () => upload(content))
  assert.equal(again.duplicates, 2)
  const dupe = await apiAction('imports/confirm', () => button('确认并查看').click())
  assert.equal(dupe.created, 0)
  assert.deepEqual(dupe.records, result.records)
  await p.getByRole('tab', { name: '导入记录' }).click()
  await button(result.batch_no).click()
  const original = await download(p.getByRole('link', { name: '下载原件' }))
  assert.equal(original.buffer.toString('utf8'), content)
  await p.getByRole('button', { name: result.records[0].no, exact: true }).first().click()
  await p.getByText(run + '.csv', { exact: true }).waitFor()
  console.log(
    'PASS four downloads, bad-unit report, CSV preview, two motors, duplicate skip, linked original',
    result.batch_no
  )
}

async function registration() {
  await go('admin')
  await button('对象建档').click()
  const dialog = p.getByRole('dialog', { name: '对象建档' })
  const detail = p.getByRole('dialog', { name: '对象详情' })
  const supplement = p.getByRole('dialog', { name: '补录出厂编号' })
  await dialog.locator('input#code').fill(run)
  await dialog.locator('input#kind').fill('整机')
  await dialog.locator('input#work_order').fill('WO-' + run)
  await dialog.locator('input#model').fill('机型-' + run)
  const obj = await apiAction('objects', () => button('保存', dialog).click())
  assert.equal(obj.code, run)
  await button('补录出厂编号', detail).click()
  const serial = 'F-' + run
  await supplement.locator('input#serial_no').fill(serial)
  const updated = await apiAction('objects/' + obj.id + '/serial', () => button('保存', supplement).click())
  assert.equal(updated.id, obj.id)
  await detail.getByText(serial, { exact: true }).waitFor()
  await detail.locator('.ant-modal-close').click()
  await p.getByLabel('搜索基础资料').fill(serial)
  await p.locator('.ma-grid').getByText(serial, { exact: true }).waitFor()
  await button(run).click()
  await detail.getByText(serial, { exact: true }).waitFor()
  await detail.locator('.ant-modal-close').click()
  console.log('PASS object registration and factory number lookup', serial)
  await p.getByRole('button', { name: 'ERP 导入' }).click()
  const sample = await download(p.getByRole('link', { name: 'CSV 示例' }))
  const buffer = Buffer.from(sample.buffer.toString('utf8').replaceAll('ERP-', run + '-'))
  const preview = await apiAction('erp/preview', () =>
    p.locator('.ma-file input[type=file]').setInputFiles({ name: 'ERP.csv', mimeType: 'text/csv', buffer })
  )
  assert.equal(preview.errors, 0)
  assert.equal(preview.created, 7)
  const result = await apiAction('erp/confirm', () => button('确认导入').click())
  assert.equal(result.created, 7)
  await button(run + '-M-105').waitFor()
  console.log('PASS one-way ERP file import', result.created)
}

async function archive() {
  await go('imports/archive')
  await p.locator('input[name=code]').fill('S-002')
  await p.locator('input[name=date]').fill('2025-06-06')
  await p.locator('input[name=type]').fill('历史转轴检验')
  await p.locator('input[name=source]').fill(run)
  const original = Buffer.from('原件,日期,实测值\nS-002,2025-06-06,70.001\n')
  await p
    .locator('.im-picker input[type=file]')
    .setInputFiles({ name: '档案.csv', mimeType: 'text/csv', buffer: original })
  await check('archive-phone')
  const created = await apiAction('imports/archive', () => button('保存归档').click())
  await p.waitForURL('**/#/detail/' + created.id)
  await p.getByText('仅归档', { exact: true }).waitFor()
  await p.getByText('待补录', { exact: true }).waitFor()
  await button('补录检验').click()
  await p.locator('[data-raw="0"]').fill('70.001')
  const sheet = await apiAction('inspections/' + created.id, () => button('保存草稿').click(), 'PUT')
  assert.equal(sheet.id, created.id)
  assert.equal(sheet.status, '草稿')
  assert.equal(sheet.details['来源'], run)
  assert.equal(sheet.readings[0].raw, '70.001')
  await p.getByText('草稿', { exact: true }).first().waitFor()
  const linked = await download(p.getByLabel('下载 档案.csv'))
  assert.deepEqual(linked.buffer, original)
  await check('supplement-phone')
  console.log('PASS phone archive, supplement in place, byte-identical original', sheet.no)
}

try {
  await login('admin')
  await sheets()
  await registration()
  await login('inspector', true)
  await archive()
  assert.deepEqual(errors, [])
} catch (e) {
  console.error(errors, (await p.locator('body').innerText()).slice(-1400))
  await p.screenshot({ path: '.local/import-ui-error.png', fullPage: true })
  throw e
} finally {
  await browser.close()
}
