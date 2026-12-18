// Pure logic: parsing, the read-only guard, status mapping, tracking changes and the status bar.
import { assert, test } from 'orca/testing'
import { assertReadOnly, normalizeInstance, outcomeOf, parseSessionInput, sessionUrl, statusLabel, toSession, type ImmySession } from './immy'
import { barView, investigatePrompt, merge, notificationFor, phaseOf, prune, type Tracking } from './sessions'

const MIN = 60_000
const HOUR = 60 * MIN
const STALL = 20 * MIN

const immy = (id: number, statusName: string, updatedAt: number, extra: Partial<ImmySession> = {}): ImmySession => ({
  id,
  computerId: 100 + id,
  computerName: `PC-0${id}`,
  tenantName: 'Contoso',
  status: 0,
  statusName,
  action: null,
  createdAt: updatedAt - MIN,
  updatedAt,
  ...extra
})
const mine = (session: ImmySession) => ({ session, pinned: false })

test('parses pasted session links and numbers', () => {
  assert.equal(parseSessionInput('https://contoso.immy.bot/computers/12/sessions/3456'), 3456)
  assert.equal(parseSessionInput('https://contoso.immy.bot/computers/12/sessions/3456?tab=logs'), 3456)
  assert.equal(parseSessionInput(' #3456 '), 3456)
  assert.equal(parseSessionInput('computers/12'), null)
  assert.equal(parseSessionInput('0'), null)
})

test('normalizes the instance address', () => {
  assert.equal(normalizeInstance('contoso'), 'https://contoso.immy.bot')
  assert.equal(normalizeInstance('Contoso.immy.bot/'), 'https://contoso.immy.bot')
  assert.equal(normalizeInstance('https://contoso.immy.bot/computers'), 'https://contoso.immy.bot')
  assert.equal(normalizeInstance('http://contoso.immy.bot'), null, 'plain http is refused')
  assert.equal(normalizeInstance(''), null)
  assert.equal(sessionUrl('contoso', 12, 3456), 'https://contoso.immy.bot/computers/12/sessions/3456')
  assert.equal(sessionUrl('contoso', null, 3456), null)
})

test('only reads the three session paths, never cancel or rerun', () => {
  assertReadOnly('/api/v1/maintenance-sessions/dx')
  assertReadOnly('/api/v1/maintenance-sessions/42')
  assertReadOnly('/api/v1/maintenance-sessions/42/last-log')
  for (const path of [
    '/api/v1/maintenance-sessions/42/cancel',
    '/api/v1/maintenance-sessions/42/rerun',
    '/api/v1/maintenance-sessions/cancel-for-schedule/7',
    '/api/v1/maintenance-sessions/cancel-all',
    '/api/v1/computers/12'
  ]) {
    assert.throws(() => assertReadOnly(path), /only reads/)
  }
})

test('maps ImmyBot statuses', () => {
  assert.equal(outcomeOf('Running'), 'active')
  assert.equal(outcomeOf('PendingConnectivity'), 'active')
  assert.equal(outcomeOf('Passed'), 'passed')
  assert.equal(outcomeOf('PartialPassed'), 'failed', 'a partial pass needs a look')
  assert.equal(outcomeOf('Cancelled'), 'cancelled')
  assert.equal(outcomeOf('Expired'), 'other')
  assert.equal(statusLabel('PendingConnectivity'), 'Pending connectivity')
  assert.equal(statusLabel('PartialPassed'), 'Partially passed')
})

test('reads list and single-session rows alike', () => {
  const list = toSession({ id: 5, computerId: 12, computerName: 'PC-01', tenantName: 'Contoso', sessionStatus: 1, statusName: 'Running', createdDate: '2026-01-01T10:00:00Z', updatedDate: '2026-01-01T10:05:00Z' })
  const single = toSession({ id: 5, computerId: 12, computerName: 'PC-01', tenantName: 'Contoso', sessionStatus: 2, createdDateUTC: '2026-01-01T10:00:00', updatedDateUTC: '2026-01-01T10:05:00' })
  assert.equal(list?.statusName, 'Running')
  assert.equal(single?.statusName, 'Failed', 'the number maps when no name is sent')
  assert.equal(single?.updatedAt, Date.parse('2026-01-01T10:05:00Z'), 'a time without a zone is UTC')
  assert.equal(toSession({ computerName: 'no id' }), null)
})

test('a restart seeds quietly; endings after that are announced once', () => {
  const now = 10 * HOUR
  let tracking: Tracking = {}
  let result = merge(tracking, [mine(immy(1, 'Running', now - MIN)), mine(immy(2, 'Failed', now - HOUR))], now, STALL, true)
  assert.equal(result.changes.length, 0, 'seeding announces nothing')
  assert.equal(result.tracking['2'].unseen, false, 'an old failure is not flagged')
  tracking = result.tracking

  result = merge(tracking, [mine(immy(1, 'Failed', now)), mine(immy(2, 'Failed', now - HOUR))], now + MIN, STALL, false)
  assert.deepEqual(result.changes.map((c) => [c.kind, c.session.id, c.outcome]), [['ended', 1, 'failed']])
  assert.equal(result.tracking['1'].unseen, true)
  tracking = result.tracking

  result = merge(tracking, [mine(immy(1, 'Failed', now))], now + 2 * MIN, STALL, false)
  assert.equal(result.changes.length, 0, 'not announced twice')
})

