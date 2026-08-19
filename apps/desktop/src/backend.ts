/**
 * Lifecycle owner for the `dsh web` child process used by Electron.
 * Readiness is the shipped CLI URL line; disposal sends SIGTERM and does not
 * settle until the child process has exited.
 */

import type { Readable } from 'node:stream'

/** Process subset returned by the desktop backend spawn. */
export interface HarnessProcess {
  readonly stdout: Readable | null
  readonly stderr: Readable | null
  kill(): boolean
  once(event: 'exit', listener: (code: number | null) => void): this
  once(event: 'error', listener: (error: Error) => void): this
}

/** Options accepted by the desktop backend spawn. */
export interface HarnessSpawnOptions {
  cwd: string
  env: NodeJS.ProcessEnv
  stdio: ['ignore', 'pipe', 'pipe']
}

/** Node-compatible process factory. */
export type HarnessSpawn = (
  executablePath: string,
  args: string[],
  options: HarnessSpawnOptions,
) => HarnessProcess

/** Running Harness backend owned by the Electron main process. */
export interface HarnessBackend {
  /** Canonical loopback URL printed after the complete Web plugin tree settles. */
  readonly url: URL
  /** Exit code when the backend stops. */
  readonly exited: Promise<number>
  /** Request graceful shutdown and wait until the child is reaped. */
  stop(): Promise<void>
}

const READY_LINE = /^dsh web: (http:\/\/127\.0\.0\.1:\d+)(?: \(LAN: .+\))?$/

/**
 * Start the real Web profile as a Node child process.
 * @param spawn - Child-process factory.
 * @param runtimePath - Node executable used by the repository CLI.
 * @param cliPath - Absolute path of the built dsh CLI entry.
 * @param cwd - Default workspace inherited by sessions created in this app.
 * @param environment - Environment supplied to the Web profile.
 * @param signal - Cancels startup and waits for the child process to exit.
 * @returns backend handle after the Loader tree has settled and printed its URL.
 */
export function startHarnessBackend(
  spawn: HarnessSpawn,
  runtimePath: string,
  cliPath: string,
  cwd: string,
  environment: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<HarnessBackend> {
  const child = spawn(runtimePath, [cliPath, 'web', '--port', '0'], {
    cwd,
    env: environment,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let exitCode: number | undefined
  let spawnError: Error | undefined
  let exitSettled = false
  let resolveExit: ((code: number) => void) | undefined
  const exited = new Promise<number>((resolve) => { resolveExit = resolve })
  const settleExit = (code: number): void => {
    if (exitSettled) return
    exitSettled = true
    exitCode = code
    resolveExit?.(code)
  }
  child.once('exit', (code) => {
    settleExit(code ?? 1)
  })
  child.once('error', (error) => {
    spawnError = error
    settleExit(1)
  })
  const stdout = child.stdout
  const stderr = child.stderr
  if (stdout === null || stderr === null) {
    child.kill()
    return exited.then<never>(() => {
      throw new Error('desktop: Harness backend did not expose piped output')
    })
  }
  stderr.on('data', (chunk: Buffer | string) => { process.stderr.write(chunk) })

  return new Promise<HarnessBackend>((resolve, reject) => {
    let pending = ''
    let ready = false
    let aborted = false
    const abort = (): void => {
      if (ready || aborted) return
      aborted = true
      child.kill()
    }
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted === true) abort()
    void exited.then((code) => {
      if (ready) return
      const reason = spawnError !== undefined
        ? `desktop: failed to start Harness backend: ${spawnError.message}`
        : aborted
          ? 'desktop: Harness backend startup was cancelled'
          : `desktop: Harness backend exited before readiness with code ${String(code)}`
      reject(new Error(reason))
    })

    stdout.on('data', (chunk: Buffer | string) => {
      process.stdout.write(chunk)
      pending += chunk.toString()
      let newline = pending.indexOf('\n')
      while (newline !== -1) {
        const line = pending.slice(0, newline).replace(/\r$/, '')
        pending = pending.slice(newline + 1)
        const match = READY_LINE.exec(line)
        if (!ready && match?.[1] !== undefined) {
          ready = true
          signal?.removeEventListener('abort', abort)
          const url = new URL(match[1])
          resolve({
            url,
            exited,
            async stop() {
              if (exitCode !== undefined) return
              child.kill()
              await exited
            },
          })
        }
        newline = pending.indexOf('\n')
      }
    })
  })
}
