// The worker over a mock Orca host and a fake ImmyBot (sign-in and the three read paths).
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { http } from './immy'
import * as main from './worker'

const T0 = Date.parse('2026-01-05T15:00:00Z')
const MIN = 60_000

const SETTINGS = {
  authMethod: 'app',
  instanceUrl: 'https://contoso.immy.bot',
  entraTenant: 'contoso.com',
  clientId: '00000000-0000-0000-0000-000000000001',
  watchEmail: 'tech@contoso.com'
}

interface FakeRow {
  id: number
  computerId: number
  computerName: string
  tenantName: string
  sessionStatus: number
  statusName: string
  createdDate: string
  updatedDate: string
}

const row = (id: number, statusName: string, sessionStatus: number, updatedMs: number): FakeRow => ({
  id,
  computerId: 100 + id,
  computerName: `PC-0${id}`,
  tenantName: 'Contoso',
  sessionStatus,
  statusName,
  createdDate: new Date(T0 - 5 * MIN).toISOString(),
  updatedDate: new Date(updatedMs).toISOString()
})

/** A fake ImmyBot. `rows` is what the list returns; every request is recorded. */
function fakeImmy(options: { tokenOk?: boolean } = {}) {
  const requests: { method: string; url: string; body?: string; auth?: string }[] = []
  const world = { rows: [] as FakeRow[], lastLog: 'Installer exited with code 1603', logAt: T0 - 10 * MIN, singles: [] as FakeRow[] }
  http.fetch = async (url: string, init: RequestInit) => {
    const headers = (init.headers ?? {}) as Record<string, string>
    requests.push({ method: init.method ?? 'GET', url, body: typeof init.body === 'string' ? init.body : undefined, auth: headers.authorization })
    const json = (status: number, body: unknown) =>
      ({ ok: status < 400, status, json: async () => body }) as unknown as Response
    if (url.startsWith('https://login.microsoftonline.com/')) {
      return options.tokenOk === false
        ? json(401, { error: 'invalid_client', error_description: 'AADSTS7000215: Invalid client secret provided.\r\nTrace ID: x' })
        : json(200, { access_token: 'token-1', expires_in: 3600 })
    }
    const path = new URL(url).pathname
    if (path === '/api/v1/maintenance-sessions/dx') return json(200, { data: world.rows, totalCount: -1 })
    const lastLog = /^\/api\/v1\/maintenance-sessions\/(\d+)\/last-log$/.exec(path)
    if (lastLog) return json(200, { message: world.lastLog, time: new Date(world.logAt).toISOString().replace('Z', '+00:00') })
    const one = /^\/api\/v1\/maintenance-sessions\/(\d+)$/.exec(path)
    if (one) {
      const id = Number(one[1])
      const found = world.singles.find((r) => r.id === id) ?? world.rows.find((r) => r.id === id) ?? row(id, 'Passed', 0, T0 - 3 * MIN)
      return json(200, found)
    }
    return json(404, {})
  }
  return { requests, world }
}

function setup(seed: { settings?: Record<string, string>; secret?: boolean; storage?: Record<string, unknown> } = {}) {
  let now = T0
  main.clock.now = () => now
  main.timers.set = () => null
  main.timers.clear = () => undefined
  const host = mockHost({
    settings: seed.settings ?? {},
    secrets: seed.secret === false ? {} : { 'immy.clientSecret': 'shh' },
    storage: (seed.storage ?? {}) as Record<string, never>,
    results: {
      'secrets.protection': { status: 'os-keyring' },
      'workspace.readContext': { workspaceId: 'w1', branch: 'main', displayName: 'Ticket 1234 printer', terminals: [] },
      'agent.launch': { terminalId: 't9' }
    }
  })
  return { host, advance: (ms: number) => (now += ms) }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 30))
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 20))
}
type BarUpdate = { text: string; tone: string; tooltip: string }
const lastBar = (host: ReturnType<typeof mockHost>) => host.callsOf('statusBar.update').at(-1) as BarUpdate | undefined
const notes = (host: ReturnType<typeof mockHost>) => host.callsOf('notifications.show') as { title: string; body: string }[]

test('without setup it says so once and reads nothing', async () => {
  const fake = fakeImmy()
  const { host } = setup({ secret: false })
  const worker = await mountWorker(main, { host })
  await until(() => lastBar(host)?.text === 'ImmyBot: set up' && notes(host).length > 0)
  assert.equal(lastBar(host)?.tone, 'warning')
  assert.equal(notes(host).length, 1)
  assert.equal(fake.requests.length, 0)
  await worker.deactivate()

  // A second start does not nag again.
  const again = await mountWorker(main, { host })
  await flush()
  assert.equal(notes(host).length, 1)
  await again.deactivate()
})

