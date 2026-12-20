// Invoked against a temporary loopback acceptance service. No browser actions are simulated
// by the timing code: the app receives a real Enter key and renders actual API results.
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { chromium } from 'playwright'

const [api, prefix, quantity, workers, waves] = process.argv.slice(2)
assert.match(api, /^http:\/\/127\.0\.0\.1:\d+\/api\/$/)
assert.equal(process.env.QMS_DB, 'quality_test_ops')
const origin = new URL(api).origin
const password = process.env.DEMO_PASSWORD
const concurrent = Number(workers)
const rounds = Number(waves)
const motors = Number(quantity)
const timeoutMs = Number(process.env.QMS_BROWSER_TIMEOUT_MS || 12000)
const sampling = process.env.QMS_BROWSER_SAMPLING || 'sequential'
const output = process.env.QMS_BROWSER_RESULTS
assert.ok(password && prefix)
assert.ok([concurrent, rounds, motors, timeoutMs].every((n) => Number.isSafeInteger(n) && n > 0))
assert.ok(['sequential', 'spread'].includes(sampling), 'QMS_BROWSER_SAMPLING 仅支持 sequential 或 spread')
const planned = concurrent * rounds
const population = { M: motors, B: Math.ceil(motors / 10) }
const target = { M: 2000, B: 3000 }
const viewport = { width: 1440, height: 960 }
const inputSelector = '.mt-header input'
const pages = []
const startMarks = []
const times = { M: [], B: [] }
const selected = { M: new Set(), B: new Set() }
const attempts = { M: 0, B: 0 }
const errors = []
let browser
const started = new Date().toISOString()

// Default ordering is the historical A08 sequence. With spread, interleave users across
// the full range, including its endpoints. Exhaust a small population before repeating.
function ordinal(kind, round, worker) {
  const count = population[kind]
  if (sampling === 'spread' && count > planned && planned > 1) {
    return 1 + Math.floor(((worker * rounds + round) * (count - 1)) / (planned - 1))
  }
  return 1 + ((round * concurrent + worker) % count)
}

function expected(kind, n) {
  const code = prefix + '-' + kind + '-' + n
  if (kind === 'M') {
    return { code, kind, related: [prefix + '-S-' + n, prefix + '-B-' + Math.ceil(n / 10)] }
  }
  const first = (n - 1) * 10 + 1
  const length = Math.min(10, motors - first + 1)
  return { code, kind, related: Array.from({ length }, (_, k) => prefix + '-M-' + (first + k)) }
}

// Arm in the renderer BEFORE pressing Enter. Node scheduling and the round trip to
// collect the measurement cannot extend the observed keydown-to-layout interval.
function arm({ code, kind, related, timeoutMs }) {
  window.a08Measurement = null
  document.addEventListener(
    'keydown',
    (event) => {
      const began = performance.now()
      const start = performance.timeOrigin + began
      if (event.key !== 'Enter' || !event.target.matches('.mt-header input') || event.target.value !== code) {
        window.a08Measurement = { start, error: '回车事件或追溯编码不符' }
        return
      }
      window.a08Measurement = new Promise((resolve) => {
        let frame
        let pending = '结果标题'
        const deadline = setTimeout(() => {
          cancelAnimationFrame(frame)
          resolve({ start, error: '追溯超时，等待' + pending })
        }, timeoutMs)
        const visible = (el) => {
          const box = el?.getBoundingClientRect()
          return box?.width > 0 && box.height > 0 && box.top < innerHeight && box.bottom > 0
        }
        const text = (el) => el?.textContent.trim()
        function waitingFor() {
          const title = document.querySelector('.mt-summary h2')
          if (text(title) !== code || !visible(title)) return '结果标题'
          const section = document.querySelector('.incident-link-label > span')
          if (!/^(暂无关联异常|共 \d+ 条)$/.test(text(section))) return '关联异常'
          // load_data.py also generates a report for every motor and inspections on
          // both the shaft and lot. samples.py only generates a motor inspection.
          const owners = [...document.querySelectorAll('.mt-event .mt-muted > span:first-of-type')].map(
            (el) => text(el).split(' · ')[0]
          )
          if (kind === 'M') {
            if (
              code.startsWith('LOAD-M-') &&
              ![...document.querySelectorAll('.incident-link-title span')].some(
                (el) => text(el) === code.replace('LOAD-M-', 'LOAD-YC-')
              )
            )
              return '对应整机的模拟异常'
            const links = [...document.querySelectorAll('.mt-tree li button.link')]
            if (!visible(links[0]) || !related.every((id) => links.some((el) => text(el) === id)))
              return '对应转轴及轴承批次'
            if (!owners.includes(code) || !owners.every((id) => [code, ...related].includes(id)))
              return '关联检验时间线'
          } else {
            if (code.startsWith('LOAD-B-') && (!owners.length || !owners.every((id) => id === code)))
              return '批次检验时间线'
            const links = [...document.querySelectorAll('.mt-reverse tbody tr button.link')]
            if (!visible(links[0]) || links.length !== related.length) return '反查整机清单'
            const actual = new Set(links.map(text))
            if (!related.every((id) => actual.has(id))) return '对应批次的全部整机'
            if (
              links.some(
                (el) => text(el.closest('tr').querySelector('[data-label="装用状态"]')) !== '确认装用'
              )
            )
              return '确认装用证据'
          }
          return ''
        }
        // Require the same correct result on two successive frames, with layout forced
        // by getBoundingClientRect. This measures a paint opportunity, not GPU scanout.
        function check() {
          const wasReady = !pending
          pending = waitingFor()
          if (wasReady && !pending) {
            clearTimeout(deadline)
            resolve({ start, elapsed: performance.now() - began })
          } else frame = requestAnimationFrame(check)
        }
        frame = requestAnimationFrame(check)
      })
    },
    { capture: true, once: true }
  )
}