test('a session that starts and ends between reads is still news', () => {
  const now = 10 * HOUR
  const result = merge({}, [mine(immy(3, 'Passed', now))], now, STALL, false)
  assert.deepEqual(result.changes.map((c) => [c.kind, c.outcome]), [['ended', 'passed']])
  assert.equal(result.tracking['3'].unseen, false, 'a pass needs no attention')
})

test('flags a stall once per run, and a rerun starts over', () => {
  const now = 10 * HOUR
  const quiet = { at: now, message: 'Detecting software' }
  let { tracking } = merge({}, [{ ...mine(immy(4, 'Running', now)), log: quiet }], now, STALL, true)
  let result = merge(tracking, [mine(immy(4, 'Running', now))], now + 25 * MIN, STALL, false)
  assert.equal(result.changes.length, 0, 'not judged on a refresh that did not read its log')
  result = merge(tracking, [{ ...mine(immy(4, 'Running', now)), log: quiet }], now + 25 * MIN, STALL, false)
  assert.deepEqual(result.changes.map((c) => c.kind), ['stalled'])
  assert.equal(phaseOf(result.tracking['4'], now + 25 * MIN, STALL), 'stalled')
  tracking = result.tracking

  result = merge(tracking, [mine(immy(4, 'Running', now))], now + 40 * MIN, STALL, false)
  assert.equal(result.changes.length, 0, 'one stall notice per run')
  tracking = result.tracking

  result = merge(tracking, [mine(immy(4, 'Passed', now + 41 * MIN))], now + 41 * MIN, STALL, false)
  assert.deepEqual(result.changes.map((c) => [c.kind, c.outcome]), [['ended', 'passed']], 'a stalled session that ends is news')
  tracking = result.tracking

  result = merge(tracking, [mine(immy(4, 'Running', now + 50 * MIN))], now + 50 * MIN, STALL, false)
  assert.equal(result.tracking['4'].notified, 'none', 'a rerun is a new run')
})

test('a hidden session comes back when its status changes', () => {
  const now = 10 * HOUR
  let { tracking } = merge({}, [mine(immy(5, 'Running', now))], now, STALL, true)
  tracking['5'].hiddenStatus = 'Running'
  assert.equal(barView(tracking, now, STALL).text, 'ImmyBot', 'hidden sessions are not counted')
  tracking = merge(tracking, [mine(immy(5, 'Failed', now + MIN))], now + MIN, STALL, false).tracking
  assert.equal(tracking['5'].hiddenStatus, null)
})

test('prunes sessions out of the window and old pasted ones', () => {
  const now = 100 * HOUR
  const tracking: Tracking = {
    ...merge({}, [mine(immy(1, 'Passed', now - 13 * HOUR)), mine(immy(2, 'Running', now - MIN))], now, STALL, true).tracking,
    ...merge({}, [{ session: immy(3, 'Passed', now - 30 * HOUR), pinned: true }, { session: immy(6, 'Running', now - 30 * HOUR), pinned: true }], now, STALL, true).tracking
  }
  assert.deepEqual(Object.keys(prune(tracking, now, 12 * HOUR)).sort(), ['2', '6'])
})

test('the status bar leads with what needs you', () => {
  const now = 10 * HOUR
  let { tracking } = merge({}, [mine(immy(1, 'Running', now)), mine(immy(2, 'Running', now)), mine(immy(3, 'Running', now - HOUR))], now, STALL, true)
  tracking = merge(tracking, [mine(immy(2, 'Failed', now + MIN))], now + MIN, STALL, false).tracking
  const view = barView(tracking, now + MIN, STALL)
  assert.equal(view.text, 'ImmyBot · 1 failed · 1 stalled · 1 running')
  assert.equal(view.tone, 'danger')
  assert.match(view.tooltip, /PC-02 \(Contoso\): Failed/)
  assert.equal(barView({}, now, STALL).text, 'ImmyBot')
})

test('notifications and the investigate brief name the session and stay read-only', () => {
  const now = 10 * HOUR
  const { tracking } = merge({}, [mine(immy(7, 'Running', now))], now, STALL, true)
  const result = merge(tracking, [mine(immy(7, 'Failed', now + MIN, { action: 'Full maintenance' }))], now + MIN, STALL, false)
  const entry = { ...result.tracking['7'], lastLog: 'Installer exited with code 1603' }
  const note = notificationFor({ ...result.changes[0], session: entry })
  assert.equal(note.title, 'PC-07 failed')
  assert.match(note.body, /Contoso · Full maintenance/)
  assert.match(note.body, /1603/)
  const passed = notificationFor({ kind: 'ended', outcome: 'passed', session: { ...entry, statusName: 'Passed', lastLog: 'Running [Configure App Control]' } })
  assert.equal(passed.title, 'PC-07 passed')
  assert.equal(passed.body, 'Contoso · Full maintenance', 'a pass needs no last log line')
  const prompt = investigatePrompt(entry, 'https://contoso.immy.bot/computers/107/sessions/7', now + MIN, STALL)
  assert.match(prompt, /session 7 on computer PC-07 \(computer ID 107\), tenant Contoso, ended as Failed/)
  assert.match(prompt, /Do not rerun, resume or cancel/)
})
