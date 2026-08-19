/**
 * Electron application assembly: a sandboxed BrowserWindow over the shipped
 * `dsh web` profile. The main process owns the backend child process and
 * waits for its complete shutdown before allowing Electron to exit.
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, dialog, session } from 'electron'
import { startHarnessBackend, type HarnessBackend } from './backend.ts'

const DESKTOP_ROOT = fileURLToPath(new URL('..', import.meta.url))
const ICON_PATH = join(DESKTOP_ROOT, 'assets', 'app-icon.png')
const CLI_PATH = app.isPackaged
  ? join(process.resourcesPath, 'backend', 'lib', 'bin.js')
  : fileURLToPath(new URL('../../cli/lib/bin.js', import.meta.url))
const DEVELOPMENT_WORKSPACE = fileURLToPath(new URL('../../..', import.meta.url))

let backend: HarnessBackend | undefined
let backendStarting: Promise<HarnessBackend> | undefined
let startupAbort: AbortController | undefined
let mainWindow: BrowserWindow | undefined
let quitting = false
let quitAllowed = false

/** Reject capabilities the Harness renderer does not use. */
function restrictSession(): void {
  session.defaultSession.setPermissionCheckHandler(() => false)
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false)
  })
}

/** Create the one application window and confine it to the backend origin. */
async function createWindow(url: URL): Promise<BrowserWindow> {
  const origin = url.origin
  const window = new BrowserWindow({
    width: 1440,
    height: 960,
    minWidth: 900,
    minHeight: 640,
    show: false,
    title: 'DeepSeek Harness',
    icon: ICON_PATH,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-attach-webview', (event) => { event.preventDefault() })
  window.webContents.on('will-navigate', (event, target) => {
    try {
      if (new URL(target).origin !== origin) event.preventDefault()
    } catch {
      event.preventDefault()
    }
  })
  window.once('ready-to-show', () => { window.show() })
  await window.loadURL(url.href)
  return window
}

/** Stop the backend exactly once before the final app quit. */
async function shutdown(): Promise<void> {
  if (quitting) return
  quitting = true
  const starting = backendStarting
  const controller = startupAbort
  controller?.abort()
  if (starting !== undefined) {
    await starting.then(
      () => undefined,
      (error: unknown) => {
        if (controller?.signal.aborted !== true) throw error
      },
    )
  }
  await backend?.stop()
  backend = undefined
}

/** Start the desktop application after Electron is ready. */
async function start(): Promise<void> {
  if (!existsSync(CLI_PATH)) {
    throw new Error(app.isPackaged
      ? `desktop: packaged dsh CLI is missing at ${CLI_PATH}`
      : 'desktop: dsh CLI is not built; run pnpm run build before pnpm run desktop:built')
  }
  restrictSession()
  const workspace = app.isPackaged ? app.getPath('home') : DEVELOPMENT_WORKSPACE
  console.log(`desktop: starting Harness backend in ${workspace}`)
  const controller = new AbortController()
  startupAbort = controller
  const starting = startHarnessBackend(
    spawn,
    'node',
    CLI_PATH,
    workspace,
    { ...process.env },
    controller.signal,
  )
  backendStarting = starting
  try {
    backend = await starting
  } finally {
    if (backendStarting === starting) backendStarting = undefined
    if (startupAbort === controller) startupAbort = undefined
  }
  void backend.exited.then((code) => {
    if (quitting) return
    console.error(`desktop: Harness backend exited unexpectedly with code ${String(code)}`)
    app.exit(code === 0 ? 1 : code)
  })
  mainWindow = await createWindow(backend.url)
  console.log(`desktop: ready at ${backend.url.href}`)
  mainWindow.on('closed', () => {
    mainWindow = undefined
    app.quit()
  })
  if (process.env.DSH_DESKTOP_SMOKE === '1') app.quit()
}

if (process.platform === 'linux' && process.env.XDG_SESSION_TYPE === 'wayland') {
  app.commandLine.appendSwitch('ozone-platform', 'wayland')
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow === undefined) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })
  app.on('before-quit', (event) => {
    if (quitAllowed) return
    event.preventDefault()
    void shutdown().then(() => {
      quitAllowed = true
      app.quit()
    }, (error: unknown) => {
      console.error(error)
      app.exit(1)
    })
  })
  console.log('desktop: waiting for Electron readiness')
  void app.whenReady().then(async () => {
    console.log('desktop: Electron ready')
    await start()
  }).catch(async (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    console.error(error)
    if (process.env.DSH_DESKTOP_SMOKE !== '1') {
      dialog.showErrorBox('DeepSeek Harness failed to start', message)
    }
    await shutdown()
    app.exit(1)
  })
}
