// Browser acceptance against the short-lived PostgreSQL test server started by scripts/accept.sh.
import { chromium } from 'playwright'
import assert from 'node:assert/strict'

const origin = 'http://127.0.0.1:8821'
assert.equal((await (await fetch(origin + '/api/health')).json()).test, true, '仅可使用隔离测试服务')
const password = process.env.DEMO_PASSWORD
assert.ok(password, '缺少 DEMO_PASSWORD')
const browser = await chromium.launch({ headless: true, channel: process.env.CHROME_CHANNEL || 'chrome' })
const p = await browser.newPage({
  baseURL: origin,
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
  locale: 'zh-CN',
  timezoneId: 'Asia/Shanghai',
})
p.setDefaultTimeout(10000)
const errors = []
const creates = []
const uploads = []
const button = (name, scope = p) =>
  scope.getByRole('button', { name: new RegExp('^' + name.split('').join('\\s*') + '$') })
const cell = (i) => p.locator('[data-raw="' + i + '"]')
const file = (name) => ({ name, mimeType: 'text/csv', buffer: Buffer.from('原始记录,0\n') })
const data = async (id) => {
  const response = await p.request.get('/api/inspections/' + id)
  assert.equal(response.status(), 200)
  return response.json()
}
const urlId = () => Number(p.url().split('/').at(-1))
const noOverflow = async () =>
  assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1))
const submitResponse = () =>
  p.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/submit'))
