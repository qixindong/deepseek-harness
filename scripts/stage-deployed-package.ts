/**
 * Shared post-processing for pnpm deploy closures embedded in relocatable
 * artifacts. Callers own the deploy command; this module clears the target,
 * restores legacy-hoisted direct dependencies, and removes every symlink.
 */

import { existsSync, globSync } from 'node:fs'
import { cp, lstat, mkdir, readFile, readdir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import * as yaml from 'js-yaml'

/** Inputs for staging one production dependency closure. */
export interface StageDeployedPackageOptions {
  /** Repository root that must contain the staging directory. */
  repositoryRoot: string
  /** Directory replaced with the deployed closure. */
  staging: string
  /** Installed dependencies beside the deploy source manifest. */
  sourceNodeModules: string
  /** Prefix for diagnostics and dry-run output. */
  logPrefix: string
  /** Files removed from the deployed package root after staging. */
  omittedFiles?: readonly string[]
  /** Report filesystem work without performing it. */
  dryRun?: boolean
  /** Run pnpm deploy after the staging directory has been cleared. */
  deploy(): Promise<void>
}

interface DependencyManifest {
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
}

interface RuntimeDependency {
  name: string
  spec: string
}

/** Copy one package without its source install tree. */
async function copyPackage(source: string, destination: string): Promise<void> {
  await mkdir(dirname(destination), { recursive: true })
  const nestedNodeModules = join(source, 'node_modules')
  await cp(source, destination, {
    recursive: true,
    dereference: true,
    filter: path => path !== nestedNodeModules && !path.startsWith(nestedNodeModules + sep),
  })
}

/** Read an optional pnpm workspace-state cache without swallowing other errors. */
async function readOptionalFile(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path)
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** Restore pnpm state that legacy deploy rewrites with its filtered settings. */
async function restoreWorkspaceState(path: string, snapshot: Buffer | undefined): Promise<void> {
  if (snapshot === undefined) {
    await rm(path, { force: true })
    return
  }
  const temporary = `${path}.desktop-build-${String(process.pid)}.tmp`
  await writeFile(temporary, snapshot)
  await rename(temporary, path)
}

/** Run legacy deploy while preserving the enclosing workspace install state. */
async function deployWithoutWorkspaceMutation(options: StageDeployedPackageOptions): Promise<void> {
  const statePath = join(resolve(options.repositoryRoot), 'node_modules', '.pnpm-workspace-state-v1.json')
  const snapshot = await readOptionalFile(statePath)
  let deployError: unknown
  try {
    await options.deploy()
  } catch (error: unknown) {
    deployError = error
  }
  try {
    await restoreWorkspaceState(statePath, snapshot)
  } catch (restoreError: unknown) {
    if (deployError !== undefined) {
      throw new AggregateError(
        [deployError, restoreError],
        `${options.logPrefix}: deploy failed and pnpm workspace state could not be restored.`,
      )
    }
    throw restoreError
  }
  if (deployError !== undefined) {
    if (deployError instanceof Error) throw deployError
    throw new Error(`${options.logPrefix}: deploy failed with a non-Error value.`, { cause: deployError })
  }
}

/** Return the first symbolic link below a directory, if one exists. */
async function findSymlink(directory: string): Promise<string | undefined> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    const metadata = await lstat(path)
    if (metadata.isSymbolicLink()) return path
    if (metadata.isDirectory()) {
      const nested = await findSymlink(path)
      if (nested !== undefined) return nested
    }
  }
  return undefined
}