test('watches your sessions, announces a failure once, and only ever reads', async () => {
  const fake = fakeImmy()
  fake.world.rows = [row(1, 'Running', 1, T0 - MIN), row(2, 'Passed', 0, T0 - 2 * MIN)]
  const { host, advance } = setup({ settings: SETTINGS })
  const worker = await mountWorker(main, { host })
  await until(() => lastBar(host)?.text === 'ImmyBot · 1 running')
  assert.equal(notes(host).length, 0, 'the first read only seeds')

  fake.world.rows = [row(1, 'Failed', 2, T0 + MIN), row(2, 'Passed', 0, T0 - 2 * MIN)]
  advance(2 * MIN)
  await worker.command('immySessions.refresh')
  assert.deepEqual(notes(host).map((n) => n.title), ['PC-01 failed'])
  assert.match(notes(host)[0].body, /1603/)
  assert.equal(lastBar(host)?.text, 'ImmyBot · 1 failed')
  assert.equal(lastBar(host)?.tone, 'danger')

  await worker.command('immySessions.refresh')
  assert.equal(notes(host).length, 1, 'not announced twice')

  const token = fake.requests.filter((r) => r.url.startsWith('https://login.microsoftonline.com/'))
  assert.equal(token.length, 1, 'the token is reused')
  assert.match(token[0].url, /\/contoso\.com\/oauth2\/v2\.0\/token$/)
  assert.match(token[0].body ?? '', /scope=https%3A%2F%2Fcontoso\.immy\.bot%2F\.default/)
  for (const request of fake.requests.filter((r) => r.url.startsWith('https://contoso.immy.bot'))) {
    assert.equal(request.method, 'GET')
    assert.match(new URL(request.url).pathname, /^\/api\/v1\/maintenance-sessions\/(dx|\d+|\d+\/last-log)$/)
  }
  const list = fake.requests.find((r) => r.url.includes('/dx'))
  const filter = JSON.parse(new URL(list!.url).searchParams.get('filter') ?? 'null')
  assert.deepEqual(filter[0], ['createdByEmail', '=', 'tech@contoso.com'])
  await worker.deactivate()
})

test('flags a session that stops updating', async () => {
  const fake = fakeImmy()
  fake.world.rows = [row(3, 'Running', 1, T0 - MIN)]
  fake.world.logAt = T0 - MIN
  const { host, advance } = setup({ settings: SETTINGS })
  const worker = await mountWorker(main, { host })
  await until(() => lastBar(host)?.text === 'ImmyBot · 1 running')

  // Its own update time sits still while its log keeps growing: that is not a stall.
  advance(25 * MIN)
  fake.world.logAt = T0 + 24 * MIN
  await worker.command('immySessions.refresh')
  assert.equal(notes(host).length, 0)
  assert.equal(lastBar(host)?.text, 'ImmyBot · 1 running')

  // No new log line for over 20 minutes: stalled.
  advance(25 * MIN)
  await worker.command('immySessions.refresh')
  assert.deepEqual(notes(host).map((n) => n.title), ['PC-03 stalled'])
  assert.equal(lastBar(host)?.tone, 'warning')
  await worker.deactivate()
})

test('a big push of healthy sessions is never called stalled, past the per-refresh log cap', async () => {
  const fake = fakeImmy()
  fake.world.rows = Array.from({ length: 20 }, (_, i) => row(10 + i, 'Running', 1, T0 - MIN))
  fake.world.logAt = T0 - MIN
  const { host, advance } = setup({ settings: SETTINGS })
  const worker = await mountWorker(main, { host })
  await until(() => lastBar(host)?.text === 'ImmyBot · 20 running')

  // Every session keeps logging; at most 15 logs are read per refresh, stalest first.
  const logReads = new Set<string>()
  for (let i = 0; i < 15; i++) {
    advance(2 * MIN)
    fake.world.logAt = T0 + (i * 2 + 1) * MIN
    const before = fake.requests.length
    await worker.command('immySessions.refresh')
    const reads = fake.requests.slice(before).filter((r) => r.url.endsWith('/last-log'))
    assert.ok(reads.length <= 15)
    for (const r of reads) logReads.add(r.url)
  }
  assert.equal(logReads.size, 20, 'every session had its log read')
  assert.equal(notes(host).length, 0)
  assert.equal(lastBar(host)?.text, 'ImmyBot · 20 running')
  await worker.deactivate()
})

test('a session waiting for an offline computer is not a stall', async () => {
  const fake = fakeImmy()
  fake.world.rows = [row(4, 'PendingConnectivity', 8, T0 - MIN)]
  const { host, advance } = setup({ settings: SETTINGS })
  const worker = await mountWorker(main, { host })
  await until(() => lastBar(host)?.text === 'ImmyBot · 1 running')

  advance(90 * MIN)
  await worker.command('immySessions.refresh')
  assert.equal(notes(host).length, 0)
  assert.equal(lastBar(host)?.text, 'ImmyBot · 1 running')
  assert.equal(fake.requests.filter((r) => r.url.endsWith('/last-log')).length, 0, 'no log to read while it waits')
  await worker.deactivate()
})

