// Requires the private blank form for this optional integration test.
import { chromium } from 'playwright'
import assert from 'node:assert/strict'
const origin = 'http://127.0.0.1:8821'
const password = process.env.DEMO_PASSWORD
const file = process.env.HD02_SOURCE
assert.equal((await (await fetch(origin + '/api/health')).json()).test, true)
assert.ok(file && password)
const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome' })
const failures = []
let active
const button = (p, name) => p.getByRole('button', { name, exact: true })
const field = (p, text) => p.locator('label').filter({ hasText: text }).locator('input').first()
async function login(username, width = 1440) {
  const p = await browser.newPage({
    baseURL: origin,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    viewport: { width, height: width === 390 ? 844 : 960 },
    isMobile: width === 390,
    hasTouch: width === 390,
  })
  active = p
  p.setDefaultTimeout(10000)
  p.on('pageerror', (e) => failures.push(e.message))
  await p.goto('/')
  await p.getByPlaceholder('请输入账号').fill(username)
  await p.getByPlaceholder('请输入密码').fill(password)
  await button(p, '登录系统').click()
  await p.getByText('最近检验记录').waitFor()
  await p.goto('/#/templates')
  await p.locator('.qa-template').first().waitFor()
  return p
}
async function inspect(p, name) {
  await p.waitForTimeout(250)
  assert.ok(
    await p.evaluate(
      () =>
        document.documentElement.scrollWidth <= innerWidth + 1 &&
        [...document.querySelectorAll('.hd-picker .ant-modal-body,.hd-preview')].every(
          (el) => el.scrollWidth <= el.clientWidth + 1
        )
    )
  )
  await p.screenshot({ path: '.local/hd-' + name + '.png' })
}
try {
  const sup = await login('supervisor')
  const before = await (await sup.request.get('/api/templates')).json()
  const catalog = await (await sup.request.get('/api/hd02/catalog')).json()
  const shaft = catalog.sheets.find((s) => s.name === '转轴')
  const bearing = catalog.sheets.find((s) => s.name === '轴承')
  assert.ok(shaft?.items.length && bearing?.items.length, '该可选测试需要含转轴与轴承的本地空表')
  const size = bearing.items.length
  const index = bearing.items.findIndex((item) => item.unit)
  assert.ok(index >= 0, '需至少一个标注单位的轴承项目')
  await button(sup, '从部件原表新建').click()
  await sup.getByText('本机原表').waitFor()
  for (const warning of shaft.warnings) await sup.getByText(warning).waitFor()
  assert.equal(await sup.locator('.hd-preview tbody tr').count(), shaft.items.length)
  await inspect(sup, 'desktop')
  await sup.getByLabel('部件空白原表').setInputFiles(file)
  await sup.getByText('本次预览').waitFor()
  await sup
    .locator('.hd-shortcuts button')
    .filter({ hasText: /轴\s*承/ })
    .click()
  for (const ref of bearing.references) await sup.getByText(ref).waitFor()
  assert.equal(await sup.locator('.hd-preview tbody tr').count(), size)
  await button(sup, '带入模板编辑器').click()
  await sup.locator('.qa-template-rule').first().waitFor()
  assert.equal(await sup.locator('.qa-template-rule').count(), size)
  assert.equal((await (await sup.request.get('/api/templates')).json()).length, before.length)
  await inspect(sup, 'edit')
  const name = '原表验收-' + Date.now()
  await field(sup, '工序').fill(name)
  const [res] = await Promise.all([
    sup.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/templates')),
    button(sup, '保存模板草稿').click(),
  ])
  const draft = await res.json()
  assert.equal(draft.status, '草稿')
  assert.equal(draft.items[index].unit, bearing.items[index].unit)
  assert.equal(draft.items[index].min, null)
  assert.equal(draft.items[index].source_sha256, catalog.sha256)
  assert.equal(
    draft.items.map((i) => i.requirement).join('\n'),
    bearing.items.map((i) => i.requirement).join('\n')
  )
  const tile = sup.locator('.qa-template').filter({ hasText: name }).first()
  await tile.getByRole('button', { name: /发\s*布/ }).click()
  const [published] = await Promise.all([
    sup.waitForResponse((r) => r.url().endsWith('/publish')),
    sup.locator('.ant-popconfirm-buttons .ant-btn-primary').click(),
  ])
  assert.equal(published.status(), 200)
  const phone = await login('supervisor', 390)
  await button(phone, '从部件原表新建').click()
  await phone.getByText('本机原表').waitFor()
  await inspect(phone, 'phone')
  await button(phone, '带入模板编辑器').click()
  await phone.locator('.qa-template-rule').first().waitFor()
  assert.equal(await phone.locator('.qa-template-rule').count(), shaft.items.length)
  await inspect(phone, 'phone-edit')
  const p = await login('inspector', 390)
  assert.equal(await button(p, '从部件原表新建').count(), 0)
  await p.goto('/#/new')
  await field(p, '工序').fill(name)
  const code = p.getByPlaceholder('输入或扫描内部码 / 出厂编号')
  await code.fill('B-1208')
  await code.press('Enter')
  await p.locator('.qa-hd-details').waitFor()
  assert.equal(await field(p, '抽样数').inputValue(), '')
  await field(p, '送货数量').fill('20')
  await field(p, '检查水平').fill('模拟')
  await field(p, '质量水平 A类').fill('试填')
  await field(p, '抽样数').fill('2')
  await button(p, '生成读数').click()
  assert.equal(await p.locator('[data-raw]').count(), size * 2)
  await p.locator('[data-raw]').nth(index).fill('0')
  await p
    .locator('[data-raw]')
    .nth(index + size)
    .fill('1')
  await inspect(p, 'phone-entry')
  await button(p, '保存草稿').click()
  await p.waitForURL(/detail\/\d+/)
  const sheet = await (await p.request.get('/api/inspections/' + p.url().split('/').at(-1))).json()
  assert.equal(sheet.result, '待判定')
  assert.equal(sheet.release, '未放行')
  assert.equal(sheet.readings.length, size * 2)
  assert.equal(sheet.details['抽样数'], '2')
  assert.equal(sheet.details['质量水平 A类'], '试填')
  assert.equal(sheet.details['检查水平'], '模拟')
  assert.equal(sheet.readings[index].raw, '0')
  assert.equal(sheet.readings[index].source_ref, draft.items[index].source_ref)
  assert.deepEqual(failures, [])
  console.log(
    'PASS HD02 blank form catalog, private XLS upload, draft, publish, 390px picker and two-sample batch'
  )
} catch (e) {
  await active?.screenshot({ path: '.local/hd-failure.png' })
  console.error(failures, (await active?.locator('body').innerText())?.slice(-850))
  throw e
} finally {
  await browser.close()
}