/** Restore dependencies that legacy deploy hoisted beside its source manifest. */
async function restoreLegacyHoists(options: StageDeployedPackageOptions): Promise<void> {
  const { staging, sourceNodeModules, logPrefix, dryRun = false } = options
  if (dryRun) {
    console.log(`${logPrefix}: [dry-run] restore direct dependencies omitted by legacy deploy`)
    return
  }
  const manifestPath = join(staging, 'package.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
    dependencies?: Record<string, string>
  }
  const restored: string[] = []
  for (const dependency of Object.keys(manifest.dependencies ?? {}).sort()) {
    const destination = join(staging, 'node_modules', dependency)
    if (existsSync(destination)) continue
    const source = join(sourceNodeModules, dependency)
    if (!existsSync(source)) {
      throw new Error(`${logPrefix}: deployed dependency ${dependency} is absent from both ${destination} and ${source}.`)
    }
    await copyPackage(source, destination)
    restored.push(dependency)
  }
  const stillMissing = Object.keys(manifest.dependencies ?? {})
    .filter(dependency => !existsSync(join(staging, 'node_modules', dependency)))
  if (stillMissing.length > 0) {
    throw new Error(`${logPrefix}: staged dependencies remain missing: ${stillMissing.join(', ')}.`)
  }
  if (restored.length > 0) console.log(`${logPrefix}: restored legacy deploy hoists: ${restored.join(', ')}`)
}

/** Resolve one dependency manifest without leaving the staged closure. */
function resolveDependencyManifest(staging: string, importer: string, dependency: string): string | undefined {
  let directory = importer
  while (directory === staging || directory.startsWith(staging + sep)) {
    const candidate = join(directory, 'node_modules', dependency, 'package.json')
    if (existsSync(candidate)) return candidate
    if (directory === staging) break
    directory = dirname(directory)
  }
  return undefined
}

/** Return required and optional runtime dependencies from one manifest. */
function runtimeDependencies(manifest: DependencyManifest): {
  required: RuntimeDependency[]
  optional: RuntimeDependency[]
} {
  const required = new Map(Object.entries(manifest.dependencies ?? {}))
  for (const [dependency, spec] of Object.entries(manifest.peerDependencies ?? {})) {
    if (manifest.peerDependenciesMeta?.[dependency]?.optional !== true && !required.has(dependency)) {
      required.set(dependency, spec)
    }
  }
  return {
    required: [...required].map(([name, spec]) => ({ name, spec })),
    optional: Object.entries(manifest.optionalDependencies ?? {})
      .filter(([dependency]) => !required.has(dependency))
      .map(([name, spec]) => ({ name, spec })),
  }
}

/** Discover every declared workspace package by its package name. */
async function workspacePackageSources(repositoryRoot: string, logPrefix: string): Promise<ReadonlyMap<string, string>> {
  const workspacePath = join(repositoryRoot, 'pnpm-workspace.yaml')
  const workspace = yaml.load(await readFile(workspacePath, 'utf8')) as { packages?: unknown }
  if (!Array.isArray(workspace.packages) || workspace.packages.length === 0) {
    throw new Error(`${logPrefix}: ${workspacePath} declares no workspace packages.`)
  }
  const patterns = workspace.packages.map(member => `${String(member)}/package.json`)
  const sources = new Map<string, string>()
  for (const relativeManifest of globSync(patterns, { cwd: repositoryRoot }).sort()) {
    const manifestPath = join(repositoryRoot, relativeManifest)
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { name?: unknown }
    if (typeof manifest.name !== 'string') continue
    const previous = sources.get(manifest.name)
    if (previous !== undefined) {
      throw new Error(`${logPrefix}: workspace package ${manifest.name} is declared by both ${previous} and ${dirname(manifestPath)}.`)
    }
    sources.set(manifest.name, dirname(manifestPath))
  }
  return sources
}

