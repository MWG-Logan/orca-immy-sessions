// The plugin's worker. Orca keeps it running while the plugin is enabled (it owns a status bar
// item), so it can poll ImmyBot and keep the item current.
//
// - Which sessions: yours (created by your ImmyBot user, by hand or through an agent's MCP calls)
//   in the look-back window, plus any pasted into the panel (src/immy.ts reads them).
// - What is news: a session ending, or stalling, once per run (src/sessions.ts).
// - It only reads ImmyBot. Investigate starts an agent with a read-only brief.
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import type { SessionsState, WatchedSession } from 'orca'
import './protocol'
import { ImmyClient, ImmyError, missingConfig, normalizeInstance, outcomeOf, parseSessionInput, sessionUrl, type ImmyConfig, type ImmySession } from './immy'
import { opener } from './opener'
import {
  anyActive,
  barView,
  canStall,
  investigatePrompt,
  lastActivity,
  merge,
  notificationsFor,
  phaseOf,
  prune,
  readTracking,
  visible,
  type Fresh,
  type Tracked,
  type Tracking
} from './sessions'

/** Swappable in tests. */
export const clock = { now: (): number => Date.now() }
export const timers = {
  set: (run: () => void, ms: number): unknown => setTimeout(run, ms),
  clear: (handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>)
}

const ITEM = 'sessions'
const SECRET = 'immy.clientSecret'
const TOKEN = 'immy.token'
const TRACKING_KEY = 'tracking'
const NUDGED_KEY = 'setupNudged'
/** With nothing active, ImmyBot is still read this often to find sessions you start. */
const IDLE_POLL_MS = 5 * 60_000
/** Per read, at most: sessions fetched one by one, and log lines read. ImmyBot allows 120 requests a minute per credential. */
const MAX_EXTRA_READS = 10
const MAX_LOG_READS = 15

let stop: (() => void) | null = null

export function deactivate(): void {
  stop?.()
  stop = null
}

interface Settings {
  method: 'pat' | 'app'
  instanceUrl: string
  entraTenant: string
  clientId: string
  watchEmail: string
  lookbackMs: number
  pollMs: number
  stallMs: number
  notify: boolean
  investigateAgent: string
}

