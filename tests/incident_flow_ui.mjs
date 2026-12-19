import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
const baseURL = 'http://127.0.0.1:8821'
const health = await (await fetch(baseURL + '/api/health', { redirect: 'error' })).json()
assert.equal(health.test, true, '仅允许隔离测试服务')
const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome' })
const errors = []
const account = async (username, phone = false) => {
  const page = await browser.newPage({
    baseURL,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 960 },
    isMobile: phone,
    hasTouch: phone,
  })
  page.setDefaultTimeout(8000)
  page.on('pageerror', (e) => errors.push(e.message))
  const login = await page.request.post('/api/login', {
    data: { username, password: process.env.DEMO_PASSWORD },
  })
  assert.equal(login.status(), 200)
  await page.goto('/')
  await page.getByText('最近检验记录').waitFor()
  return page
}
const btn = (page, name) => page.getByRole('button', { name, exact: true })
const fit = async (page) =>
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
async function act(page, action, note, expect, assignee) {
  await btn(page.locator('.inc-actions'), action).click()
  const modal = page.getByRole('dialog')
  if (assignee) {
    await modal.locator('.ant-select').click()
    await page.locator('.ant-select-item-option').filter({ hasText: assignee }).click()
  }
  if (note) await modal.getByLabel('操作说明').fill(note)
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/incidents/') && r.request().method() === 'POST'),
    modal.locator('.ant-btn-primary').click(),
  ])
  assert.equal(response.status(), 200, await response.text())
  await modal.waitFor({ state: 'hidden' })
  await page.locator('.inc-number').getByText(expect, { exact: true }).waitFor()
}
const title = '装配工位模拟记录-' + Date.now()
const snap = async (page, name) => {
  await fit(page)
  await page.screenshot({ path: '.local/daily-' + name + '.png' })
}
let p, s
try {
  p = await account('assembler', true)
  await snap(p, 'home')
  await btn(p.locator('.inc-strip'), '提交异常').click()
  const form = p.locator('.ir-report')
  await form.getByLabel('异常标题').fill(title)
  await form.getByLabel('异常描述').fill('现场发现异响，已通知班长。')
  await form.locator('.ir-severity[data-level="紧急"]').click()
  await form.getByLabel('现场位置').fill('装配一线')
  await form.getByLabel('影响数量').fill('2')
  await form.getByLabel('临时措施').fill('暂停该工位作业，现场复核。')
  await form.getByLabel('选择现场文件').setInputFiles({
    name: '现场.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('项目,结果\n检查,待确认\n'),
  })
  await p.evaluate(() => scrollTo(0, 0))
  assert.equal(await form.locator('input[type=file]:visible').count(), 0)
  await snap(p, 'submit')
  await p.screenshot({ path: '.local/daily-form.png', fullPage: true })
  const [created] = await Promise.all([
    p.waitForResponse((r) => r.url().endsWith('/api/incidents/report')),
    btn(form, '提交异常').click(),
  ])
  assert.equal(created.status(), 200)
  const { id, no } = await created.json()
  const path = '/#/incidents/' + id
  await p.locator('.inc-info').getByText(title).waitFor()
  const [file] = await Promise.all([p.waitForEvent('download'), p.getByLabel('下载 现场.csv').click()])
  assert.equal(await readFile(await file.path(), 'utf8'), '项目,结果\n检查,待确认\n')
  s = await account('supervisor')
  await snap(s, 'desktop-home')
  await btn(s.locator('nav'), '每日异常').click()
  await s.locator('.inc-table tbody tr').first().waitFor()
  await snap(s, 'register')
  const search = s.getByLabel('异常关键词')
  await search.fill(no)
  const [q] = await Promise.all([
    s.waitForResponse((r) => r.url().includes('/api/incidents?') && r.url().includes(no)),
    search.press('Enter'),
  ])
  assert.equal((await q.json()).total, 1)
  const [csv] = await Promise.all([
    s.waitForEvent('download'),
    s.getByText('导出清单', { exact: true }).click(),
  ])
  const content = await readFile(await csv.path(), 'utf8')
  assert.ok(content.includes(title) && content.includes(no))
  await btn(s.locator('.inc-table'), no).click()
  await act(s, '指派负责人', '请装配员确认现场', '处理中', 'assembler')
  await p.goto('/#/home')
  await p.locator('.inc-home-nums button').filter({ hasText: '待我处理' }).click()
  await p.locator('.inc-table').getByText(title).waitFor()
  await snap(p, 'phone-register')
  await btn(p.locator('.inc-table'), no).click()
  await act(p, '提交处理结果', '已完成首次检查', '待复核')
  await s.reload()
  await act(s, '退回处理', '请补充复测结果', '处理中')
  await p.reload()
  await p.locator('.inc-history').getByText('请补充复测结果').waitFor()
  await act(p, '提交处理结果', '已复测并记录结果', '待复核')
  await s.goto(path)
  await s.reload()
  await act(s, '复核关闭', '复测记录已核验', '已关闭')
  assert.equal(await s.locator('.inc-history li').count(), 6)
  await snap(s, 'closed')
  await p.reload()
  await p.locator('.inc-number').getByText('已关闭').waitFor()
  await snap(p, 'phone-closed')
  await btn(p, '返回台账').click()
  await p.locator('.inc-register').waitFor()
  await fit(p)
  const readonly = await account('service')
  assert.equal(await readonly.locator('.inc-strip').getByText('提交异常').count(), 0)
  await readonly.goto(path)
  await readonly.locator('.inc-info').getByText(title).waitFor()
  assert.equal(await readonly.locator('.inc-actions button').count(), 1)
  assert.deepEqual(errors, [])
  console.log(
    'PASS daily submission from home, evidence, search, CSV, assignment, return, review and mobile detail'
  )
} catch (e) {
  for (const [n, t] of [
    ['worker', p],
    ['supervisor', s],
  ])
    if (t) await t.screenshot({ path: '.local/daily-failure-' + n + '.png' })
  console.error(errors)
  throw e
} finally {
  await browser.close()
}
