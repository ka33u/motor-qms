// Run only against the isolated acceptance server launched by scripts/accept.sh.
import { chromium } from 'playwright'
import assert from 'node:assert/strict'

const origin = 'http://127.0.0.1:8821'
assert.equal((await (await fetch(origin + '/api/health')).json()).test, true, '仅可使用隔离测试服务')
const password = process.env.DEMO_PASSWORD
assert.ok(password, '缺少 DEMO_PASSWORD')
const browser = await chromium.launch({ headless: true, channel: process.env.CHROME_CHANNEL || 'chrome' })
const page = await browser.newPage({
  baseURL: origin,
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
  timezoneId: 'Asia/Shanghai',
  locale: 'zh-CN',
})
page.setDefaultTimeout(10000)
const reportUrl = origin + '/api/incidents/report'
const form = page.locator('.ir-report')
const submit = form.getByRole('button', { name: '提交异常' })
const title = '手机上报回归-' + Date.now()
const description = '现场发现转轴外观异常，具体位置见附件。'
const attachment = {
  name: '现场记录.csv',
  mimeType: 'text/csv',
  buffer: Buffer.from('项目,记录\n外观,划痕\n'),
}
const errors = []
let attempts = 0
page.on('pageerror', (e) => errors.push(e.message))
page.on('request', (r) => {
  if (r.url() === reportUrl && r.method() === 'POST') attempts++
})
const posted = () => page.waitForResponse((r) => r.url() === reportUrl && r.request().method() === 'POST')
const noOverflow = async () =>
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
const get = async (path) => {
  const response = await page.request.get('/api' + path)
  assert.equal(response.status(), 200)
  return response.json()
}
try {
  await page.goto('/')
  await page.getByPlaceholder('请输入账号').fill('inspector')
  await page.getByPlaceholder('请输入密码').fill(password)
  await page.getByRole('button', { name: '登录系统' }).click()
  await page.getByText('最近检验记录').waitFor()

  // Both deep links resolve the object and work order. A manual sheet search requires a matching number.
  const sheet = (await get('/inspections?q=S-001')).items.find((row) => row.code === 'S-001')
  assert.ok(sheet?.work_order)
  await page.goto('/#/incidents/object-S-001')
  await form.locator('.ir-linked').getByText(/S-001/).waitFor()
  assert.equal(await form.getByLabel('工单编号').inputValue(), sheet.work_order)
  await page.goto('/#/incidents/inspection-' + sheet.id)
  await form.locator('.ir-linked').getByText(sheet.no, { exact: false }).waitFor()
  assert.equal(await form.getByLabel('工单编号').inputValue(), sheet.work_order)
  await noOverflow()
  await form.getByRole('button', { name: '解除关联' }).click()
  await form.getByLabel('检验单号').fill(sheet.no)
  await form.getByLabel('检验单号').press('Enter')
  await form.locator('.ir-linked').getByText(sheet.no, { exact: false }).waitFor()
  await form.getByRole('button', { name: /取\s*消/ }).click()
  await page.getByRole('button', { name: '放弃并离开' }).click()
  await form.waitFor({ state: 'detached' })
  console.log('PASS 390px object and inspection links, work order and manual lookup')

  await page.goto('/#/incidents/new')
  await form.getByLabel('异常标题').fill(title)
  await form.getByLabel('异常描述').fill(description)
  await form.getByLabel('现场位置').fill('机加工一线')
  await form.getByLabel('影响数量').fill('0')
  const picker = form.getByLabel('选择现场文件')
  await picker.setInputFiles(attachment)
  const remove = form.getByRole('button', { name: '移除 ' + attachment.name })
  await remove.click()
  assert.equal(await remove.count(), 0)
  await picker.setInputFiles(attachment)
  await remove.waitFor()
  await noOverflow()
  await form.getByRole('button', { name: /取\s*消/ }).click()
  await page.getByRole('button', { name: '继续填写' }).click()
  assert.equal(await form.getByLabel('异常标题').inputValue(), title)
  assert.equal(attempts, 0)

  // Drop only the delivery to the application, after a genuine multipart POST has committed.
  await page.evaluate(() => {
    const original = window.fetch
    window.fetch = async (...args) => {
      const response = await original(...args)
      if (String(args[0]).endsWith('/api/incidents/report') && response.ok) {
        window.fetch = original
        await response.arrayBuffer()
        throw new TypeError('Failed to fetch')
      }
      return response
    }
  })
  const [committed] = await Promise.all([posted(), submit.click()])
  assert.equal(committed.status(), 200)
  const first = await committed.json()
  await form.getByText(/未收到服务器响应/).waitFor()
  assert.equal(await form.getByLabel('异常描述').inputValue(), description)
  await remove.waitFor()
  assert.equal(attempts, 1)
  const [retried] = await Promise.all([
    posted(),
    submit.evaluate((button) => {
      button.click()
      button.click()
    }),
  ])
  assert.equal(retried.status(), 200)
  const recovered = await retried.json()
  assert.equal(recovered.id, first.id)
  assert.equal(recovered.replayed, true)
  await page.waitForURL('**/#/incidents/' + first.id)
  await page.getByText(title, { exact: true }).first().waitFor()
  const detail = await get('/incidents/' + first.id)
  assert.ok(first.no)
  assert.equal(detail.no, first.no)
  assert.equal(detail.title, title)
  assert.equal(detail.description, description)
  assert.equal(detail.status, '待处理')
  assert.equal(detail.quantity, 0)
  assert.equal(detail.object_id, null)
  assert.equal(detail.inspection_id, null)
  assert.equal(detail.work_order, '')
  assert.deepEqual(
    detail.files.map((f) => [f.name, f.size]),
    [[attachment.name, attachment.buffer.length]]
  )
  const result = await get('/incidents?q=' + encodeURIComponent(title))
  assert.equal(result.total, 1)
  assert.equal(result.items[0].id, first.id)
  assert.equal(attempts, 2)
  assert.deepEqual(errors, [])
  console.log(
    'PASS 390px standalone report, CSV, leave guard, dropped response, double click and one saved incident'
  )
} catch (e) {
  console.error(errors, (await page.locator('body').innerText()).slice(-1200))
  await page.screenshot({ path: '.local/incident-report-error.png' })
  throw e
} finally {
  await browser.close()
}