async function wave(kind, round) {
  const cases = pages.map((_, i) => expected(kind, ordinal(kind, round, i)))
  await Promise.all(
    pages.map(async (page, i) => {
      await page.locator(inputSelector).fill(cases[i].code)
      await page.evaluate(arm, { ...cases[i], timeoutMs })
    })
  )
  const starts = []
  await Promise.all(
    pages.map(async (page, i) => {
      const code = cases[i].code
      selected[kind].add(code)
      attempts[kind]++
      try {
        await page.locator(inputSelector).press('Enter')
        const result = await page.evaluate(() => window.a08Measurement)
        assert.ok(result && Number.isFinite(result.start), '未收到回车事件')
        starts.push(result.start)
        assert.ok(Number.isFinite(result.elapsed), result.error || '计时无效')
        times[kind].push(result.elapsed)
      } catch (e) {
        errors.push({ kind, round: round + 1, worker: i, code, error: String(e) })
      }
    })
  )
  if (starts.length === concurrent) startMarks.push(Math.max(...starts) - Math.min(...starts))
}

const rounded = (n) => Number(n.toFixed(2))
function stats(kind) {
  const values = times[kind].sort((a, b) => a - b)
  const p = (rank) => (values.length ? rounded(values[Math.ceil((values.length * rank) / 100) - 1]) : null)
  return {
    samples: attempts[kind],
    successful: values.length,
    errors: attempts[kind] - values.length,
    unique_codes: selected[kind].size,
    population: population[kind],
    p50: p(50),
    p95: p(95),
    p99: p(99),
    max: p(100),
    target_ms: target[kind],
    passed: values.length === planned && p(95) <= target[kind],
  }
}

try {
  const health = await fetch(api + 'health', { signal: AbortSignal.timeout(timeoutMs) })
  assert.ok(health.ok && (await health.json()).test === true, '仅允许隔离测试服务')
  browser = await chromium.launch({ headless: true, channel: process.env.CHROME_CHANNEL || 'chrome' })
  // Each user has a distinct account, session and browser context. Authentication
  // and the initial loading of application resources precede the timed operation.
  for (let i = 0; i < concurrent; i++) {
    const context = await browser.newContext({
      baseURL: origin,
      viewport,
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
    })
    const login = await context.request.post('/api/login', { data: { username: 'perf' + i, password } })
    assert.equal(login.status(), 200)
    const page = await context.newPage()
    page.on('pageerror', (e) => errors.push({ stage: 'page', worker: i, error: String(e) }))
    page.setDefaultTimeout(timeoutMs)
    pages.push(page)
  }
  await Promise.all(
    pages.map(async (page) => {
      await page.goto('/#/trace')
      await page.locator(inputSelector).waitFor()
      await page.locator('.mt-table tbody tr').first().waitFor()
    })
  )
  for (let round = 0; round < rounds && !errors.length; round++) {
    for (const kind of ['M', 'B']) {
      await wave(kind, round)
      if (errors.length) break
    }
  }
} catch (e) {
  errors.push({ stage: 'run', error: String(e) })
} finally {
  await browser?.close()
}

const report = {
  started_at: started,
  finished_at: new Date().toISOString(),
  browser: browser?.version() || null,
  viewport,
  prefix,
  sampling,
  timeout_ms: timeoutMs,
  concurrency: concurrent,
  rounds,
  planned_samples: planned * 2,
  samples: attempts.M + attempts.B,
  successful: times.M.length + times.B.length,
  errors: errors.length,
  error_details: errors.slice(0, 20),
  unit: 'ms',
  max_submit_skew_ms: startMarks.length ? rounded(Math.max(...startMarks)) : null,
  M: stats('M'),
  B: stats('B'),
}
report.passed = !report.errors && report.M.passed && report.B.passed
// Write even if an assertion below fails, so unsuccessful runs are auditable.
if (output) await writeFile(output, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
console.log('A08 Chrome', report.browser, '1440x960, max per-wave submit skew ms', report.max_submit_skew_ms)
for (const kind of ['M', 'B']) {
  const r = report[kind]
  console.log(
    'A08 browser',
    kind,
    'concurrency=' + concurrent,
    'queries=' + r.samples,
    'ms P50=' + r.p50,
    'P95=' + r.p95,
    'max=' + r.max,
    'P99=' + r.p99,
    'errors=' + r.errors
  )
}
assert.equal(report.errors, 0, JSON.stringify(report.error_details))
assert.ok(report.passed, '超出本次首屏目标或样本不完整')
