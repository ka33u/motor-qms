// Isolated PostgreSQL test service only. Never point this at the trial installation.
import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'

const origin = 'http://127.0.0.1:8821'
if ((await (await fetch(origin + '/api/health')).json()).test !== true) throw Error('仅允许独立测试库')
const password = process.env.DEMO_PASSWORD
if (!password) throw new Error('Set DEMO_PASSWORD for the isolated 8821 test server')
const browser = await chromium.launch({ headless: true, channel: process.env.CHROME_CHANNEL || 'chrome' })
const errors = []
const label = 'E2E-' + Date.now()
let current
async function login(user, width = 1400) {
  const p = await browser.newPage({
    viewport: { width, height: width === 390 ? 844 : 920 },
    isMobile: width === 390,
    hasTouch: width === 390,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
  })
  current = p
  p.setDefaultTimeout(7500)
  p.on('pageerror', (e) => errors.push(String(e)))
  p.on('response', (r) => {
    if (r.status() >= 400 && !r.url().endsWith('/me')) console.error(r.status(), r.url())
  })
  await p.goto(origin)
  await p.getByPlaceholder('请输入账号').fill(user)
  await p.getByPlaceholder('请输入密码').fill(password)
  await button(p, '登录系统').click()
  await p.getByText('最近检验记录').waitFor()
  return p
}
function button(p, name) {
  const loose = new RegExp('^' + name.split('').join('\\s*') + '$')
  return p.getByRole('button', { name: loose })
}
async function checkWidth(p) {
  assert.ok(
    await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
    'layout overflow on ' + p.url()
  )
}
async function go(p, route) {
  current = p
  await p.goto(origin + '/#/' + route)
}
function field(p, name) {
  return p.locator('label').filter({ hasText: name }).locator('input').first()
}
async function publish(p) {
  await p.locator('.qa-template').filter({ hasText: label }).filter({ hasText: '草稿' }).first().waitFor()
  await button(
    p.locator('.qa-template').filter({ hasText: label }).filter({ hasText: '草稿' }).first(),
    '发布'
  ).click()
  const confirm = p.locator('.ant-popconfirm-buttons .ant-btn-primary')
  const [response] = await Promise.all([
    p.waitForResponse((r) => r.url().endsWith('/publish')),
    confirm.click(),
  ])
  assert.equal(response.status(), 200)
  return response.json()
}
async function template(p) {
  await go(p, 'templates')
  await button(p, '新建模板').click()
  await field(p, '模板名称').fill(label)
  await field(p, '对象类别').fill('转轴')
  await field(p, '工序').fill(label)
  await field(p, '项目码').fill('X')
  await field(p, '项目名称').fill('虚构直径')
  await field(p, '单位').fill('mm')
  await field(p, '重复次数').fill('2')
  await field(p, /^下限$/).fill('0')
  await field(p, /^上限$/).fill('1')
  await checkWidth(p)
  await button(p, '保存模板草稿').click()
  const draft = await publish(p)
  assert.equal(draft.version, 1)
  console.log('PASS dynamic template', label, draft.version)
}
async function approve(p, id) {
  await go(p, 'detail/' + id)
  await button(p, '复核').click()
  await p.getByPlaceholder('填写处理意见或原因').fill(label + ' 流程检查')
  await button(p, '确认复核').click()
  await p.getByText('已审核', { exact: true }).first().waitFor()
}
async function run() {
  const supervisor = await login('supervisor')
  await template(supervisor)
  const inspector = await login('inspector', 390)
  await go(inspector, 'new')
  await field(inspector, '工序').fill(label)
  const code = inspector.getByPlaceholder('输入或扫描内部码 / 出厂编号')
  await code.fill('S-001')
  await code.press('Enter')
  const cell = (i) => inspector.locator('[data-raw="' + i + '"]')
  await cell(0).waitFor()
  assert.equal(await inspector.locator('[data-raw]').count(), 2)
  await cell(0).evaluate((el) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', '0\r\n1.001\r\n')
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  })
  assert.equal(await cell(0).inputValue(), '0')
  assert.equal(await cell(1).inputValue(), '1.001')
  await checkWidth(inspector)
  await button(inspector, '提交复核').click()
  await inspector.waitForURL(/detail\/\d+/)
  await inspector.getByText('待另一位质量主管复核').waitFor()
  await inspector.getByText('不合格', { exact: true }).first().waitFor()
  await checkWidth(inspector)
  const id = inspector.url().split('/').at(-1)
  console.log('PASS 390px mobile paste & submit', id)
  await approve(supervisor, id)
  await go(supervisor, 'templates')
  const card = supervisor.locator('.qa-template').filter({ hasText: label }).first()
  await button(card, '复制新版').click()
  await field(supervisor, /^上限$/).fill('1.1')
  await button(supervisor, '保存模板草稿').click()
  assert.equal((await publish(supervisor)).version, 2)
  current = inspector
  await inspector.reload()
  await button(inspector, '发起复检').click()
  await field(inspector, '复检原因').fill(label + ' 返工复检')
  await inspector.getByText(label + ' · V2').waitFor()
  await cell(0).fill('0')
  await cell(1).fill('1.001')
  await button(inspector, '提交复核').click()
  await inspector.waitForURL((url) => url.href.includes('/detail/') && url.href.split('/').at(-1) !== id)
  await inspector.getByText('待另一位质量主管复核').waitFor()
  const next = inspector.url().split('/').at(-1)
  const details = await (await inspector.request.get(origin + '/api/inspections/' + next)).json()
  assert.equal(details.result, '合格')
  assert.equal(String(details.parent_id), id)
  assert.equal(details.linked[0].result, '不合格')
  await approve(supervisor, next)
  console.log('PASS revision and linked reinspection', next)
  if (process.argv.includes('--workflow')) return
  await go(supervisor, 'trace/M-002')
  await supervisor.locator('.mt-tree').getByText('B-1211').waitFor()
  await supervisor.locator('.mt-time .ant-select').click()
  await supervisor.locator('.ant-select-item-option').filter({ hasText: '出厂时' }).click()
  await supervisor.locator('.mt-tree').getByText('B-1208').waitFor()
  await supervisor.locator('.mt-tree').getByText('B-1208').click()
  for (const [code, evidence] of [
    ['M-001', '确认装用'],
    ['M-002', '曾装后拆下'],
    ['M-003', '可能涉及'],
  ]) {
    const match = supervisor
      .locator('.mt-table tbody tr')
      .filter({ hasText: code })
      .getByText(evidence, { exact: true })
    await match.first().waitFor()
    assert.equal(await match.count(), 1)
  }
  await checkWidth(supervisor)
  console.log('PASS trace time and reverse evidence')
  await button(supervisor, '明细查询').click()
  await button(supervisor, '更多条件').click()
  await field(supervisor, '工序').fill(label)
  const [query] = await Promise.all([
    supervisor.waitForResponse((r) => r.url().includes('/readings?') && r.url().includes(label)),
    button(supervisor, '查询').click(),
  ])
  const found = await query.json()
  assert.equal(found.total, 4)
  await button(supervisor, '导出全部').click()
  const file = supervisor.getByText('下载文件')
  await file.waitFor()
  const [download] = await Promise.all([supervisor.waitForEvent('download'), file.click()])
  const data = await fs.readFile(await download.path())
  assert.equal(data.toString('utf8').trim().split(/\r?\n/).length, found.total + 1)
  console.log('PASS detail filter & full export', found.total, download.suggestedFilename())
}
try {
  await run()
  assert.deepEqual(errors, [])
} catch (e) {
  if (current) {
    console.error((await current.locator('body').innerText()).slice(-1400))
    await current.screenshot({ path: '.local/extended-error.png', fullPage: true })
  }
  throw e
} finally {
  await browser.close()
}
