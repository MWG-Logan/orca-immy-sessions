// Pure tracking: which sessions are watched, what changed since the last read, and how the
// status bar reads. No host calls here, so every rule is tested in src/logic.test.ts.
import { outcomeOf, statusLabel, type ImmySession, type Outcome } from './immy'

export interface Tracked {
  id: number
  computerId: number | null
  computerName: string
  tenantName: string
  statusName: string
  action: string | null
  createdAt: number | null
  updatedAt: number | null
  /** Added by link or number rather than found as one of yours. */
  pinned: boolean
  /** Hidden from the panel until its status changes. */
  hiddenStatus: string | null
  /** What has been announced for the current run: nothing, a stall, or its end. */
  notified: 'none' | 'stalled' | 'ended'
  /** Failed or stalled and not yet dismissed. */
  unseen: boolean
  lastLog: string | null
  /** The newest log line's time: the sign of life stalls are judged by. */
  activityAt: number | null
  /** When this plugin last read it from ImmyBot. */
  seenAt: number
}

/** Keyed by session id; plain JSON so it lives in plugin storage. */
export type Tracking = Record<string, Tracked>

export interface Change {
  kind: 'ended' | 'stalled'
  outcome: Outcome
  session: Tracked
}

export type Phase = 'active' | 'stalled' | 'passed' | 'failed' | 'cancelled' | 'other'

/** At most this many pasted sessions are watched; older ones drop off first. */
export const MAX_PINNED = 20
const DAY = 24 * 60 * 60 * 1000

export function readTracking(value: unknown): Tracking {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const tracking: Tracking = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry && typeof entry === 'object' && typeof (entry as Tracked).id === 'number') {
      const stored = entry as Partial<Tracked> & { id: number }
      tracking[key] = {
        ...(stored as Tracked),
        hiddenStatus: stored.hiddenStatus ?? null,
        lastLog: stored.lastLog ?? null,
        activityAt: stored.activityAt ?? null
      }
    }
  }
  return tracking
}

/** The latest sign of life: a log line, the session's own update, or its start. */
export function lastActivity(session: Pick<Tracked, 'updatedAt' | 'createdAt' | 'activityAt'>): number | null {
  const times = [session.activityAt, session.updatedAt, session.createdAt].filter((t): t is number => t !== null)
  return times.length ? Math.max(...times) : null
}

export function isStale(session: Pick<Tracked, 'updatedAt' | 'createdAt' | 'activityAt'>, now: number, stallMs: number): boolean {
  const last = lastActivity(session)
  return last !== null && now - last >= stallMs
}

/**
 * Only a Running session can stall. Created, Postponed and the Pending… states (an offline
 * computer, say) wait without logging by design, so silence there means nothing.
 */
export function canStall(statusName: string): boolean {
  return statusName === 'Running'
}

export function phaseOf(session: Tracked, now: number, stallMs: number): Phase {
  const outcome = outcomeOf(session.statusName)
  if (outcome === 'active') return canStall(session.statusName) && isStale(session, now, stallMs) ? 'stalled' : 'active'
  return outcome
}

/** A fresh read: the session, whether it was pasted, and its newest log line when that was read. */
export interface Fresh {
  session: ImmySession
  pinned: boolean
  log?: { at: number | null; message: string | null }
}

function fromImmy({ session, pinned, log }: Fresh, previous: Tracked | undefined, now: number): Tracked {
  return {
    id: session.id,
    computerId: session.computerId,
    computerName: session.computerName,
    tenantName: session.tenantName,
    statusName: session.statusName,
    action: session.action,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    pinned: previous?.pinned ?? pinned,
    hiddenStatus: previous?.hiddenStatus ?? null,
    notified: previous?.notified ?? 'none',
    unseen: previous?.unseen ?? false,
    lastLog: log?.message ?? previous?.lastLog ?? null,
    activityAt: log?.at ?? previous?.activityAt ?? null,
    seenAt: now
  }
}

/**
 * Folds fresh reads into the tracking and says what is news.
 *
 * - `seed`: the first read after the plugin starts. Sessions found then are taken as they are,
 *   so a restart never replays old endings as notifications.
 * - A session that goes from active to ended is news once. One that is new and already ended (it
 *   started and finished between two reads) is news too, unless seeding.
 * - A Running session with no new log line for `stallMs` is news once per run; a rerun (ended,
 *   then active again) starts a new run.
 */
