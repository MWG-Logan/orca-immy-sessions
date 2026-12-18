// The ImmyBot panel: first-run setup, the sessions being watched, and what to do about one.
// The worker does every ImmyBot call; this only asks it.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  EmptyState,
  Input,
  KeyValue,
  plugin,
  RadioGroup,
  read,
  RelativeTime,
  Row,
  set,
  shell,
  Skeleton,
  Stack,
  Table,
  Text,
  type PanelContext,
  type SessionsState,
  type WatchedSession
} from 'orca'
import './protocol'

const state = atom<SessionsState | null>(null)
const editing = atom(false)
const busy = atom(false)
const message = atom<{ tone: 'success' | 'danger'; text: string } | null>(null)
const selected = atom<number | null>(null)
const addDraft = atom('')
type Form = { method: 'pat' | 'app'; instanceUrl: string; watchEmail: string; token: string; entraTenant: string; clientId: string; secret: string }
const form = atom<Form>({ method: 'pat', instanceUrl: '', watchEmail: '', token: '', entraTenant: '', clientId: '', secret: '' })

function load(next: SessionsState): void {
  const first = read(state) === null
  set(state, next)
  if (first || !read(editing)) {
    set(form, { method: next.method, instanceUrl: next.instanceUrl, watchEmail: next.watchEmail, token: '', entraTenant: next.entraTenant, clientId: next.clientId, secret: '' })
  }
  // "Connected. No sessions…" from Test and save goes stale once a refresh finds some; the list
  // now says the connection works.
  if (read(message)?.tone === 'success' && !read(editing) && next.sessions.length > 0) set(message, null)
  const current = read(selected)
  if (current !== null && !next.sessions.some((s) => s.id === current)) set(selected, null)
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('sessions.changed', load))
  void plugin.request('sessions.get').then(load)
}

async function run(task: () => Promise<{ ok: boolean; message: string }>): Promise<boolean> {
  set(busy, true)
  set(message, null)
  try {
    const answer = await task()
    set(message, { tone: answer.ok ? 'success' : 'danger', text: answer.message })
    return answer.ok
  } catch (error) {
    set(message, { tone: 'danger', text: (error as Error).message })
    return false
  } finally {
    set(busy, false)
  }
}

async function save(): Promise<void> {
  const f = read(form)
  const ok = await run(() =>
    plugin.request(
      'setup.save',
      {
        method: f.method,
        instanceUrl: f.instanceUrl,
        watchEmail: f.watchEmail,
        entraTenant: f.entraTenant,
        clientId: f.clientId,
        // Left out when blank, to keep the stored one (a request carries plain JSON, no undefined).
        ...(f.token ? { token: f.token } : {}),
        ...(f.secret ? { secret: f.secret } : {})
      },
      { timeoutMs: 60000 }
    )
  )
  if (ok) {
    set(form, { ...read(form), token: '', secret: '' })
    set(editing, false)
  }
}

async function add(): Promise<void> {
  const ok = await run(() => plugin.request('sessions.add', { text: read(addDraft) }, { timeoutMs: 30000 }))
  if (ok) set(addDraft, '')
}

const field = (key: keyof Form) => (value: string) => set(form, { ...read(form), [key]: value })

