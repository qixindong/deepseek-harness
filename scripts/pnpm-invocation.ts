/** Resolve shell-free pnpm subprocess invocations on every supported host. */

/** Executable and arguments suitable for {@link spawn}. */
export interface PnpmInvocation {
  command: string
  args: string[]
}

/**
 * Invoke pnpm through its JavaScript entrypoint because Windows cannot spawn
 * the pnpm.cmd shim without a shell.
 * @param args - pnpm arguments after the executable.
 * @param logPrefix - diagnostic prefix identifying the caller.
 * @returns a shell-free Node command and arguments.
 */
export function resolvePnpmInvocation(args: readonly string[], logPrefix: string): PnpmInvocation {
  const entrypoint = process.env.npm_execpath
  if (entrypoint === undefined || entrypoint === '') {
    throw new Error(`${logPrefix}: npm_execpath is unavailable; invoke this command through a pnpm package script.`)
  }
  return { command: process.execPath, args: [entrypoint, ...args] }
}