export function merge(
  tracking: Tracking,
  fresh: readonly Fresh[],
  now: number,
  stallMs: number,
  seed: boolean
): { tracking: Tracking; changes: Change[] } {
  const next: Tracking = { ...tracking }
  const changes: Change[] = []
  for (const item of fresh) {
    const key = String(item.session.id)
    const previous = tracking[key]
    const entry = fromImmy(item, previous, now)
    const outcome = outcomeOf(entry.statusName)
    const wasActive = previous ? outcomeOf(previous.statusName) === 'active' : false

    if (entry.hiddenStatus !== null && entry.hiddenStatus !== entry.statusName) entry.hiddenStatus = null

    if (outcome === 'active') {
      if (previous && !wasActive) {
        // Ended before and running again: a rerun is a new run.
        entry.notified = 'none'
        entry.unseen = false
        if (!item.log) {
          entry.lastLog = null
          entry.activityAt = null
        }
      }
      // A stall is only announced on a read that fetched the newest log line, so a session whose
      // log wasn't read this time (the per-refresh cap) is never called stalled on old news.
      if (entry.notified === 'none' && canStall(entry.statusName) && item.log && isStale(entry, now, stallMs)) {
        entry.notified = 'stalled'
        if (!seed || !previous) entry.unseen = true
        if (!seed) changes.push({ kind: 'stalled', outcome, session: entry })
      }
    } else if (entry.notified !== 'ended') {
      const news = previous ? wasActive || previous.notified === 'stalled' : !seed
      entry.notified = 'ended'
      if (news && !seed) {
        entry.unseen = outcome === 'failed'
        changes.push({ kind: 'ended', outcome, session: entry })
      } else {
        entry.unseen = false
      }
      if (outcome !== 'failed') entry.unseen = false
    }
    next[key] = entry
  }
  return { tracking: next, changes }
}

/**
 * Drops what no longer needs watching: your sessions once they have ended and fall out of the
 * look-back window (a session still running is kept until it ends, since a long-stuck one is the
 * one you want to see), pasted ones a day after they end, and the oldest pasted ones past
 * MAX_PINNED.
 */
export function prune(tracking: Tracking, now: number, lookbackMs: number): Tracking {
  const next: Tracking = {}
  const entries = Object.values(tracking).sort((a, b) => (b.createdAt ?? b.seenAt) - (a.createdAt ?? a.seenAt))
  let pinned = 0
  for (const entry of entries) {
    const started = entry.createdAt ?? entry.seenAt
    const ended = outcomeOf(entry.statusName) !== 'active'
    if (entry.pinned) {
      if (ended && now - (entry.updatedAt ?? entry.seenAt) > DAY) continue
      if (++pinned > MAX_PINNED) continue
    } else if (ended && now - started > lookbackMs) {
      continue
    }
    next[String(entry.id)] = entry
  }
  return next
}

export function visible(tracking: Tracking): Tracked[] {
  return Object.values(tracking)
    .filter((entry) => entry.hiddenStatus === null)
    .sort((a, b) => (b.createdAt ?? b.seenAt) - (a.createdAt ?? a.seenAt))
}

export function anyActive(tracking: Tracking): boolean {
  return Object.values(tracking).some((entry) => outcomeOf(entry.statusName) === 'active')
}

export interface BarView {
  text: string
  tooltip: string
  tone: 'neutral' | 'warning' | 'danger'
}

const plural = (n: number, word: string) => `${n} ${word}`

export function formatAge(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000))
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  return minutes % 60 === 0 || hours >= 10 ? `${hours}h` : `${hours}h ${minutes % 60}m`
}

export function describe(entry: Tracked, now: number, stallMs: number): string {
  const where = entry.tenantName ? `${entry.computerName} (${entry.tenantName})` : entry.computerName
  const phase = phaseOf(entry, now, stallMs)
  const since = lastActivity(entry)
  const age = since === null ? '' : `, ${formatAge(now - since)} ago`
  const status = phase === 'stalled' ? `Stalled: ${statusLabel(entry.statusName).toLowerCase()}` : statusLabel(entry.statusName)
  return `${where}: ${status}${age}`
}

