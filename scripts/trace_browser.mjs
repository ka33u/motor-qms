// Invoked by acceptance_ops only, against its temporary loopback service.
import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const [api, prefix, quantity, workers, rounds] = process.argv.slice(2)
assert.match(api, /^http:\/\/127\.0\.0\.1:\d+\/api\/$/)
assert.equal(process.env.QMS_DB, 'quality_test_ops')
const concurrent = Number(workers)
const origin = new URL(api).origin
const password = process.env.DEMO_PASSWORD
const browser = await chromium.launch({ headless: true, channel: process.env.CHROME_CHANNEL || 'chrome' })
const errors = []
const pages = []
const inputSelector = '.mt-header input'
const startMarks = []
const times = { M: [], B: [] }
const p = (values, rank) =>
  [...values].sort((a, b) => a - b)[Math.ceil((values.length * rank) / 100) - 1].toFixed(2)

try {
  // Each user has a distinct account, session, browser context, and renderer.
  // Login and opening the quality portal precede the timed operation.
  for (let i = 0; i < concurrent; i++) {
    const context = await browser.newContext({
      baseURL: origin,
      viewport: { width: 1440, height: 960 },
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
    })
    const login = await context.request.post('/api/login', { data: { username: 'perf' + i, password } })
    assert.equal(login.status(), 200)
    const page = await context.newPage()
    page.on('pageerror', (e) => errors.push(String(e)))
    page.setDefaultTimeout(12000)
    pages.push(page)
  }
  await Promise.all(
    pages.map(async (page) => {
      await page.goto('/#/trace')
      await page.locator(inputSelector).waitFor()
      await page.locator('.mt-table tbody tr').first().waitFor()
      // Observe keyboard events and the DOM rendered by React. No application code,
      // responses, or route changes are simulated in the browser.
      await page.evaluate(() => {
        document.addEventListener(
          'keydown',
          (event) => {
            if (event.key === 'Enter' && event.target.closest('.mt-header')) {
              performance.clearMarks('trace-start')
              performance.mark('trace-start')
            }
          },
          true
        )
      })
    })
  )

  for (let round = 0; round < Number(rounds); round++) {
    for (const kind of ['M', 'B']) {
      const count = kind === 'M' ? Number(quantity) : Math.ceil(Number(quantity) / 10)
      const codes = pages.map((_, i) => prefix + '-' + kind + '-' + (((i + round * concurrent) % count) + 1))
      await Promise.all(pages.map((page, i) => page.locator(inputSelector).fill(codes[i])))
      const results = await Promise.all(
        pages.map(async (page, i) => {
          await page.locator(inputSelector).press('Enter')
          // Wait until the expected linked component or affected motor is rendered
          // and an animation frame has been presented after layout.
          return page.evaluate(
            async ({ code, kind }) => {
              const start = performance.getEntriesByName('trace-start')[0].startTime
              const related = kind === 'M' ? '.mt-tree li button.link' : '.mt-table tbody tr button.link'
              return new Promise((resolve, reject) => {
                const check = () => {
                  const title = document.querySelector('.mt-summary h2')
                  const row = document.querySelector(related)
                  if (title?.textContent === code && row && row.getBoundingClientRect().height > 0) {
                    requestAnimationFrame(() =>
                      resolve({
                        start: performance.timeOrigin + start,
                        elapsed: performance.now() - start,
                      })
                    )
                  } else if (performance.now() - start > 12000) {
                    reject(Error('追溯数据未出现 ' + code + ' ' + document.body.innerText.slice(0, 400)))
                  } else requestAnimationFrame(check)
                }
                requestAnimationFrame(check)
              })
            },
            { code: codes[i], kind }
          )
        })
      )
      const starts = results.map((r) => r.start)
      startMarks.push(Math.max(...starts) - Math.min(...starts))
      times[kind].push(...results.map((r) => r.elapsed))
    }
  }
  assert.deepEqual(errors, [])
  console.log('A08 Chrome', browser.version(), '1440x960, max per-wave submit skew ms', p(startMarks, 100))
  for (const [kind, values] of Object.entries(times)) {
    console.log(
      'A08 browser',
      kind,
      'concurrency=' + concurrent,
      'queries=' + values.length,
      'ms P50=' + p(values, 50),
      'P95=' + p(values, 95),
      'max=' + p(values, 100)
    )
    assert(Number(p(values, 95)) <= (kind === 'M' ? 2000 : 3000), '超出本次小样本首屏目标')
  }
} finally {
  await browser.close()
}