const paste = async (value) =>
  cell(0).evaluate((el, text) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', text)
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  }, value)
p.on('pageerror', (error) => errors.push(error.message))
p.on('request', (request) => {
  if (request.method() === 'POST' && request.url() === origin + '/api/inspections') creates.push(request)
})
try {
  await p.goto('/')
  await p.getByPlaceholder('请输入账号').fill('inspector')
  await p.getByPlaceholder('请输入密码').fill(password)
  await button('登录系统').click()
  await p.getByText('最近检验记录').waitFor()
  await p.goto('/#/new/S-001')
  await cell(0).waitFor()

  // Invalid bulk input must not partially overwrite the table. Permit correction and undo.
  await paste('0\r\n非数字\r\n')
  const modal = p.getByRole('dialog')
  await modal.getByText(/第 2 行.*尚未写入/).waitFor()
  assert.equal(await cell(0).inputValue(), '')
  assert.equal(await button('写入读数', modal).isDisabled(), true)
  await modal.locator('textarea').fill('0\n70.001')
  await noOverflow()
  await button('写入读数', modal).click()
  await modal.waitFor({ state: 'hidden' })
  assert.equal(await cell(0).inputValue(), '0')
  assert.equal(await cell(1).inputValue(), '70.001')
  await button('撤销粘贴').click()
  assert.equal(await cell(0).inputValue(), '')
  await paste('0\t70.002')
  assert.equal(await cell(1).inputValue(), '70.002')
  await button('检验中心', p.locator('.qa-screen')).click()
  await button('继续编辑').click()
  assert.equal(await cell(0).inputValue(), '0')
  assert.ok(p.url().endsWith('#/new/S-001'))
  console.log('PASS 390px invalid paste, correction, zero, undo and navigation guard')

  // Let the first upload commit, then fail before the second reaches the server.
  await p.route(/\/api\/inspections\/\d+\/files$/, async (route) => {
    const request = route.request()
    if (request.method() === 'POST') {
      uploads.push(request.url())
      if (uploads.length === 2) {
        await route.fulfill({ status: 503, json: { detail: '模拟第二份附件中断' } })
        return
      }
      if (uploads.length === 3) {
        const result = await route.fetch()
        assert.equal(result.status(), 200)
        await route.abort('failed')
        return
      }
    }
    await route.continue()
  })
  await p.locator('input[multiple]').setInputFiles([file('原件甲.csv'), file('原件乙.csv')])
  await button('保存草稿').click()
  await p.waitForURL(/#\/detail\/\d+$/)
  const id = urlId()
  const failure = p.locator('.qa-sheet-error')
  await failure.getByText(/模拟第二份附件中断/).waitFor()
  await noOverflow()
  await button('重试上传').click()
  await failure.getByText(/未收到服务器响应/).waitFor()
  assert.equal((await (await p.request.get('/api/inspections/' + id + '/files')).json()).length, 2)
  await button('重试上传').click()
  await p.getByLabel('下载 原件乙.csv').waitFor()
  assert.equal(creates.length, 1)
  assert.deepEqual(uploads, Array(4).fill(origin + '/api/inspections/' + id + '/files'))
  const attachments = await (await p.request.get('/api/inspections/' + id + '/files')).json()
  assert.deepEqual(
    attachments.map((f) => f.name),
    ['原件甲.csv', '原件乙.csv']
  )
  console.log('PASS partial upload recovery uses one draft, retries only pending files')

  // A concurrent edit must not be silently approved by an operator viewing the previous version.
  const draft = await data(id)
  const note = '并发修改-' + Date.now()
  const revised = await p.request.put('/api/inspections/' + id, {
    data: { ...draft, details: { ...draft.details, 备注: note } },
  })
  assert.equal(revised.status(), 200)
  const updated = await revised.json()
  assert.notEqual(draft.updated_at, updated.updated_at)
  const [conflict] = await Promise.all([submitResponse(), button('提交复核').click()])
  assert.equal(conflict.request().postDataJSON().updated_at, draft.updated_at)
  assert.equal(conflict.status(), 409)
  assert.equal((await data(id)).status, '草稿')
  await button('加载最新版本').click()
  await p.getByText(note, { exact: true }).waitFor()
  const [accepted] = await Promise.all([submitResponse(), button('提交复核').click()])
  assert.equal(accepted.request().postDataJSON().updated_at, updated.updated_at)
  assert.equal(accepted.status(), 200)
  await p.getByText('待另一位质量主管复核').waitFor()
  console.log('PASS stale submit blocked until explicit refresh with new version')

  // An empty required value can be drafted but cannot be submitted. Correct that draft in place.
  await p.goto('/#/new/S-002')
  await cell(0).waitFor()
  const [missing] = await Promise.all([submitResponse(), button('提交复核').click()])
  assert.equal(missing.status(), 422)
  await p.waitForURL(/#\/detail\/\d+$/)
  const second = urlId()
  const original = await data(second)
  assert.equal(original.status, '草稿')
  assert.equal(missing.request().postDataJSON().updated_at, original.updated_at)
  await button('编辑').click()
  await cell(0).fill('70.008')
  const [saved, resubmitted] = await Promise.all([
    p.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith('/inspections/' + second)),
    submitResponse(),
    button('提交复核').click(),
  ])
  assert.equal(saved.request().postDataJSON().updated_at, original.updated_at)
  assert.equal(resubmitted.request().postDataJSON().updated_at, (await saved.json()).updated_at)
  assert.equal(resubmitted.status(), 200)
  await p.getByText('待另一位质量主管复核').waitFor()
  assert.equal(creates.length, 2)
  assert.equal(urlId(), second)
  console.log('PASS failed submit and correction retain the same inspection and latest version')

  // Emulate a plant HTTP origin where getRandomValues is available but randomUUID is not.
  // Drop the browser response only after the real service has committed the POST.
  await p.goto('/#/new')
  const processName = '录入重试-' + Date.now()
  await p.locator('label').filter({ hasText: '工序' }).locator('input').fill(processName)
  const code = p.getByPlaceholder('输入或扫描内部码 / 出厂编号')
  await code.fill('S-001')
  await code.press('Enter')
  await cell(0).fill('70.009')
  await p.evaluate(() =>
    Object.defineProperty(crypto, 'randomUUID', { value: undefined, configurable: true })
  )
  const requests = []
  let committed
  await p.route(origin + '/api/inspections', async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    requests.push(route.request().postDataJSON())
    if (requests.length > 1) return route.continue()
    const res = await route.fetch()
    committed = await res.json()
    await route.abort('failed')
  })
  await button('保存草稿').click()
  await failure.getByText(/暂未收到建单确认/).waitFor()
  assert.ok(committed.id)
  assert.match(
    requests[0].client_request_id,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
  )
  assert.notEqual(requests[0].client_request_id, creates[1].postDataJSON().client_request_id)
  assert.equal((await data(committed.id)).readings[0].raw, '70.009')
  const createResponse = () =>
    p.waitForResponse((r) => r.request().method() === 'POST' && r.url() === origin + '/api/inspections')
  await cell(0).fill('70.111')
  const [changed] = await Promise.all([createResponse(), button('保存草稿').click()])
  assert.equal(changed.status(), 409)
  const link = p.getByRole('link', { name: '查看原单' })
  await link.waitFor()
  assert.equal(await link.getAttribute('href'), '#/detail/' + committed.id)
  assert.equal((await data(committed.id)).readings[0].raw, '70.009')
  assert.equal(await cell(0).inputValue(), '70.111')
  await cell(0).fill('70.009')
  const [replay] = await Promise.all([createResponse(), button('提交复核').click()])
  assert.equal(replay.status(), 200)
  assert.equal((await replay.json()).replayed, true)
  await p.waitForURL(/#\/detail\/\d+$/)
  await failure.getByText(/已找回检验单/).waitFor()
  assert.equal(urlId(), committed.id)
  assert.equal(requests.length, 3)
  assert.equal(new Set(requests.map((r) => r.client_request_id)).size, 1)
  assert.deepEqual(requests[0], requests[2])
  assert.equal((await data(committed.id)).status, '草稿')
  const list = await (await p.request.get('/api/inspections', { params: { process: processName } })).json()
  assert.equal(list.total, 1)
  assert.equal(list.items[0].id, committed.id)
  console.log(
    'PASS dropped POST response recovered with one UUID, one draft and no silent edits or submission'
  )
  assert.deepEqual(errors, [])
} catch (error) {
  console.error(errors, (await p.locator('body').innerText()).slice(-1200))
  await p.screenshot({ path: '.local/entry-guard-error.png' })
  throw error
} finally {
  await browser.close()
}
