// Opens a URL in the default browser from the worker. Orca's own `shell.openExternal` is for
// panels only (it needs a press inside the panel), and the status bar runs a worker command.
import { spawn } from 'node:child_process'

/** Swappable in tests. */
export const opener = {
  open(url: string): void {
    if (!/^https:\/\//i.test(url)) throw new Error('Only https links are opened')
    const [command, args] =
      process.platform === 'win32'
        ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
        : process.platform === 'darwin'
          ? ['open', [url]]
          : ['xdg-open', [url]]
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true })
    child.on('error', () => undefined)
    child.unref()
  }
}
