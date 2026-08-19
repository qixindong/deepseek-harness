/**
 * Build the current platform's Electron distribution with a relocatable dsh
 * CLI closure. The packaged main process still invokes the supported system
 * Node runtime and reports its absence as a startup failure.
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { build, type AfterPackContext } from 'electron-builder'
import { resolveLinuxNodePtyAddon } from '../../../scripts/linux-node-pty-addon.ts'
import { resolvePnpmInvocation } from '../../../scripts/pnpm-invocation.ts'
import { stageDeployedPackage, verifyDeployedPackage } from '../../../scripts/stage-deployed-package.ts'

const desktopRoot = resolve(import.meta.dirname, '..')
const root = resolve(desktopRoot, '../..')
const stagingRoot = join(desktopRoot, '.build')
const appStaging = join(stagingRoot, 'app')
const backendStaging = join(stagingRoot, 'backend')
const outputDirectory = join(root, 'build')
const mainSource = join(desktopRoot, 'lib', 'main.js')
const cliSource = join(root, 'apps', 'cli', 'lib', 'bin.js')
const desktopRequire = createRequire(join(desktopRoot, 'package.json'))

/** Run one inherited-stdio subprocess and reject on spawn or exit failure. */
function run(command: string, args: string[]): Promise<void> {
  console.log(`build-desktop: ${[command, ...args].join(' ')}`)
  return new Promise<void>((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: 'inherit' })
    child.once('error', (error) => {
      reject(new Error(`build-desktop: failed to start ${command}: ${error.message}`))
    })
    child.once('exit', (code, signal) => {
      if (code === 0) resolvePromise()
      else reject(new Error(`build-desktop: command exited with ${code === null ? `signal ${String(signal)}` : `code ${String(code)}`}`))
    })
  })
}

/** Run pnpm through its shell-free JavaScript entrypoint. */
function runPnpm(args: string[]): Promise<void> {
  const invocation = resolvePnpmInvocation(args, 'build-desktop')
  return run(invocation.command, invocation.args)
}

/** Read a JSON object from a required manifest path. */
async function readManifest(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
}

/** Restore the Linux PTY addon omitted from pnpm's legacy deploy output. */
async function stageLinuxPty(): Promise<void> {
  if (process.platform !== 'linux') return
  if (process.arch !== 'x64' && process.arch !== 'arm64') {
    throw new Error(`build-desktop: unsupported Linux architecture ${process.arch}.`)
  }
  const packageDirectory = join(
    root,
    'packages',
    'subprocess',
    'subprocess-local',
    'node_modules',
    'node-pty',
  )
  const source = resolveLinuxNodePtyAddon(packageDirectory, process.arch, 'build-desktop')
  const destination = join(backendStaging, 'node_modules', 'node-pty', 'build', 'Release', 'pty.node')
  await mkdir(join(backendStaging, 'node_modules', 'node-pty', 'build', 'Release'), { recursive: true })
  await copyFile(source, destination)
}

/** Resolve Electron's platform-specific resources directory after app packing. */
function packagedResourcesPath(context: AfterPackContext): string {
  return context.electronPlatformName === 'darwin'
    ? join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : join(context.appOutDir, 'resources')
}

/** Reject a package that omitted the CLI or any direct production dependency. */
async function verifyPackagedBackend(context: AfterPackContext): Promise<void> {
  const backend = join(packagedResourcesPath(context), 'backend')
  const cli = join(backend, 'lib', 'bin.js')
  if (!existsSync(cli)) throw new Error(`build-desktop: packaged dsh CLI is missing at ${cli}.`)
  await verifyDeployedPackage(backend, 'build-desktop: packaged backend')
}

async function main(): Promise<void> {
  if (!existsSync(mainSource) || !existsSync(cliSource)) {
    throw new Error('build-desktop: required lib artifacts are missing; run pnpm run build before packaging.')
  }

  const rootManifest = await readManifest(join(root, 'package.json'))
  const version = rootManifest.version
  if (typeof version !== 'string' || version === '') {
    throw new Error('build-desktop: root package.json must declare a non-empty version.')
  }
  const desktopManifest = await readManifest(join(desktopRoot, 'package.json'))
  if (desktopManifest.version !== version) {
    throw new Error('build-desktop: desktop package version must match the root package version.')
  }
  const electronManifest = await readManifest(desktopRequire.resolve('electron/package.json'))
  const electronVersion = electronManifest.version
  if (typeof electronVersion !== 'string' || electronVersion === '') {
    throw new Error('build-desktop: installed Electron package must declare a non-empty version.')
  }

  await stageDeployedPackage({
    repositoryRoot: root,
    staging: backendStaging,
    sourceNodeModules: join(root, 'apps', 'cli', 'node_modules'),
    logPrefix: 'build-desktop',
    omittedFiles: ['README.md', 'README.zh.md', 'README.i18n.yaml'],
    deploy: () => runPnpm([
      '--filter',
      '@deepseek-ai/dsh',
      'deploy',
      '--legacy',
      '--prod',
      '--config.node-linker=hoisted',
      '--config.auto-install-peers=false',
      '--config.link-workspace-packages=true',
      backendStaging,
    ]),
  })
  await stageLinuxPty()

  await rm(appStaging, { recursive: true, force: true })
  await mkdir(join(appStaging, 'lib'), { recursive: true })
  await copyFile(mainSource, join(appStaging, 'lib', 'main.js'))
  await mkdir(join(appStaging, 'assets'), { recursive: true })
  await copyFile(join(desktopRoot, 'assets', 'app-icon.png'), join(appStaging, 'assets', 'app-icon.png'))
  await writeFile(join(appStaging, 'package.json'), `${JSON.stringify({
    ...desktopManifest,
    name: 'deepseek-harness-desktop',
    version,
    private: true,
    type: 'module',
    main: 'lib/main.js',
    publishConfig: undefined,
    repository: undefined,
    files: undefined,
    scripts: undefined,
    dependencies: undefined,
    devDependencies: undefined,
  }, null, 2)}\n`)

  const products = await build({
    projectDir: appStaging,
    config: {
      appId: 'ai.deepseek.harness',
      productName: 'DeepSeek Harness',
      artifactName: 'DeepSeek-Harness-${version}-${os}-${arch}.${ext}',
      icon: join(appStaging, 'assets', 'app-icon.png'),
      electronVersion,
      asar: true,
      npmRebuild: false,
      directories: { output: outputDirectory },
      files: ['lib/main.js', 'package.json', 'assets/**'],
      extraResources: [
        { from: backendStaging, to: 'backend', filter: ['**/*', '!node_modules{,/**/*}'] },
        { from: join(backendStaging, 'node_modules'), to: 'backend/node_modules', filter: ['**/*'] },
      ],
      afterPack: verifyPackagedBackend,
      linux: { target: ['AppImage', 'deb'], category: 'Development', syncDesktopName: true },
      mac: { target: ['dmg'], category: 'public.app-category.developer-tools' },
      win: { target: ['nsis'] },
    },
  })
  console.log(`build-desktop: products in ${outputDirectory}`)
  for (const product of products) console.log(`  ${product}`)
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
