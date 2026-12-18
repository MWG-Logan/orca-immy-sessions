// `orca plugin check` renders the panel once per scenario. `setup` runs the real worker with
// nothing configured; `watching` answers the panel directly (no ImmyBot in a check) with a
// failed, a stalled and a running session.
import { defineCheck } from 'orca/testing'
import type { SessionsState, WatchedSession } from 'orca'

const now = Date.now()
const session = (id: number, statusName: string, phase: WatchedSession['phase'], minutesAgo: number): WatchedSession => ({
  id,
  computerId: 100 + id,
  computerName: `PC-0${id}`,
  tenantName: 'Contoso',
  statusName,
  phase,
  action: 'Full maintenance',
  createdAt: now - (minutesAgo + 5) * 60_000,
  updatedAt: now - minutesAgo * 60_000,
  pinned: false,
  unseen: phase === 'failed' || phase === 'stalled',
  lastLog: phase === 'failed' ? 'Installer exited with code 1603' : null,
  url: `https://contoso.immy.bot/computers/${100 + id}/sessions/${id}`
})

const watching: SessionsState = {
  configured: true,
  missing: [],
  method: 'pat',
  instanceUrl: 'https://contoso.immy.bot',
  entraTenant: '',
  clientId: '',
  watchEmail: 'tech@contoso.com',
  hasSecret: false,
  hasToken: true,
  secretProtection: 'os-keyring',
  sessions: [session(1, 'Failed', 'failed', 2), session(2, 'Running', 'stalled', 35), session(3, 'Running', 'active', 1)],
  lastRefreshAt: now,
  lastError: null
}

export default defineCheck({
  setup: {},
  watching: { requests: { 'sessions.get': watching } }
})