function SetupForm({ current }: { current: SessionsState }) {
  const f = read(form)
  return (
    <Stack gap="md">
      {current.configured ? null : (
        <Callout tone="accent" title="Connect to ImmyBot" icon="plug">
          <Text>
            The plugin reads your ImmyBot maintenance sessions through ImmyBot's API, and only ever
            reads them. Whatever you sign in with is kept in Orca's encrypted store.
          </Text>
        </Callout>
      )}
      {current.secretProtection === 'unavailable' ? (
        <Callout tone="danger" title="No secure key store">
          <Text>Orca cannot encrypt secrets on this machine, so a token or secret cannot be saved.</Text>
        </Callout>
      ) : null}
      <Input label="ImmyBot address" placeholder="https://contoso.immy.bot" value={f.instanceUrl} onChange={field('instanceUrl')} />
      <Input label="Your ImmyBot email" placeholder="Sessions this user creates are watched" value={f.watchEmail} onChange={field('watchEmail')} />
      <RadioGroup
        label="Sign in with"
        value={f.method}
        options={[
          {
            value: 'pat',
            label: 'Personal access token',
            description: 'Create one in ImmyBot under Show more, then MCP. It acts as you, with your permissions.'
          },
          {
            value: 'app',
            label: 'App registration',
            description: 'An Entra app registration added to ImmyBot as a person, per ImmyBot\'s API documentation.'
          }
        ]}
        onChange={(value) => set(form, { ...read(form), method: value === 'app' ? 'app' : 'pat' })}
      />
      {f.method === 'pat' ? (
        <Input
          label="Personal access token"
          type="password"
          placeholder={current.hasToken ? 'Leave blank to keep the stored token' : undefined}
          value={f.token}
          onChange={field('token')}
          onSubmit={() => void save()}
        />
      ) : (
        <Stack gap="md">
          <Input label="Entra tenant" placeholder="Tenant ID or contoso.com" value={f.entraTenant} onChange={field('entraTenant')} />
          <Input label="Client ID" placeholder="App registration's Application (client) ID" value={f.clientId} onChange={field('clientId')} />
          <Input
            label="Client secret"
            type="password"
            placeholder={current.hasSecret ? 'Leave blank to keep the stored secret' : undefined}
            value={f.secret}
            onChange={field('secret')}
            onSubmit={() => void save()}
          />
        </Stack>
      )}
      <Row gap="xs">
        <Button tone="accent" icon="check" disabled={read(busy)} onPress={save}>
          {read(busy) ? 'Testing…' : 'Test and save'}
        </Button>
        {current.configured ? (
          <Button variant="ghost" onPress={() => set(editing, false)}>
            Cancel
          </Button>
        ) : null}
      </Row>
    </Stack>
  )
}

const PHASE_TONE = { active: 'accent', stalled: 'warning', passed: 'success', failed: 'danger', cancelled: 'neutral', other: 'neutral' } as const

function statusText(session: WatchedSession): string {
  const name = session.statusName === 'PartialPassed' ? 'Partially passed' : session.statusName.replace(/([a-z])([A-Z])/g, '$1 $2')
  return session.phase === 'stalled' ? `Stalled (${name.toLowerCase()})` : name
}

