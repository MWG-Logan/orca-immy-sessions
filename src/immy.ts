// A read-only ImmyBot REST client: a bearer token (your personal access token, or an Entra
// client-credentials token for an app registration), then GETs on three maintenance-session paths
// and nothing else.
//
// Read-only is enforced here, not left to callers: ImmyBot cancels a session with a plain GET
// (`/maintenance-sessions/{id}/cancel`), so "only GET" is not enough. `assertReadOnly` refuses any
// path but the three below before a request leaves the worker.

export interface ImmyConfig {
  /** `https://contoso.immy.bot`, no trailing slash. */
  instanceUrl: string
  /** `pat`: a personal access token, acting as you. `app`: an Entra app registration. */
  method: 'pat' | 'app'
  /** The personal access token, for `pat`. */
  token: string
  /** Tenant ID or verified domain of the Entra tenant holding the app registration. */
  entraTenant: string
  clientId: string
  clientSecret: string
  /** The ImmyBot user whose sessions are watched. */
  watchEmail: string
}

/** One maintenance session as the list (`/dx`) and single-session reads return it. */
export interface ImmySession {
  id: number
  computerId: number | null
  computerName: string
  tenantName: string
  status: number
  statusName: string
  action: string | null
  createdAt: number | null
  updatedAt: number | null
}

export class ImmyError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message)
  }
}

/** Swappable in tests. */
export const http = {
  fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init)
}

const READ_ONLY_PATHS = [
  /^\/api\/v1\/maintenance-sessions\/dx$/,
  /^\/api\/v1\/maintenance-sessions\/\d+$/,
  /^\/api\/v1\/maintenance-sessions\/\d+\/last-log$/
]

export function assertReadOnly(path: string): void {
  if (!READ_ONLY_PATHS.some((pattern) => pattern.test(path))) {
    throw new ImmyError(`Refused ${path}: this plugin only reads maintenance sessions`)
  }
}

/** `contoso`, `contoso.immy.bot` or a full URL → `https://contoso.immy.bot`. Null when unusable. */
export function normalizeInstance(text: string): string | null {
  let value = text.trim().replace(/\/+$/, '')
  if (!value) return null
  if (!/^https?:\/\//i.test(value)) value = /\./.test(value) ? `https://${value}` : `https://${value}.immy.bot`
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || !url.hostname.includes('.')) return null
  return `https://${url.hostname.toLowerCase()}`
}

export function missingConfig(config: ImmyConfig): string[] {
  const missing: string[] = []
  if (!normalizeInstance(config.instanceUrl)) missing.push('ImmyBot address')
  if (config.method === 'pat') {
    if (!config.token) missing.push('personal access token')
  } else {
    if (!config.entraTenant.trim()) missing.push('Entra tenant')
    if (!config.clientId.trim()) missing.push('client ID')
    if (!config.clientSecret) missing.push('client secret')
  }
  if (!config.watchEmail.trim()) missing.push('your ImmyBot email')
  return missing
}

/** A session's page in ImmyBot, as people paste it. */
export function sessionUrl(instanceUrl: string, computerId: number | null, sessionId: number): string | null {
  const base = normalizeInstance(instanceUrl)
  if (!base || computerId === null) return null
  return `${base}/computers/${computerId}/sessions/${sessionId}`
}

