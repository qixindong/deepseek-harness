# Agent Note: Electron desktop application over the loopback Web profile

Status: implemented

English | [中文](2026-08-18-electron-loopback-desktop-app.zh.md)

## Problem

The repository shipped a browser application and a complete `dsh web` profile but no desktop entry point. The renderer cannot load `dist/index.html` as an isolated `file://` page: the assembled application injects `window.__DSH_BOOT__`, serves client-plugin bundles, exposes typed API routes, and carries streaming connections through routes owned by the Web plugin tree. The earlier GUI-layering decision reserved an Electron IPC carrier, but no IPC carrier or Electron-specific module delivery existed.

## Decision

`apps/web` owns the Vite renderer, while `apps/desktop` owns the Electron main process, its backend lifecycle tests, and the distribution builder. The desktop build bundles the main process as `apps/desktop/lib/main.js`; the repository commands `pnpm desktop` and `pnpm desktop:built` launch that entry point. The root `pnpm build:desktop` command builds the whole workspace and delegates packaging to the desktop workspace, which writes the current platform's versioned Electron distribution under the root `build/` directory.

`apps/desktop/assets/app-icon.png` is the desktop application's icon source. The main process assigns it to the application window, and the distribution builder includes the same asset in platform packages. Linux packages use the stable `deepseek-harness-desktop` desktop name so Wayland and X11 desktops associate the running window with the installed launcher and icon.

The main process starts the built `apps/cli` entry with the repository's required system `node` and arguments `web --port 0`. Development runs use the checkout's CLI and repository root; packaged runs use the embedded backend closure and the user's home directory. It waits for the CLI's canonical readiness line, then loads the reported `127.0.0.1` URL in one `BrowserWindow`. A missing Node executable, missing CLI, plugin-load failure, malformed readiness output, or premature backend exit is reported as a startup failure without another transport or runtime fallback.

The desktop builder under `apps/desktop/scripts/` stages `@deepseek-ai/dsh` with its production dependencies, discovers declared workspace packages from `pnpm-workspace.yaml`, restores required `workspace:` dependencies and native payloads omitted from the legacy deploy target, and replaces package links with their target files. For Linux artifacts it prefers a workflow-built `node-pty/build/Release/pty.node` and otherwise uses the installed target prebuild under `node-pty/prebuilds/linux-<arch>/pty.node`. It recursively verifies required production dependencies after closure materialization and Electron resource copying. Legacy deploy rewrites pnpm's root workspace-state cache with filtered production settings, so staging restores the exact prior cache contents after either success or failure. `pnpm` subprocesses run its JavaScript entrypoint through the current Node executable, which keeps Windows staging independent of command-shim shell behavior. The staged Electron shell has no package dependencies, so Electron Builder dependency rebuilding is disabled; it cannot run a production install against the enclosing workspace. The packaged main process reads only `resources/backend/lib/bin.js`; it never resolves a CLI from the source checkout or a global installation.

The desktop process owns the child for its full lifecycle. Quitting during startup cancels the launch and waits for the child to exit; quitting after readiness sends termination and waits for exit before Electron completes shutdown. An unexpected backend exit terminates the desktop application. This keeps the browser and desktop assemblies identical below their outer shell and gives every plugin route, boot-manifest transform, and WebSocket the same owner in both applications.

The renderer runs with context isolation and sandboxing enabled and Node integration disabled. The main process denies permission requests, new windows, webviews, and navigation outside the selected loopback origin. Linux sessions declaring `XDG_SESSION_TYPE=wayland` select Electron's Wayland Ozone backend explicitly.

## Alternatives considered

**Load `dist/` over `file://` and add IPC.** This requires a new fetch/stream carrier plus Electron-owned equivalents for the boot-manifest transform and runtime plugin-bundle routes. Implementing only fetch would produce a desktop shell that cannot assemble the shipped client plugin tree, while implementing every route would duplicate the existing carrier before IPC has a product requirement.

**Run the CLI through Electron's utility process or embedded Node mode.** Those runtimes do not preserve this pnpm checkout's plugin resolution from the vendored Loader. The declared system Node runtime is already a source-development prerequisite and executes the same built CLI as `dsh web`, so the desktop entry uses it directly and reports its absence.

**Mount the backend in the Electron main process.** This mixes Electron window lifecycle with the Cordis application lifecycle and turns backend failure into main-process failure. The child-process boundary retains the CLI's existing composition and gives shutdown one explicit process owner.

**Open the Web URL in the system browser.** That remains the `dsh web` experience and does not provide a desktop application lifecycle or renderer isolation.

## Testing

- Backend unit coverage pins the Node invocation, exact readiness parsing, pre-readiness failure, startup cancellation, missing pipes, and spawn failure.
- The client TypeScript project and both renderer and Electron bundles build from the declared source faces.
- `.github/workflows/desktop.yml` performs immutable installs and runs the root packaging command on Linux x64, macOS arm64, and Windows x64 for pull requests, `master` pushes, and manual dispatches. It retains the AppImage, deb, DMG, and NSIS installers as separate seven-day Actions artifacts; any missing installer fails its upload step.
- The Linux smoke launches the built Electron entry in the active Wayland session, observes Electron readiness, waits for the real Web profile's loopback URL, loads the renderer, and exits only after the backend child is reaped.

## Consequences

- Browser and desktop clients exercise one assembled Web profile, including the same runtime plugin graph and protocol paths.
- The root packaging command produces AppImage and deb packages on Linux, a DMG on macOS, or an NSIS installer on Windows, with version, platform, and architecture in the filename. The package includes the dsh dependency closure but deliberately retains the supported system Node requirement; missing Node is a visible startup failure.
- The runtime client-plugin loader injects an inline boot script and evaluates fetched closure bundles. A strict `script-src` policy blocks the shipped UI, so the desktop application retains Electron's missing-CSP warning. A release-ready distribution must replace those execution paths or provide a reviewed policy; this implementation does not suppress the warning with `unsafe-eval`.
- The application opens an ephemeral loopback listener for each desktop launch. It does not bind a LAN address, and its port is never fixed.
- IPC remains available as a future carrier only if a concrete requirement justifies implementing all client delivery and streaming responsibilities, not only unary fetch.
