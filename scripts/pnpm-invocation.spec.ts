import { afterEach, describe, expect, it } from 'vitest'
import { resolvePnpmInvocation } from './pnpm-invocation.ts'

const originalEntrypoint = process.env.npm_execpath

afterEach(() => {
  if (originalEntrypoint === undefined) Reflect.deleteProperty(process.env, 'npm_execpath')
  else process.env.npm_execpath = originalEntrypoint
})

describe('resolvePnpmInvocation', () => {
  it('runs the JavaScript entrypoint through Node instead of a platform shim', () => {
    process.env.npm_execpath = String.raw`C:\pnpm\pnpm.cjs`

    expect(resolvePnpmInvocation(['run', 'build'], 'test-builder')).toEqual({
      command: process.execPath,
      args: [String.raw`C:\pnpm\pnpm.cjs`, 'run', 'build'],
    })
  })

  it('rejects direct launches that do not expose the pnpm entrypoint', () => {
    Reflect.deleteProperty(process.env, 'npm_execpath')

    expect(() => resolvePnpmInvocation([], 'test-builder')).toThrow(
      'test-builder: npm_execpath is unavailable; invoke this command through a pnpm package script.',
    )
  })
})
