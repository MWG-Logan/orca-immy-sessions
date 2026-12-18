// The few Node APIs the worker uses. Orca's typings carry no Node types and the plugin has no
// node_modules, so these are declared here for `tsc`; at run time the worker is real Node.

declare module 'node:child_process' {
  interface ChildProcess {
    on(event: 'error', listener: (error: Error) => void): this
    unref(): void
  }
  export function spawn(
    command: string,
    args: readonly string[],
    options?: { detached?: boolean; stdio?: 'ignore'; windowsHide?: boolean }
  ): ChildProcess
}

declare const process: { platform: string }
