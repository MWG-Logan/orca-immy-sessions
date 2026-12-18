// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
export {}

declare module 'orca' {
  /** How a session reads in the panel and status bar. */
  type SessionPhase = 'active' | 'stalled' | 'passed' | 'failed' | 'cancelled' | 'other'

  interface WatchedSession {
    id: number
    computerId: number | null
    computerName: string
    tenantName: string
    /** ImmyBot's own status name: Running, Passed, PartialPassed, Failed... */
    statusName: string
    phase: SessionPhase
    /** What ran, when ImmyBot says (a single action's name, or full maintenance). */
    action: string | null
    createdAt: number | null
    updatedAt: number | null
    /** Pasted by hand rather than found as one of yours. */
    pinned: boolean
    /** Ended badly and not yet dismissed in the panel. */
    unseen: boolean
    /** The last log line ImmyBot recorded, kept once the session has failed or stalled. */
    lastLog: string | null
    url: string | null
  }

  interface SessionsState {
    /** Instance, tenant, client ID, secret and email are all in place. */
    configured: boolean
    /** What setup still needs, in words. */
    missing: string[]
    /** `pat`: a personal access token. `app`: an Entra app registration. */
    method: 'pat' | 'app'
    instanceUrl: string
    entraTenant: string
    clientId: string
    watchEmail: string
    /** An app registration client secret is stored. */
    hasSecret: boolean
    /** A personal access token is stored. */
    hasToken: boolean
    /** `os-keyring` when the secret is encrypted at rest; `unavailable` when it cannot be stored. */
    secretProtection: string
    /** Newest first. */
    sessions: WatchedSession[]
    lastRefreshAt: number | null
    lastError: string | null
  }

  interface PluginRequests {
    'sessions.get': { output: SessionsState }
    /** Tests the details against ImmyBot and keeps them only when they work. Leave the token or
     *  secret out to keep the stored one. */
    'setup.save': {
      input: {
        method: 'pat' | 'app'
        instanceUrl: string
        watchEmail: string
        token?: string
        entraTenant: string
        clientId: string
        secret?: string
      }
      output: { ok: boolean; message: string }
    }
    /** Deletes the stored token and client secret. */
    'setup.disconnect': { output: SessionsState }
    /** Watches a session by its link or number, even one someone else started. */
    'sessions.add': { input: { text: string }; output: { ok: boolean; message: string } }
    /** Stops watching a session (a pinned one), or hides one of yours until it changes. */
    'sessions.remove': { input: { id: number }; output: SessionsState }
    /** Clears the failed and stalled badges. */
    'sessions.dismiss': { output: SessionsState }
    'sessions.refresh': { output: SessionsState }
    /** Starts an agent in the focused workspace, briefed on the session. */
    'sessions.investigate': { input: { id: number }; output: { ok: boolean; message: string } }
  }

  interface PluginPanelEvents {
    /** Posted after anything the panel shows changes. */
    'sessions.changed': SessionsState
  }
}