/** Traverse the production graph, restoring workspace packages omitted by legacy deploy. */
async function completeDependencyClosure(
  staging: string,
  logPrefix: string,
  workspacePackages: ReadonlyMap<string, string> = new Map(),
): Promise<void> {
  const queue = [join(staging, 'package.json')]
  const visited = new Set<string>()
  while (queue.length > 0) {
    const manifestPath = queue.shift()
    if (manifestPath === undefined || visited.has(manifestPath)) continue
    visited.add(manifestPath)
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as DependencyManifest
    const importer = dirname(manifestPath)
    const dependencies = runtimeDependencies(manifest)
    for (const dependency of dependencies.required) {
      let dependencyManifest = resolveDependencyManifest(staging, importer, dependency.name)
      if (dependencyManifest === undefined) {
        const source = dependency.spec.startsWith('workspace:') ? workspacePackages.get(dependency.name) : undefined
        if (source === undefined || !existsSync(join(source, 'package.json'))) {
          throw new Error(`${logPrefix}: runtime dependency ${dependency.name} required by ${manifestPath} is absent from the staged closure.`)
        }
        const destination = join(staging, 'node_modules', dependency.name)
        await copyPackage(source, destination)
        console.log(`${logPrefix}: restored legacy deploy workspace dependency ${dependency.name}`)
        dependencyManifest = join(destination, 'package.json')
      }
      queue.push(dependencyManifest)
    }
    for (const dependency of dependencies.optional) {
      const dependencyManifest = resolveDependencyManifest(staging, importer, dependency.name)
      if (dependencyManifest !== undefined) queue.push(dependencyManifest)
    }
  }
}

/** Replace package links with their target bytes and delete package-manager bins. */
async function materializeStagedLinks(options: StageDeployedPackageOptions): Promise<void> {
  const { staging, logPrefix, dryRun = false } = options
  if (dryRun) {
    console.log(`${logPrefix}: [dry-run] materialize staged package links`)
    return
  }
  const nodeModules = join(staging, 'node_modules')
  let remaining = await findSymlink(nodeModules)
  while (remaining !== undefined) {
    const segments = remaining.slice(nodeModules.length + 1).split(sep)
    const binIndex = segments.lastIndexOf('.bin')
    if (binIndex >= 0) {
      await rm(join(nodeModules, ...segments.slice(0, binIndex + 1)), { recursive: true, force: true })
      remaining = await findSymlink(nodeModules)
      continue
    }
    const source = await realpath(remaining)
    const nestedNodeModules = join(source, 'node_modules')
    await unlink(remaining)
    await cp(source, remaining, {
      recursive: true,
      dereference: true,
      filter: path => path !== nestedNodeModules && !path.startsWith(nestedNodeModules + sep),
    })
    remaining = await findSymlink(nodeModules)
  }
}

/**
 * Clear, deploy, and materialize a production package closure.
 * @param options - Paths, logging, and the caller-owned deploy operation.
 * @returns when the staged closure contains no dependency symlinks.
 */
export async function stageDeployedPackage(options: StageDeployedPackageOptions): Promise<void> {
  const root = resolve(options.repositoryRoot)
  const staging = resolve(options.staging)
  const dryRun = options.dryRun ?? false
  if (!staging.startsWith(root + sep)) {
    throw new Error(`${options.logPrefix}: staging directory must be inside ${root}, got ${staging}.`)
  }
  if (dryRun) console.log(`${options.logPrefix}: [dry-run] rm -rf ${staging}`)
  else await rm(staging, { recursive: true, force: true })
  if (dryRun) await options.deploy()
  else await deployWithoutWorkspaceMutation(options)
  await restoreLegacyHoists(options)
  if (!dryRun) {
    const workspacePackages = await workspacePackageSources(root, options.logPrefix)
    await completeDependencyClosure(staging, options.logPrefix, workspacePackages)
  }
  await materializeStagedLinks(options)
  if (!dryRun) await completeDependencyClosure(staging, options.logPrefix)
  for (const name of options.omittedFiles ?? []) {
    const path = join(staging, name)
    if (dryRun) console.log(`${options.logPrefix}: [dry-run] rm -f ${path}`)
    else await rm(path, { force: true })
  }
}

/**
 * Verify that every required production dependency resolves inside a closure.
 * @param staging - Deployed package root to inspect.
 * @param logPrefix - Prefix for a missing-dependency diagnostic.
 * @returns when the complete required dependency graph resolves internally.
 */
export async function verifyDeployedPackage(staging: string, logPrefix: string): Promise<void> {
  await completeDependencyClosure(staging, logPrefix)
}