/** A pasted session link (`…/computers/12/sessions/345`) or a bare number → the session id. */
export function parseSessionInput(text: string): number | null {
  const trimmed = text.trim()
  const fromUrl = /\/sessions\/(\d+)(?:[/?#]|$)/.exec(trimmed)
  const raw = fromUrl ? fromUrl[1] : /^#?(\d+)$/.exec(trimmed)?.[1]
  if (!raw) return null
  const id = Number(raw)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

/** ImmyBot's SessionStatus, in its declared order (the API sends the number). */
export const STATUS_NAMES = [
  'Passed',
  'Running',
  'Failed',
  'Created',
  'Cancelled',
  'Postponed',
  'Pending',
  'PartialPassed',
  'PendingConnectivity',
  'Missed',
  'MaxTrackedDevicesPerMonthExceeded',
  'PendingPreflight',
  'PendingEphemeralAgentConnection',
  'MaintenanceForTrackableDevicesNotAllowed',
  'Expired'
] as const

const ACTIVE = new Set(['Running', 'Created', 'Postponed', 'Pending', 'PendingConnectivity', 'PendingPreflight', 'PendingEphemeralAgentConnection'])

export type Outcome = 'active' | 'passed' | 'failed' | 'cancelled' | 'other'

export function outcomeOf(statusName: string): Outcome {
  if (ACTIVE.has(statusName)) return 'active'
  if (statusName === 'Passed') return 'passed'
  // PartialPassed means some action failed: the person needs to look, so it counts as failed.
  if (statusName === 'Failed' || statusName === 'PartialPassed') return 'failed'
  if (statusName === 'Cancelled') return 'cancelled'
  return 'other'
}

/** `PendingConnectivity` → `Pending connectivity`. */
export function statusLabel(statusName: string): string {
  if (statusName === 'PartialPassed') return 'Partially passed'
  const words = statusName.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

function parseTime(value: unknown): number | null {
  if (typeof value !== 'string' || !value) return null
  // ImmyBot sends UTC; a value without a zone is UTC too.
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : `${value}Z`
  const at = Date.parse(iso)
  return Number.isNaN(at) ? null : at
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const int = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)

export function toSession(row: Record<string, unknown>): ImmySession | null {
  const id = int(row.id)
  if (id === null) return null
  const status = int(row.sessionStatus) ?? -1
  const statusName = text(row.statusName) || STATUS_NAMES[status] || 'Unknown'
  return {
    id,
    computerId: int(row.computerId),
    computerName: text(row.computerName) || (int(row.computerId) !== null ? `Computer ${row.computerId}` : 'Unknown computer'),
    tenantName: text(row.tenantName),
    status,
    statusName,
    action: text(row.maintenanceActionDisplayName) || null,
    createdAt: parseTime(row.createdDate ?? row.createdDateUTC),
    updatedAt: parseTime(row.updatedDate ?? row.updatedDateUTC)
  }
}

interface Token {
  value: string
  expiresAt: number
}

export class ImmyClient {
  private token: Token | null = null

  constructor(
    private readonly config: ImmyConfig,
    private readonly now: () => number = () => Date.now()
  ) {}

  private get base(): string {
    const base = normalizeInstance(this.config.instanceUrl)
    if (!base) throw new ImmyError('The ImmyBot address is not a valid https address')
    return base
  }

  private async accessToken(signal?: AbortSignal): Promise<string> {
    if (this.config.method === 'pat') return this.config.token
    if (this.token && this.token.expiresAt - 60_000 > this.now()) return this.token.value
    const tenant = encodeURIComponent(this.config.entraTenant.trim())
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.config.clientId.trim(),
      client_secret: this.config.clientSecret,
      scope: `${this.base}/.default`
    })
    let response: Response
    try {
      response = await http.fetch(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal
      })
    } catch (error) {
      throw new ImmyError(`Could not reach Microsoft sign-in: ${(error as Error).message}`)
    }
    const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>
    if (!response.ok || typeof payload.access_token !== 'string') {
      // AADSTS codes say what is wrong (bad secret, unknown client, no consent); keep the first line.
      const detail = text(payload.error_description).split(/\r?\n/)[0] || `HTTP ${response.status}`
      throw new ImmyError(`Sign-in failed: ${detail}`, response.status)
    }
    const seconds = typeof payload.expires_in === 'number' ? payload.expires_in : Number(payload.expires_in) || 3600
    this.token = { value: payload.access_token, expiresAt: this.now() + seconds * 1000 }
    return this.token.value
  }

  private async get(path: string, query: Record<string, string> = {}, signal?: AbortSignal): Promise<unknown> {
    assertReadOnly(path)
    const url = new URL(path, this.base)
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
    const token = await this.accessToken(signal)
    let response: Response
    try {
      response = await http.fetch(url.toString(), {
        method: 'GET',
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        signal
      })
    } catch (error) {
      throw new ImmyError(`Could not reach ImmyBot: ${(error as Error).message}`)
    }
    if (response.status === 401) this.token = null
    if (response.status === 429) throw new ImmyError('ImmyBot is rate limiting this token; it will retry at the next refresh', 429)
    if (!response.ok) {
      const hint =
        response.status === 401 || response.status === 403
          ? this.config.method === 'pat'
            ? ' (has the token expired or been revoked, and may your role use the API with it?)'
            : ' (is the app registration added to ImmyBot as a person with a user?)'
          : response.status === 404
            ? ' (not found)'
            : ''
      throw new ImmyError(`ImmyBot answered HTTP ${response.status}${hint}`, response.status)
    }
    return response.json()
  }

  /** Sessions created by the watched user since `sinceMs`, newest first. */
  async mySessions(sinceMs: number, signal?: AbortSignal): Promise<ImmySession[]> {
    const since = new Date(sinceMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const filter = JSON.stringify([
      ['createdByEmail', '=', this.config.watchEmail.trim()],
      'and',
      ['createdDate', '>=', since]
    ])
    const data = (await this.get(
      '/api/v1/maintenance-sessions/dx',
      {
        sessionType: '2',
        take: '50',
        filter,
        sort: JSON.stringify([{ selector: 'createdDate', desc: true }]),
        select: JSON.stringify([
          'id',
          'computerId',
          'computerName',
          'tenantName',
          'sessionStatus',
          'statusName',
          'maintenanceActionDisplayName',
          'createdDate',
          'updatedDate'
        ])
      },
      signal
    )) as { data?: unknown }
    const rows = Array.isArray(data?.data) ? data.data : []
    return rows.flatMap((row) => {
      const session = row && typeof row === 'object' ? toSession(row as Record<string, unknown>) : null
      return session ? [session] : []
    })
  }

  async session(id: number, signal?: AbortSignal): Promise<ImmySession> {
    const row = await this.get(`/api/v1/maintenance-sessions/${id}`, {}, signal)
    const session = row && typeof row === 'object' ? toSession(row as Record<string, unknown>) : null
    if (!session) throw new ImmyError(`Session ${id} came back empty`)
    return session
  }

  /**
   * The newest log line: its time and message (trimmed to one short paragraph). The time is the
   * real sign of life: a session's own `updatedDate` can sit still for half an hour while its
   * log keeps growing.
   */
  async lastLog(id: number, signal?: AbortSignal): Promise<{ at: number | null; message: string | null }> {
    const body = await this.get(`/api/v1/maintenance-sessions/${id}/last-log`, {}, signal)
    const row = (Array.isArray(body) ? body[0] : body) as Record<string, unknown> | null | undefined
    if (!row || typeof row !== 'object') return { at: null, message: null }
    const flat = text(row.message).replace(/\s+/g, ' ').trim()
    return {
      at: parseTime(row.time ?? row.updatedTime),
      message: !flat ? null : flat.length > 300 ? `${flat.slice(0, 297)}...` : flat
    }
  }
}