export function barView(tracking: Tracking, now: number, stallMs: number): BarView {
  const shown = visible(tracking)
  const phases = shown.map((entry) => phaseOf(entry, now, stallMs))
  const running = phases.filter((p) => p === 'active').length
  const stalled = shown.filter((entry, i) => phases[i] === 'stalled').length
  const failed = shown.filter((entry, i) => phases[i] === 'failed' && entry.unseen).length

  const parts: string[] = []
  if (failed) parts.push(plural(failed, 'failed'))
  if (stalled) parts.push(plural(stalled, 'stalled'))
  if (running) parts.push(plural(running, 'running'))
  const text = parts.length ? `ImmyBot · ${parts.join(' · ')}` : 'ImmyBot'
  const tone = failed ? 'danger' : stalled ? 'warning' : 'neutral'

  const lines = shown.slice(0, 8).map((entry) => describe(entry, now, stallMs))
  if (shown.length > 8) lines.push(`and ${shown.length - 8} more in the ImmyBot panel`)
  const tooltip = lines.length ? lines.join('\n') : 'No ImmyBot sessions of yours in the look-back window'
  return { text, tooltip, tone }
}

/** Past this many changes in one read (a push to many computers), one summary replaces them. */
export const MAX_SEPARATE_NOTICES = 3

/** The notifications for one read: one per change, or a single summary for a burst. */
export function notificationsFor(changes: readonly Change[]): { title: string; body: string }[] {
  if (changes.length <= MAX_SEPARATE_NOTICES) return changes.map(notificationFor)
  const count = (pick: (c: Change) => boolean) => changes.filter(pick).length
  const parts = [
    [count((c) => c.kind === 'ended' && c.outcome === 'failed'), 'failed'],
    [count((c) => c.kind === 'stalled'), 'stalled'],
    [count((c) => c.kind === 'ended' && c.outcome === 'passed'), 'passed'],
    [count((c) => c.kind === 'ended' && (c.outcome === 'cancelled' || c.outcome === 'other')), 'ended otherwise']
  ].filter(([n]) => (n as number) > 0).map(([n, word]) => `${n} ${word}`)
  const attention = changes.filter((c) => c.kind === 'stalled' || c.outcome === 'failed').map((c) => c.session.computerName)
  const shown = attention.slice(0, 6).join(', ') + (attention.length > 6 ? `, and ${attention.length - 6} more` : '')
  return [{ title: parts.join(', '), body: attention.length ? `Needs a look: ${shown}` : 'All of them passed.' }]
}

export function notificationFor(change: Change): { title: string; body: string } {
  const entry = change.session
  const what = change.kind === 'stalled' ? 'stalled' : statusLabel(entry.statusName).toLowerCase()
  const context = [entry.tenantName, entry.action].filter(Boolean).join(' · ')
  // The last log line explains a failure or a stall; on a pass it's just whatever ran last.
  const explains = change.kind === 'stalled' || change.outcome === 'failed'
  const body = [context, explains && entry.lastLog ? `Last log: ${entry.lastLog}` : ''].filter(Boolean).join('\n')
  return { title: `${entry.computerName} ${what}`, body: body || `Session ${entry.id}` }
}

/** The brief an Investigate agent starts with. It reads; it does not act on the computer. */
export function investigatePrompt(entry: Tracked, url: string | null, now: number, stallMs: number): string {
  const phase = phaseOf(entry, now, stallMs)
  const state = phase === 'stalled' ? `has been ${statusLabel(entry.statusName).toLowerCase()} with no new log line for over ${formatAge(stallMs)}` : `ended as ${statusLabel(entry.statusName)}`
  const lines = [
    `ImmyBot maintenance session ${entry.id} on computer ${entry.computerName}` +
      (entry.computerId !== null ? ` (computer ID ${entry.computerId})` : '') +
      (entry.tenantName ? `, tenant ${entry.tenantName},` : '') +
      ` ${state}.`
  ]
  if (entry.action) lines.push(`It ran: ${entry.action}.`)
  if (url) lines.push(`Session page: ${url}`)
  if (entry.lastLog) lines.push(`Last log line: "${entry.lastLog}"`)
  lines.push(
    '',
    `Use the ImmyBot MCP server to read this session's logs and phases (MaintenanceSessions.GetSessionLogs and MaintenanceSessions.GetSessionPhases) and work out why it ${phase === 'stalled' ? 'stalled' : 'did not pass'}.`,
    'Only read. Do not rerun, resume or cancel the session, and do not run anything on the computer, without asking me first.',
    'Report the cause in plain words and the fix you recommend.'
  )
  return lines.join('\n')
}