test('setup is tested before anything is kept', async () => {
  fakeImmy({ tokenOk: false })
  const { host } = setup({ secret: false })
  const worker = await mountWorker(main, { host })
  const bad = await worker.request('setup.save', { ...SETTINGS, method: 'app', secret: 'wrong' })
  assert.equal(bad.ok, false)
  assert.match(bad.message, /AADSTS7000215: Invalid client secret provided\.$/)
  assert.equal(host.data().secrets['immy.clientSecret'], undefined)
  assert.equal(host.data().settings.instanceUrl, undefined)

  const fake = fakeImmy()
  fake.world.rows = [row(4, 'Running', 1, T0)]
  const good = await worker.request('setup.save', { ...SETTINGS, method: 'app', instanceUrl: 'contoso', secret: 'right' })
  assert.equal(good.ok, true)
  assert.match(good.message, /Watching 1 session/)
  assert.equal(host.data().secrets['immy.clientSecret'], 'right')
  assert.equal(host.data().settings.instanceUrl, 'https://contoso.immy.bot')
  await worker.deactivate()
})

test('watches a pasted session and briefs an agent on a failed one', async () => {
  const fake = fakeImmy()
  const { host } = setup({ settings: SETTINGS })
  const worker = await mountWorker(main, { host })
  await flush()
  fake.world.rows = []
  const added = await worker.request('sessions.add', { text: 'https://contoso.immy.bot/computers/105/sessions/5' })
  assert.equal(added.ok, true)
  const state = await worker.request('sessions.get')
  assert.deepEqual(state.sessions.map((s) => [s.id, s.pinned, s.phase]), [[5, true, 'passed']])
  assert.equal(notes(host).length, 0, 'an already-ended pasted session is shown, not announced')

  const launched = await worker.request('sessions.investigate', { id: 5 })
  assert.equal(launched.ok, true)
  const launch = host.callsOf('agent.launch')[0] as { workspaceId: string; agent: string; prompt: string }
  assert.equal(launch.workspaceId, 'w1')
  assert.equal(launch.agent, 'claude')
  assert.match(launch.prompt, /session 5 on computer PC-05/)
  assert.match(launch.prompt, /Only read/)

  const bad = await worker.request('sessions.add', { text: 'not a session' })
  assert.equal(bad.ok, false)
  assert.equal(host.refusals.length, 0)
  await worker.deactivate()
})

test('signs in with a personal access token, no Entra round trip', async () => {
  const fake = fakeImmy()
  fake.world.rows = [row(6, 'Passed', 0, T0 - MIN)]
  const { host } = setup({ settings: { ...SETTINGS, authMethod: 'pat' }, secret: false })
  const worker = await mountWorker(main, { host })
  const saved = await worker.request('setup.save', { ...SETTINGS, method: 'pat', token: 'pat-123' })
  assert.equal(saved.ok, true)
  assert.equal(host.data().secrets['immy.token'], 'pat-123')
  assert.equal(fake.requests.filter((r) => r.url.includes('login.microsoftonline.com')).length, 0)
  assert.ok(fake.requests.every((r) => r.auth === 'Bearer pat-123'))
  const state = await worker.request('sessions.get')
  assert.equal(state.method, 'pat')
  assert.equal(state.hasToken, true)
  await worker.deactivate()
})

test('keeps reading a stuck session after it leaves the look-back window', async () => {
  const fake = fakeImmy()
  fake.world.rows = [row(7, 'Running', 1, T0 - MIN)]
  fake.world.logAt = T0 - MIN
  const { host, advance } = setup({ settings: SETTINGS })
  const worker = await mountWorker(main, { host })
  await until(() => lastBar(host)?.text === 'ImmyBot · 1 running')

  // 13 hours on, the list no longer returns it (default window 12 hours), but it never ended.
  advance(13 * 60 * MIN)
  fake.world.rows = []
  fake.world.singles = [row(7, 'Running', 1, T0 - MIN)]
  await worker.command('immySessions.refresh')
  assert.ok(fake.requests.some((r) => new URL(r.url).pathname === '/api/v1/maintenance-sessions/7'))
  assert.deepEqual(notes(host).map((n) => n.title), ['PC-07 stalled'])

  fake.world.singles = [row(7, 'Failed', 2, T0 + 13 * 60 * MIN)]
  await worker.command('immySessions.refresh')
  assert.equal(notes(host).at(-1)?.title, 'PC-07 failed')
  await worker.deactivate()
})

test('a push to many computers sends one summary, not one notice each', async () => {
  const fake = fakeImmy()
  const ids = [11, 12, 13, 14, 15, 16]
  fake.world.rows = ids.map((id) => row(id, 'Running', 1, T0 - MIN))
  fake.world.logAt = T0 - MIN
  const { host, advance } = setup({ settings: SETTINGS })
  const worker = await mountWorker(main, { host })
  await until(() => lastBar(host)?.text === 'ImmyBot · 6 running')
  advance(2 * MIN)
  fake.world.rows = ids.map((id, i) => (i < 2 ? row(id, 'Failed', 2, T0 + MIN) : row(id, 'Passed', 0, T0 + MIN)))
  await worker.command('immySessions.refresh')
  assert.deepEqual(notes(host).map((n) => n.title), ['2 failed, 4 passed'])
  assert.match(notes(host)[0].body, /Needs a look: PC-011, PC-012/)
  await worker.deactivate()
})
