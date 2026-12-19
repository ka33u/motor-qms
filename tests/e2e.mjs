import QRCode from 'qrcode'
import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
const origin = 'http://127.0.0.1:8821'
if ((await (await fetch(origin + '/api/health')).json()).test !== true) throw Error('仅允许独立测试库')
const password = process.env.DEMO_PASSWORD
if (!password) throw Error('Load DEMO_PASSWORD first')
const browser = await chromium.launch({ headless: true, channel: process.env.CHROME_CHANNEL || 'chrome' })
const events = []
let p
async function login(user, width = 1440) {
  const page = await browser.newPage({
    viewport: { width, height: width < 600 ? 844 : 960 },
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
  })
  page.setDefaultTimeout(5500)
  p = page
  page.on('pageerror', (e) => events.push(String(e)))
  page.on('response', (r) => {
    if (r.status() >= 400 && !r.url().endsWith('/me')) console.log(r.status(), r.url())
  })
  await p.goto(origin)
  await p.getByPlaceholder('请输入账号').fill(user)
  await p.getByPlaceholder('请输入密码').fill(password)
  await p.getByRole('button', { name: '登录系统' }).click()
  await p.getByText('最近检验记录').waitFor()
}
const button = (name) => p.getByRole('button', { name, exact: true })
const check = async (name) => {
  await p.waitForLoadState('networkidle')
  await p.screenshot({ path: '.local/' + name + '.png', fullPage: true })
  const overflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  assert.ok(overflow < 2, name + ' horizontal overflow ' + overflow)
}
try {
  await login('inspector')
  await check('home')
  await button('新建检验').click()
  const code = p.getByPlaceholder('输入或扫描内部码 / 出厂编号')
  await code.fill('S-001')
  await code.press('Enter')
  const dia = p.locator('[data-raw="0"]')
  await dia.fill('70.006')
  await dia.press('Enter')
  assert.equal(await p.locator('[data-raw="1"]').evaluate((el) => el === document.activeElement), true)
  const original = Buffer.from('S-001,70.006,mm\n')
  await p
    .locator('input[multiple]')
    .setInputFiles({ name: '加工检验.csv', mimeType: 'text/csv', buffer: original })
  await check('shaft')
  await button('保存草稿').click()
  await p.waitForURL(/detail\/\d+/)
  await p.getByText('加工检验.csv', { exact: true }).waitFor()
  const no = (await p.locator('body').innerText()).match(/JY-\d+-\d+/)[0]
  await button('提交复核').click()
  await p.getByText('待另一位质量主管复核').waitFor()
  await login('supervisor')
  await button('检验中心').click()
  const search = p.getByPlaceholder('单号、对象编号或工单')
  await search.fill(no)
  await search.press('Enter')
  await button(no).click()
  await button('复核').click()
  await p.getByPlaceholder('填写处理意见或原因').fill('已核对原始记录。判据待配置，不放行。')
  await button('确认复核').click()
  await p.getByText('已审核', { exact: true }).first().waitFor()
  const [download] = await Promise.all([
    p.waitForEvent('download'),
    p.getByLabel('下载 加工检验.csv').click(),
  ])
  assert.deepEqual(await fs.readFile(await download.path()), original)
  await check('approved')
  console.log('PASS shaft workflow', no)
  await login('admin', 390)
  await check('home-mobile')
  await button('扫码追溯').click()
  await button('扫码').click()
  await p
    .getByLabel('二维码照片')
    .setInputFiles({ name: 'qr.png', mimeType: 'image/png', buffer: await QRCode.toBuffer('M-001') })
  await p.locator('.mt-summary h2').getByText('M-001').waitFor()
  await button('显示对象二维码').click()
  await p.locator('.ant-popover .ant-qrcode').waitFor()
  console.log('PASS phone QR recognition')
  await p.goto(origin + '/#/new/S-001')
  await p.locator('[data-raw="0"]').waitFor()
  await check('entry-mobile')
  for (const route of [
    'inspections',
    'templates',
    ...(process.env.FULL
      ? ['trace/M-001', 'trace/B-1208', 'imports', 'imports/archive', 'assembly', 'admin']
      : []),
  ]) {
    await p.goto(origin + '/#/' + route)
    await p.waitForTimeout(300)
    await check('mobile-' + route.replace('/', '-'))
  }
  assert.deepEqual(events, [])
  console.log('PASS phone layout')
} catch (e) {
  console.error(events, (await p.locator('body').innerText()).slice(-1200))
  await p.screenshot({ path: '.local/error.png' })
  throw e
} finally {
  await browser.close()
}