function Detail({ session }: { session: WatchedSession }) {
  return (
    <Card title={session.computerName} description={session.tenantName || undefined}>
      <Stack gap="sm">
        <Row gap="xs">
          <Badge tone={PHASE_TONE[session.phase]}>{statusText(session)}</Badge>
          {session.pinned ? <Badge>Pasted</Badge> : null}
        </Row>
        <KeyValue
          items={[
            { label: 'Session', value: session.id, code: true },
            { label: 'Ran', value: session.action ?? 'Not recorded' },
            ...(session.lastLog && session.phase !== 'passed' ? [{ label: 'Last log', value: session.lastLog }] : [])
          ]}
        />
        {session.updatedAt ? (
          <Text muted size="sm">
            Last update <RelativeTime at={session.updatedAt} />
          </Text>
        ) : null}
        <Row gap="xs" wrap>
          {session.url ? (
            <Button icon="open-external" onPress={() => shell.openExternal(session.url as string)}>
              Open in ImmyBot
            </Button>
          ) : null}
          {session.phase === 'failed' || session.phase === 'stalled' ? (
            <Button
              tone="accent"
              icon="agent"
              tooltip="Starts an agent in the focused workspace with a read-only brief on this session"
              disabled={read(busy)}
              onPress={() => run(() => plugin.request('sessions.investigate', { id: session.id }, { timeoutMs: 30000 }))}
            >
              Investigate
            </Button>
          ) : null}
          <Button
            variant="ghost"
            icon={session.pinned ? 'remove' : 'close'}
            tooltip={session.pinned ? 'Stop watching this session' : 'Hide it until its status changes'}
            onPress={() => plugin.request('sessions.remove', { id: session.id }).then(load)}
          >
            {session.pinned ? 'Stop watching' : 'Hide'}
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

function Sessions({ current }: { current: SessionsState }) {
  const chosen = current.sessions.find((s) => s.id === read(selected)) ?? null
  const anyUnseen = current.sessions.some((s) => s.unseen)
  return (
    <Stack gap="md">
      {current.lastError ? (
        <Callout tone="warning" title="Could not read ImmyBot">
          <Text>{current.lastError}</Text>
        </Callout>
      ) : null}
      {current.sessions.length === 0 ? (
        <EmptyState
          icon="activity"
          title="No sessions to watch"
          description="Sessions you start in ImmyBot, or that your agents start through the ImmyBot MCP server, show up here. Paste a link below to watch someone else's."
        />
      ) : (
        <Table
          label="Watched sessions"
          columns={[
            { key: 'computer', label: 'Computer' },
            { key: 'tenant', label: 'Tenant', hideBelow: 'md' },
            { key: 'status', label: 'Status', width: 'md' },
            { key: 'updated', label: 'Updated', width: 'sm', align: 'end' }
          ]}
          rows={current.sessions.map((s) => ({
            key: String(s.id),
            cells: {
              computer: s.unseen ? `● ${s.computerName}` : s.computerName,
              tenant: s.tenantName,
              status: statusText(s),
              updated: s.updatedAt ? { type: 'relative', at: s.updatedAt, format: 'short' } : null
            }
          }))}
          selectionMode="single"
          selected={chosen ? [String(chosen.id)] : []}
          onSelectionChange={({ keys }) => set(selected, keys.length ? Number(keys[0]) : null)}
          maxHeight="md"
        />
      )}
      {chosen ? <Detail session={chosen} /> : null}
      <Row gap="xs" align="end">
        <Input
          label="Watch a session"
          placeholder="Paste a session link or number"
          value={read(addDraft)}
          onChange={(v) => set(addDraft, v)}
          onSubmit={() => void add()}
        />
        <Button icon="add" disabled={read(busy) || !read(addDraft).trim()} onPress={add}>
          Watch
        </Button>
      </Row>
      <Row gap="xs" justify="between" wrap>
        <Row gap="xs">
          <Button variant="ghost" icon="refresh" disabled={read(busy)} onPress={() => plugin.request('sessions.refresh', undefined, { timeoutMs: 60000 }).then(load)}>
            Refresh
          </Button>
          {anyUnseen ? (
            <Button variant="ghost" icon="check" onPress={() => plugin.request('sessions.dismiss').then(load)}>
              Dismiss alerts
            </Button>
          ) : null}
        </Row>
        <Button variant="ghost" icon="settings" onPress={() => set(editing, true)}>
          Connection
        </Button>
      </Row>
      {current.lastRefreshAt ? (
        <Text muted size="sm">
          Read from ImmyBot <RelativeTime at={current.lastRefreshAt} />
        </Text>
      ) : null}
    </Stack>
  )
}

export default function Panel() {
  const current = read(state)
  const note = read(message)
  if (!current) return <Skeleton lines={4} label="Loading ImmyBot sessions" />
  return (
    <Stack gap="md">
      {note ? (
        <Text tone={note.tone} size="sm">
          {note.text}
        </Text>
      ) : null}
      {!current.configured || read(editing) ? (
        <Stack gap="md">
          <SetupForm current={current} />
          {current.configured && (current.hasSecret || current.hasToken) ? (
            <Button
              variant="ghost"
              tone="danger"
              icon="delete"
              onPress={() => plugin.request('setup.disconnect').then((next) => {
                load(next)
                set(editing, true)
              })}
            >
              Remove the stored token and secret
            </Button>
          ) : null}
        </Stack>
      ) : (
        <Sessions current={current} />
      )}
    </Stack>
  )
}
