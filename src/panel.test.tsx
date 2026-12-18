// The panel over a stand-in worker: setup first, then the session list and its actions.
import { assert, mockHost, mount, test } from 'orca/testing'
import type { SessionsState, WatchedSession } from 'orca'
import * as panel from './panel'

const T0 = Date.parse('2026-01-05T15:00:00Z')

const session = (id: number, statusName: string, phase: WatchedSession['phase'], extra: Partial<WatchedSession> = {}): WatchedSession => ({
  id,
  computerId: 100 + id,
  computerName: `PC-0${id}`,
  tenantName: 'Contoso',
  statusName,
  phase,
  action: 'Full maintenance',
  createdAt: T0 - 600_000,
  updatedAt: T0 - 60_000,
  pinned: false,
  unseen: phase === 'failed',
  lastLog: phase === 'failed' ? 'Installer exited with code 1603' : null,
  url: `https://contoso.immy.bot/computers/${100 + id}/sessions/${id}`,
  ...extra
})

const base: SessionsState = {
  configured: true,
  missing: [],
  method: 'app',
  hasToken: false,
  instanceUrl: 'https://contoso.immy.bot',
  entraTenant: 'contoso.com',
  clientId: '00000000-0000-0000-0000-000000000001',
  watchEmail: 'tech@contoso.com',
  hasSecret: true,
  secretProtection: 'os-keyring',
  sessions: [],
  lastRefreshAt: T0,
  lastError: null
}

test('asks for setup and sends what was typed', async () => {
  const saved: unknown[] = []
  const host = mockHost({
    requests: {
      'sessions.get': { ...base, configured: false, missing: ['ImmyBot address'], instanceUrl: '', hasSecret: false },
      'setup.save': (input) => {
        saved.push(input)
        return { ok: false, message: 'Sign-in failed: AADSTS7000215: Invalid client secret provided.' }
      }
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.summary().some((line) => line.includes('Connect to ImmyBot')))
  await view.type({ label: 'ImmyBot address' }, 'contoso', { replace: true })
  await view.type({ label: 'Client secret' }, 'wrong')
  await view.press({ text: 'Test and save' })
  assert.equal((saved[0] as { instanceUrl: string; secret: string }).instanceUrl, 'contoso')
  assert.equal((saved[0] as { secret: string }).secret, 'wrong')
  assert.ok(view.find({ text: 'Sign-in failed: AADSTS7000215: Invalid client secret provided.' }))
  assert.equal('token' in (saved[0] as object), false, 'a blank token is left out, keeping the stored one')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('lists sessions and offers Investigate only for one that needs it', async () => {
  const launched: number[] = []
  const host = mockHost({
    requests: {
      'sessions.get': { ...base, sessions: [session(1, 'Failed', 'failed'), session(2, 'Running', 'active')] },
      'sessions.investigate': ({ id }) => {
        launched.push(id)
        return { ok: true, message: 'Started claude in Ticket 1234 printer.' }
      }
    }
  })
  const view = await mount(panel, { host })
  const table = { label: 'Watched sessions' }
  assert.deepEqual(view.rowsOf(table), ['1', '2'])

  await view.selectRows(table, ['2'])
  assert.equal(view.find({ text: 'Investigate' }), null, 'a running session needs no investigation')

  await view.selectRows(table, ['1'])
  assert.match(JSON.stringify(view.tree()), /Installer exited with code 1603/)
  await view.press({ text: 'Investigate' })
  assert.deepEqual(launched, [1])
  assert.ok(view.find({ text: 'Started claude in Ticket 1234 printer.' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('the "no sessions yet" note from setup goes once a refresh finds one', async () => {
  const host = mockHost({
    requests: {
      'sessions.get': { ...base, configured: false, missing: ['Client secret'], hasSecret: false },
      'setup.save': () => ({ ok: true, message: 'Connected. No sessions created by tech@contoso.com in the last 12 hours.' })
    }
  })
  const view = await mount(panel, { host })
  await view.type({ label: 'Client secret' }, 'shh')
  await view.press({ text: 'Test and save' })
  await view.post('sessions.changed', { ...base, sessions: [] })
  assert.ok(view.find({ text: 'Connected. No sessions created by tech@contoso.com in the last 12 hours.' }), 'still true while the list is empty')
  await view.post('sessions.changed', { ...base, sessions: [session(3, 'Running', 'active')], lastRefreshAt: T0 + 60_000 })
  assert.equal(view.find({ text: 'Connected. No sessions created by tech@contoso.com in the last 12 hours.' }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('shows a read error and an empty list plainly', async () => {
  const host = mockHost({
    requests: { 'sessions.get': { ...base, lastError: 'ImmyBot answered HTTP 403 (is the app registration added to ImmyBot with access to maintenance sessions?)' } }
  })
  const view = await mount(panel, { host })
  const summary = view.summary().join('\n')
  assert.match(summary, /Could not read ImmyBot/)
  assert.match(summary, /No sessions to watch/)
  await view.unmount()
})