export default function activate(orca: OrcaWorkerApi): void {
  let tracking: Tracking = {}
  let seeded = false
  let lastRefreshAt: number | null = null
  let lastError: string | null = null
  let client: ImmyClient | null = null
  let clientKey = ''
  let timer: unknown = null
  let stopped = false
  // Storage writes and ImmyBot reads run one at a time, so two quick refreshes cannot interleave.
  let queue: Promise<unknown> = Promise.resolve()
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task)
    queue = run.catch(() => undefined)
    return run
  }

  async function readSettings(): Promise<Settings> {
    const all = (await orca.settings.get()) as Record<string, unknown>
    const str = (key: string): string => (typeof all[key] === 'string' ? (all[key] as string).trim() : '')
    const num = (key: string, fallback: number, min: number): number =>
      typeof all[key] === 'number' && (all[key] as number) >= min ? (all[key] as number) : fallback
    return {
      method: str('authMethod') === 'app' ? 'app' : 'pat',
      instanceUrl: str('instanceUrl'),
      entraTenant: str('entraTenant'),
      clientId: str('clientId'),
      watchEmail: str('watchEmail'),
      lookbackMs: num('lookbackHours', 12, 1) * 3_600_000,
      pollMs: num('pollSeconds', 60, 30) * 1000,
      stallMs: num('stallMinutes', 20, 5) * 60_000,
      notify: all.notify !== false,
      investigateAgent: str('investigateAgent') || 'claude'
    }
  }

  async function config(settings: Settings): Promise<ImmyConfig> {
    return {
      method: settings.method,
      instanceUrl: settings.instanceUrl,
      token: settings.method === 'pat' ? ((await orca.secrets.get(TOKEN)) ?? '') : '',
      entraTenant: settings.entraTenant,
      clientId: settings.clientId,
      watchEmail: settings.watchEmail,
      clientSecret: settings.method === 'app' ? ((await orca.secrets.get(SECRET)) ?? '') : ''
    }
  }

  /** One client per set of details, so its token is reused across refreshes. */
  function clientFor(cfg: ImmyConfig): ImmyClient {
    const key = JSON.stringify([cfg.method, cfg.instanceUrl, cfg.token, cfg.entraTenant, cfg.clientId, cfg.clientSecret])
    if (!client || key !== clientKey) {
      client = new ImmyClient(cfg, clock.now)
      clientKey = key
    }
    return client
  }

  async function state(): Promise<SessionsState> {
    const settings = await readSettings()
    const cfg = await config(settings)
    const missing = missingConfig(cfg)
    const now = clock.now()
    let protection = 'unavailable'
    try {
      protection = (await orca.host.call('secrets.protection')).status
    } catch {
      // Older Orca: assume the store works and let a save report otherwise.
      protection = 'os-keyring'
    }
    const sessions: WatchedSession[] = visible(tracking).map((entry) => {
      const phase = phaseOf(entry, now, settings.stallMs)
      return {
        id: entry.id,
        computerId: entry.computerId,
        computerName: entry.computerName,
        tenantName: entry.tenantName,
        statusName: entry.statusName,
        phase,
        action: entry.action,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        pinned: entry.pinned,
        unseen: entry.unseen,
        lastLog: entry.lastLog,
        url: sessionUrl(settings.instanceUrl, entry.computerId, entry.id)
      }
    })
    return {
      configured: missing.length === 0,
      missing,
      method: settings.method,
      instanceUrl: settings.instanceUrl,
      entraTenant: settings.entraTenant,
      clientId: settings.clientId,
      watchEmail: settings.watchEmail,
      hasSecret: Boolean(await orca.secrets.get(SECRET)),
      hasToken: Boolean(await orca.secrets.get(TOKEN)),
      secretProtection: protection,
      sessions,
      lastRefreshAt,
      lastError
    }
  }

  async function publish(): Promise<SessionsState> {
    const current = await state()
    orca.panels.post('sessions.changed', current)
    await drawBar(current)
    return current
  }

  async function drawBar(current?: SessionsState): Promise<void> {
    const settings = await readSettings()
    const now = clock.now()
    const s = current ?? (await state())
    let update: { text: string; tooltip: string; tone: 'neutral' | 'warning' | 'danger' }
    if (!s.configured) {
      update = { text: 'ImmyBot: set up', tooltip: `Open the ImmyBot panel to connect. Missing: ${s.missing.join(', ')}.`, tone: 'warning' }
    } else {
      update = barView(tracking, now, settings.stallMs)
      if (lastError) {
        update = { ...update, tone: update.tone === 'danger' ? 'danger' : 'warning', tooltip: `${lastError}\n\n${update.tooltip}` }
      }
    }
    try {
      await orca.host.call('statusBar.update', { id: ITEM, ...update, visible: true })
    } catch (error) {
      orca.log(`status bar: ${(error as Error).message}`)
    }
  }

  async function saveTracking(): Promise<void> {
    await orca.storage.set(TRACKING_KEY, tracking as unknown as JsonValue)
  }

  async function notify(title: string, body: string): Promise<void> {
    try {
      await orca.host.call('notifications.show', { title, body })
    } catch (error) {
      orca.log(`notification: ${(error as Error).message}`)
    }
  }

  /**
   * Reads ImmyBot once: your sessions in the window; then, one by one, pasted ones and your own
   * still running past the window; then the newest log line of each running one, since that,
   * not the session's own update time, shows it is still moving.
   */
  async function refreshNow(): Promise<void> {
    const settings = await readSettings()
    const cfg = await config(settings)
    if (missingConfig(cfg).length) {
      await drawBar()
      return
    }
    const immy = clientFor(cfg)
    const now = clock.now()
    const fresh: Fresh[] = []
    try {
      for (const session of await immy.mySessions(now - settings.lookbackMs)) fresh.push({ session, pinned: false })
      const found = new Set(fresh.map((f) => f.session.id))
      const extra = Object.values(tracking)
        .filter((entry) => !found.has(entry.id) && (entry.pinned || outcomeOf(entry.statusName) === 'active'))
        .slice(0, MAX_EXTRA_READS)
      for (const entry of extra) {
        try {
          fresh.push({ session: await immy.session(entry.id), pinned: entry.pinned })
        } catch (error) {
          orca.log(`session ${entry.id}: ${(error as Error).message}`)
        }
      }
      // Stalest first, so in a big push every Running session gets its log read within a few
      // refreshes; one not read this time keeps its last known activity and isn't judged.
      const quietFor = (f: Fresh) => {
        const known = tracking[String(f.session.id)]
        return known ? (lastActivity(known) ?? 0) : 0
      }
      const running = fresh
        .filter((f) => canStall(f.session.statusName))
        .sort((a, b) => quietFor(a) - quietFor(b))
        .slice(0, MAX_LOG_READS)
      for (const item of running) {
        try {
          item.log = await immy.lastLog(item.session.id)
        } catch (error) {
          orca.log(`last log ${item.session.id}: ${(error as Error).message}`)
        }
      }
      lastError = null
    } catch (error) {
      lastError = error instanceof ImmyError ? error.message : `ImmyBot read failed: ${(error as Error).message}`
      orca.log(lastError)
      await publish()
      return
    }

    const merged = merge(tracking, fresh, now, settings.stallMs, !seeded)
    seeded = true
    // Announce from the merged list, before pruning: a long-stuck session that finally ends is
    // already outside the look-back window and is pruned in this same read.
    tracking = merged.tracking
    lastRefreshAt = now

    // A failure's last log line says why; read it for the first few (a mass push can fail many).
    let reads = 0
    for (const change of merged.changes) {
      const entry = tracking[String(change.session.id)]
      if (!entry || change.kind !== 'ended' || change.outcome !== 'failed' || reads >= 5) continue
      reads++
      try {
        const log = await immy.lastLog(entry.id)
        entry.lastLog = log.message ?? entry.lastLog
      } catch (error) {
        orca.log(`last log ${entry.id}: ${(error as Error).message}`)
      }
    }
    if (settings.notify) {
      const shown = merged.changes
        .map((change) => ({ ...change, session: tracking[String(change.session.id)] }))
        .filter((change) => change.session && change.session.hiddenStatus === null)
      for (const note of notificationsFor(shown)) await notify(note.title, note.body)
    }
    tracking = prune(tracking, now, settings.lookbackMs)
    await saveTracking()
    await publish()
  }

  function refresh(): Promise<void> {
    return serial(refreshNow)
  }

  async function schedule(): Promise<void> {
    if (stopped) return
    if (timer !== null) timers.clear(timer)
    const settings = await readSettings()
    const delay = anyActive(tracking) || !seeded ? settings.pollMs : Math.max(settings.pollMs, IDLE_POLL_MS)
    timer = timers.set(() => {
      timer = null
      void refresh().finally(() => void schedule())
    }, delay)
  }

  async function nudgeSetup(): Promise<void> {
    const cfg = await config(await readSettings())
    if (missingConfig(cfg).length === 0 || (await orca.storage.get(NUDGED_KEY)) === true) return
    await orca.storage.set(NUDGED_KEY, true)
    await notify('Needs setup', 'Open the ImmyBot panel in the right sidebar to connect your ImmyBot instance.')
  }

  function find(id: number): Tracked | undefined {
    return tracking[String(id)]
  }

  // ---- panel requests ------------------------------------------------------------------------

  orca.panels.handle('sessions.get', () => state())

  orca.panels.handle('sessions.refresh', async () => {
    await refresh()
    void schedule()
    return state()
  })

  orca.panels.handle('setup.save', async (input) => {
    const instanceUrl = normalizeInstance(input.instanceUrl)
    if (!instanceUrl) return { ok: false, message: 'Type your ImmyBot address, such as https://contoso.immy.bot.' }
    const method = input.method === 'app' ? 'app' : 'pat'
    const token = method === 'pat' ? input.token?.trim() || (await orca.secrets.get(TOKEN)) || '' : ''
    const secret = method === 'app' ? input.secret?.trim() || (await orca.secrets.get(SECRET)) || '' : ''
    const candidate: ImmyConfig = {
      method,
      token,
      instanceUrl,
      entraTenant: input.entraTenant.trim(),
      clientId: input.clientId.trim(),
      watchEmail: input.watchEmail.trim(),
      clientSecret: secret
    }
    const missing = missingConfig(candidate)
    if (missing.length) return { ok: false, message: `Still needed: ${missing.join(', ')}.` }
    const settings = await readSettings()
    let found: number
    try {
      found = (await new ImmyClient(candidate, clock.now).mySessions(clock.now() - settings.lookbackMs)).length
    } catch (error) {
      return { ok: false, message: (error as Error).message }
    }
    if (method === 'pat' && input.token?.trim()) await orca.secrets.set(TOKEN, input.token.trim())
    if (method === 'app' && input.secret?.trim()) await orca.secrets.set(SECRET, input.secret.trim())
    await orca.settings.set('authMethod', method)
    await orca.settings.set('instanceUrl', instanceUrl)
    await orca.settings.set('entraTenant', candidate.entraTenant)
    await orca.settings.set('clientId', candidate.clientId)
    await orca.settings.set('watchEmail', candidate.watchEmail)
    client = null
    lastError = null
    await refresh()
    void schedule()
    const hours = Math.round(settings.lookbackMs / 3_600_000)
    return {
      ok: true,
      message:
        found === 0
          ? `Connected. No sessions created by ${candidate.watchEmail} in the last ${hours} hours; check the email if you expected some.`
          : `Connected. Watching ${found} session${found === 1 ? '' : 's'} from the last ${hours} hours.`
    }
  })

  orca.panels.handle('setup.disconnect', async () => {
    await orca.secrets.delete(SECRET)
    await orca.secrets.delete(TOKEN)
    client = null
    return publish()
  })

  orca.panels.handle('sessions.add', async ({ text }) => {
    const id = parseSessionInput(text)
    if (id === null) return { ok: false, message: 'Paste a session link (…/computers/123/sessions/456) or a session number.' }
    const settings = await readSettings()
    const cfg = await config(settings)
    if (missingConfig(cfg).length) return { ok: false, message: 'Connect ImmyBot first.' }
    if (find(id)) {
      await serial(async () => {
        const entry = find(id)
        if (entry) entry.hiddenStatus = null
        await saveTracking()
      })
      await publish()
      return { ok: true, message: `Already watching session ${id}.` }
    }
    let session: ImmySession
    try {
      session = await clientFor(cfg).session(id)
    } catch (error) {
      return { ok: false, message: (error as Error).message }
    }
    await serial(async () => {
      // Seeded: a pasted session that has already ended is shown, not announced.
      tracking = merge(tracking, [{ session, pinned: true }], clock.now(), settings.stallMs, true).tracking
      tracking = prune(tracking, clock.now(), settings.lookbackMs)
      await saveTracking()
    })
    await publish()
    void schedule()
    return { ok: true, message: `Watching session ${id} on ${session.computerName}.` }
  })

  orca.panels.handle('sessions.remove', async ({ id }) => {
    await serial(async () => {
      const entry = find(id)
      if (!entry) return
      if (entry.pinned) delete tracking[String(id)]
      else entry.hiddenStatus = entry.statusName
      await saveTracking()
    })
    return publish()
  })

  orca.panels.handle('sessions.dismiss', async () => {
    await serial(async () => {
      for (const entry of Object.values(tracking)) entry.unseen = false
      await saveTracking()
    })
    return publish()
  })

  orca.panels.handle('sessions.investigate', async ({ id }) => {
    const entry = find(id)
    if (!entry) return { ok: false, message: `Session ${id} is not being watched.` }
    const context = await orca.host.call('workspace.readContext')
    if (!context?.workspaceId) return { ok: false, message: 'Focus a workspace first: the agent starts there.' }
    const settings = await readSettings()
    const prompt = investigatePrompt(entry, sessionUrl(settings.instanceUrl, entry.computerId, entry.id), clock.now(), settings.stallMs)
    try {
      await orca.host.call('agent.launch', { workspaceId: context.workspaceId, agent: settings.investigateAgent, prompt })
    } catch (error) {
      return { ok: false, message: `Could not start ${settings.investigateAgent}: ${(error as Error).message}` }
    }
    await serial(async () => {
      entry.unseen = false
      await saveTracking()
    })
    await publish()
    return { ok: true, message: `Started ${settings.investigateAgent} in ${context.displayName}.` }
  })

  // ---- commands ------------------------------------------------------------------------------

  orca.commands.register('immySessions.refresh', async () => {
    await refresh()
    void schedule()
    const s = await state()
    return s.lastError ?? `${s.sessions.length} session${s.sessions.length === 1 ? '' : 's'} watched.`
  })

  orca.commands.register('immySessions.status', async () => {
    const s = await state()
    if (!s.configured) {
      await notify('Needs setup', 'Open the ImmyBot panel in the right sidebar to connect. Orca does not let plugins open their own panel.')
      return 'Open the ImmyBot panel to set up.'
    }
    // The click opens the session that needs you; with none, it summarizes.
    const needsYou = s.sessions.find((session) => session.unseen && session.url)
    if (needsYou?.url) {
      opener.open(needsYou.url)
      await serial(async () => {
        const entry = find(needsYou.id)
        if (entry) entry.unseen = false
        await saveTracking()
      })
      await publish()
      return `Opened session ${needsYou.id}.`
    }
    const view = barView(tracking, clock.now(), (await readSettings()).stallMs)
    await notify(view.text, view.tooltip)
    return view.tooltip
  })

  // ---- start ---------------------------------------------------------------------------------

  const subscriptions = [
    orca.settings.onDidChange(() => {
      client = null
      void refresh().finally(() => void schedule())
    })
  ]

  stop = () => {
    stopped = true
    if (timer !== null) timers.clear(timer)
    timer = null
    for (const subscription of subscriptions) subscription.dispose()
  }

  void serial(async () => {
    tracking = readTracking(await orca.storage.get(TRACKING_KEY))
    // Stored sessions were already announced; a fresh start only reports what changes from here.
    seeded = Object.keys(tracking).length > 0
  })
    .then(() => drawBar())
    .then(() => nudgeSetup())
    .then(() => refresh())
    .catch((error) => orca.log(`start: ${(error as Error).message}`))
    .finally(() => void schedule())
}
