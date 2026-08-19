import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import {
  startHarnessBackend,
  type HarnessProcess,
  type HarnessSpawn,
  type HarnessSpawnOptions,
} from '../src/backend.ts'

class FakeHarnessProcess implements HarnessProcess {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  private exitListener: ((code: number | null) => void) | undefined
  private errorListener: ((error: Error) => void) | undefined
  readonly kill = vi.fn(() => {
    this.exit(0)
    return true
  })

  once(event: 'exit' | 'error', listener: ((code: number | null) => void) | ((error: Error) => void)): this {
    if (event === 'exit') {
      this.exitListener = listener as (code: number | null) => void
    } else {
      this.errorListener = listener as (error: Error) => void
    }
    return this
  }

  exit(code: number): void {
    this.exitListener?.(code)
  }

  fail(error: Error): void {
    this.errorListener?.(error)
  }
}

describe('Electron Harness backend', () => {
  it('boots the Web profile and waits for its readiness line', async () => {
    const child = new FakeHarnessProcess()
    let invocation: { path: string; args: string[]; options: HarnessSpawnOptions } | undefined
    const spawn: HarnessSpawn = (path, args, options) => {
      invocation = { path, args, options }
      return child
    }
    const starting = startHarnessBackend(
      spawn,
      'node',
      '/app/dsh.js',
      '/workspace',
      { TEST: 'yes' },
    )

    child.stdout.write('booting\n')
    child.stdout.write('dsh web: http://127.0.0.1:43125\n')
    const backend = await starting

    expect(invocation).toEqual({
      path: 'node',
      args: ['/app/dsh.js', 'web', '--port', '0'],
      options: {
        cwd: '/workspace',
        env: { TEST: 'yes' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    })
    expect(backend.url.href).toBe('http://127.0.0.1:43125/')
    await backend.stop()
    expect(child.kill).toHaveBeenCalledOnce()
    await expect(backend.exited).resolves.toBe(0)
  })

  it('rejects when the backend exits before readiness', async () => {
    const child = new FakeHarnessProcess()
    const starting = startHarnessBackend(
      () => child,
      'node',
      '/app/dsh.js',
      '/workspace',
      {},
    )
    child.exit(7)
    await expect(starting).rejects.toThrow('exited before readiness with code 7')
  })

  it('cancels startup and waits for the backend to exit', async () => {
    const child = new FakeHarnessProcess()
    const controller = new AbortController()
    const starting = startHarnessBackend(
      () => child,
      'node',
      '/app/dsh.js',
      '/workspace',
      {},
      controller.signal,
    )

    controller.abort()

    await expect(starting).rejects.toThrow('startup was cancelled')
    expect(child.kill).toHaveBeenCalledOnce()
  })

  it('reports a Node process spawn failure', async () => {
    const child = new FakeHarnessProcess()
    const starting = startHarnessBackend(
      () => child,
      'node',
      '/app/dsh.js',
      '/workspace',
      {},
    )

    child.fail(new Error('spawn node ENOENT'))

    await expect(starting).rejects.toThrow('failed to start Harness backend: spawn node ENOENT')
  })

  it('rejects a fork without piped output', async () => {
    const child = new FakeHarnessProcess()
    const missingOutput: HarnessProcess = {
      stdout: null,
      stderr: null,
      kill: child.kill,
      once: child.once.bind(child),
    }
    await expect(startHarnessBackend(
      () => missingOutput,
      'node',
      '/app/dsh.js',
      '/workspace',
      {},
    ))
      .rejects.toThrow('did not expose piped output')
    expect(child.kill).toHaveBeenCalledOnce()
  })
})
