# ImmyBot Sessions for Orca

Watches the ImmyBot maintenance sessions you start, so you don't have to keep a browser tab on
them:

```
ImmyBot · 1 failed · 2 running
```

- **Status bar**: how many of your sessions are running, stalled or failed. Hover for each one's
  computer, tenant and status. Click it to open the session that needs you.
- **Notifications** when a session passes, fails or stalls, with ImmyBot's last log line for a
  failure.
- **ImmyBot panel** in the right sidebar: every watched session, a box to paste someone else's
  session link, and **Investigate**, which starts an agent in the focused workspace with a
  read-only brief on a failed or stalled session.

"Your sessions" are the ones ImmyBot records as created by your ImmyBot user. The ImmyBot MCP
server acts as you, so sessions your agents start through it should show up the same way, in a
chat or a terminal. That last part hasn't been tested yet.

## Install

**In Orca:** open **Settings → Plugins**, choose **Add plugin → From a Git URL…**, paste
`https://github.com/MWG-Logan/orca-immy-sessions` into **Repository URL** and click **Install**.
Orca shows what the plugin can access; click **Enable plugin** to turn it on.

**From a terminal:**

```sh
orca plugin install MWG-Logan/orca-immy-sessions
```

It stops to show what the plugin can access and prints the command to approve it; run that.

## Update

When a new release is out, its row under **Settings → Plugins** says *update available*: click
**Update** on it, or **Update all…**. From a terminal:

```sh
orca plugin update mwg-logan.immy-sessions
```

## Setup

The plugin calls the ImmyBot API itself. Open the **ImmyBot** panel in the right sidebar, enter
your ImmyBot address and your own ImmyBot email, and pick one way to sign in.

**Personal access token (simplest).** In ImmyBot, open **Show more → MCP** and click
**Create token**
([ImmyBot docs](https://www.immy.bot/documentation/basic-instance-management/connect-an-ai-client/)).
Choose **Read only**: the plugin never changes anything. Paste the token into the panel. It acts
as you, with your permissions.

**App registration (one for the whole team).** Follow ImmyBot's
[API documentation](https://www.immy.bot/documentation/reference/api-documentation/):

1. In Microsoft Entra, create an app registration. Copy its client ID, create a client secret
   and copy the secret's value.
2. In **Enterprise applications**, open the same app and copy its object ID.
3. In ImmyBot, open **Show more → People → New**, paste the object ID into **AD External ID**,
   then create a user from that person and grant it admin privileges.
4. In the panel, choose **App registration** and enter the Entra tenant (ID or domain), the
   client ID and the client secret.

Each person still enters their own email, which only decides whose sessions are watched.

That app registration is an ImmyBot admin, so its secret could change anything in ImmyBot. The
plugin stays read-only because its client allows only the three paths under
[What it reads](#what-it-reads-and-what-it-never-does).

Click **Test and save**. The details are tested before they're kept: the plugin signs in and
lists your recent sessions. The token or secret goes in Orca's encrypted secrets store (the OS
key store), never in settings or files. Until setup is done the status bar shows
**ImmyBot: set up**.

## What it reads, and what it never does

The plugin only reads. Its client refuses any path but these three, before a request leaves Orca:

| Path | Used for |
| --- | --- |
| `GET /api/v1/maintenance-sessions/dx` | Your sessions in the look-back window (filtered by creator email and date) |
| `GET /api/v1/maintenance-sessions/{id}` | A session you pasted, or one of yours still running past the look-back window |
| `GET /api/v1/maintenance-sessions/{id}/last-log` | The newest log line of each Running session (up to 15 per refresh, quietest first) and of a failed one |

That guard matters because ImmyBot cancels a session with a plain GET
(`/maintenance-sessions/{id}/cancel`), so "GET only" would not be enough.

**Investigate** starts an agent (Claude by default; change **Agent for Investigate** in settings)
with a brief that tells it to read the session's logs through the ImmyBot MCP server, explain the
cause and suggest a fix. It also tells it not to rerun, resume or cancel the session or run
anything on the computer without asking you. The agent needs the ImmyBot MCP server configured.

## How it decides

| Shown | Rule |
| --- | --- |
| Running | ImmyBot says Running, Created, Pending, Postponed or one of the Pending… states |
| Stalled | Running with no new log line for **Stalled after** minutes (default 20). ImmyBot's own "updated" time doesn't move while a session logs, so the newest log line is the signal. Waiting states (Created, Postponed, Pending…, such as an offline computer) never count as stalled |
| Failed | Failed, or Partially passed (some action failed, so it needs a look) |
| Passed / Cancelled | As ImmyBot says |

Each run of a session is announced once: when it ends, or when it first stalls. A rerun starts a
new run. The very first read after install only catches up, so sessions that ended before then
are listed but not announced. After that the plugin remembers what it has seen, so a session that
ended while Orca was closed is announced when Orca starts, and nothing is announced twice.

ImmyBot is read every **Refresh interval** (default 60 seconds) while any watched session is
active, and every five minutes otherwise, so new sessions still turn up. Your sessions are kept
for the **Look back** window (default 12 hours); one still running past it stays until it ends.
Pasted ones are kept until a day after they end, 20 at most.

If many sessions end at once (a push to a whole tenant), you get one summary notification instead
of one per computer.

**Hide** removes one of your sessions from the list until its status changes. **Stop watching**
drops a pasted one.

## Develop

```sh
orca plugin test .          # src/*.test.ts(x): rules, worker over a mock host and fake ImmyBot, panel
orca plugin check .         # renders the panel per src/panel.check.ts scenario
npx -p typescript tsc -p .  # type-check against .orca/types (orca plugin types . writes them)
orca plugin dev watch .     # load into Orca with hot reload; needs your approval of its access
```

| File | Holds |
| --- | --- |
| `src/worker.ts` | Polling, notifications, status bar item, commands, panel requests |
| `src/immy.ts` | Read-only ImmyBot client: token or Entra sign-in, the three allowed paths, status mapping, link parsing |
| `src/sessions.ts` | Tracking: what changed since the last read, stalls, pruning, status bar text, the Investigate brief |
| `src/panel.tsx` | Setup, the session table and per-session actions |
| `src/protocol.ts` | Panel ↔ worker requests and events |
| `src/opener.ts` | Opens a session link from the status bar (Orca's `shell.openExternal` is panel-only) |
