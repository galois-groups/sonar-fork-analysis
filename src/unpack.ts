import { isUtf8 } from 'node:buffer'
import {
  type Dirent,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  statSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { realPath } from './real-path.js'
import { isTypeInformation } from './settings.js'
import type { LeftOut } from './warnings.js'

// Everything here handles an artifact built by code from a pull request, possibly a fork's, in a job
// that holds the Sonar token. Nothing in it is trusted: no path may leave the workspace or the
// private home, nothing may be overwritten, and no source may be added: only reports and type
// information join the source directories.

export function isWithin(path: string, root: string): boolean {
  return path === root || path.startsWith(root + sep)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Every entry under a directory, links included but never followed: Node's recursive readdir follows
// links to directories, out of the directory or round in circles.
function entriesUnder(directory: string): Dirent[] {
  const entries: Dirent[] = []
  const pending = [directory]
  for (let current = pending.pop(); current; current = pending.pop()) {
    // Node reads a name that isn't valid UTF-8 with U+FFFD for the bad bytes, so a walk would visit a
    // decoy with those characters twice and never the entry itself, which Java opens.
    if (
      !readdirSync(current, { encoding: 'buffer' }).every((name) =>
        isUtf8(name)
      )
    )
      throw new Error(
        `A file name in ${relative(directory, current) || '.'} isn't valid UTF-8`
      )
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      entries.push(entry)
      if (entry.isDirectory()) pending.push(join(current, entry.name))
    }
  }
  return entries
}

// The files under a directory, as paths relative to it with forward slashes.
export function filesWithin(directory: string): string[] {
  return entriesUnder(directory)
    .filter((entry) => entry.isFile())
    .map((entry) =>
      relative(directory, join(entry.parentPath, entry.name))
        .split(sep)
        .join('/')
    )
}

function walk(directory: string): string[] {
  return entriesUnder(directory).map((entry) =>
    join(entry.parentPath, entry.name)
  )
}

// The artifact download should never produce links, but it is not ours to trust.
export function checkNoLinks(directory: string): void {
  for (const path of walk(directory)) {
    const stats = lstatSync(path)
    if (!stats.isFile() && !stats.isDirectory()) {
      throw new Error(
        `The artifact contains a link or special file: ${relative(directory, path)}`
      )
    }
  }
}

// Git would take a planted repository's config and history when Sonar runs it on the checkout.
// Case and Windows aliases (trailing dots, 8.3 short names) matter on some runners.
export function isGitDirectory(segment: string): boolean {
  // Trimmed by hand: a regular expression anchored at the end takes quadratic time on a long run of
  // dots and spaces, and the segments come from the artifact.
  let end = segment.length
  while (end > 0 && (segment[end - 1] === '.' || segment[end - 1] === ' '))
    end--
  return /^(?:\.git|git~\d+)$/i.test(segment.slice(0, end))
}

// Type information prepare ships from node_modules, which the analyzers read but by default don't
// report on.
function isPackageTypeFile(rel: string): boolean {
  return (
    rel.split(sep).includes('node_modules') && isTypeInformation(basename(rel))
  )
}

// What may land in the sources: the files the settings name as reports, which projects analysing
// their whole directory keep among their sources, and type information. Never a source file of
// the pull request.
function mayJoinSources(rel: string, real: string, reports: string[]): boolean {
  return reports.includes(real) || isPackageTypeFile(rel)
}

// A directory's identity rather than its path: on case-insensitive file systems (macOS, Windows) SRC
// and src are the same directory under different names.
function identity(path: string, followLinks = false): string | undefined {
  const stats = (followLinks ? statSync : lstatSync)(path, {
    bigint: true,
    throwIfNoEntry: false
  })
  return stats?.isDirectory() ? `${stats.dev}:${stats.ino}` : undefined
}

// Whether a file at rel would land in one of the given directories, by walking the directories on
// the way that already exist; links among them are refused later anyway.
function insideAny(
  workspace: string,
  rel: string,
  roots: Set<string>
): boolean {
  let directory = workspace
  const segments = dirname(rel)
    .split(sep)
    .filter((segment) => segment !== '.')
  for (let i = 0; ; i++) {
    // The checkout itself may be reached through a link; nothing below it may.
    const id = identity(directory, i === 0)
    if (id === undefined) return false
    if (roots.has(id)) return true
    const segment = segments[i]
    if (segment === undefined) return false
    directory = join(directory, segment)
  }
}

function unpackFile(
  source: string,
  rel: string,
  workspace: string,
  protectedRoots: Set<string>,
  reports: string[]
): string | undefined {
  const target = join(workspace, rel)
  if (rel.split(sep).some(isGitDirectory)) return 'inside .git'
  if (basename(rel).toLowerCase() === 'sonar-project.properties')
    return 'the scanner would read it as settings'
  // Directories on the way are never links (checked below), so this is where the file really lands.
  const real = join(realPath(workspace), rel)
  if (
    insideAny(workspace, rel, protectedRoots) &&
    !mayJoinSources(rel, real, reports)
  )
    return 'inside the sources'
  const refused = makeDirectories(
    workspace,
    dirname(rel)
      .split(sep)
      .filter((s) => s !== '.')
  )
  if (refused) return refused
  // Not left to the exclusive copy: on Windows it follows a dangling link and creates its target.
  if (lstatSync(target, { throwIfNoEntry: false }))
    // A repository committing node_modules fixtures would get a warning for each of them.
    return isPackageTypeFile(rel)
      ? undefined
      : 'it already exists in the checkout'
  copyFileSync(source, target, constants.COPYFILE_EXCL)
  return undefined
}

// A committed symlink (e.g. target -> /home/runner/.m2) must not redirect a write below it, so the
// directories on the way are made here and never followed.
function makeDirectories(
  workspace: string,
  segments: string[]
): string | undefined {
  let directory = workspace
  for (const segment of segments) {
    directory = join(directory, segment)
    const stats = lstatSync(directory, { throwIfNoEntry: false })
    if (!stats) mkdirSync(directory)
    else if (stats.isSymbolicLink() || !stats.isDirectory())
      return 'its directory is a link or a file in the checkout'
  }
  return undefined
}

// Unpacks the build output in place, next to the checkout, so default report locations keep working.
export function unpackWorkspace(
  from: string,
  workspace: string,
  protectedRoots: string[],
  reports: string[]
): LeftOut[] {
  const leftOut: LeftOut[] = []
  if (!existsSync(from)) return leftOut
  const roots = new Set(
    protectedRoots
      .map((root) => identity(root, true))
      .filter((id) => id !== undefined)
  )
  for (const source of walk(from)) {
    if (!lstatSync(source).isFile()) continue
    const rel = relative(from, source)
    const reason = unpackFile(source, rel, workspace, roots, reports)
    if (reason)
      leftOut.push({
        kind: 'file',
        names: [rel],
        text: `Skipped ${rel}: ${reason}`
      })
  }
  removeProjectSettings(workspace)
  return leftOut
}

// The engine follows links into directories and only checks the path it reached a file by, so a link
// in the checkout to anywhere else, /proc/self for one, would have Sonar index and upload what is
// there. Links staying in the checkout are left to the checks on settings and the scanner's own.
export function removeOutwardLinks(workspace: string): LeftOut[] {
  const realWorkspace = realPath(workspace)
  const leftOut: LeftOut[] = []
  const entries = entriesUnder(workspace)
  for (const entry of entries) {
    if (!entry.isSymbolicLink()) continue
    const path = join(entry.parentPath, entry.name)
    let target: string | undefined
    try {
      target = realPath(path)
    } catch {
      target = undefined
    }
    if (target === undefined || !isWithin(target, realWorkspace)) {
      unlinkSync(path)
      const name = relative(workspace, path)
      leftOut.push({
        kind: 'link',
        names: [name],
        text: `Removed ${name}: a link leading out of the checkout`
      })
    }
  }
  return leftOut
}

// Makes the links a Node project's node_modules had again, without which TypeScript finds no package
// a workspace or pnpm links. Each one stays in a node_modules directory, leads to a directory in the
// checkout and never into .git, which keeps them to what a fork could commit itself.
export function recreateLinks(workspace: string, links: unknown): LeftOut[] {
  if (!Array.isArray(links)) return []
  const leftOut: LeftOut[] = []
  const realWorkspace = realPath(workspace)
  for (const link of links) {
    const { path, target } = isRecord(link) ? link : {}
    if (typeof path !== 'string' || typeof target !== 'string') {
      const name = JSON.stringify(link)
      leftOut.push({
        kind: 'link',
        names: [name],
        text: `Skipped a link: ${name} names no path and target`
      })
      continue
    }
    let reason: string | undefined
    try {
      reason = recreateLink(workspace, realWorkspace, path, target)
    } catch (error) {
      // A name the file system refuses, e.g. one with a NUL byte or too long for Windows.
      reason = error instanceof Error ? error.message : String(error)
    }
    if (reason)
      leftOut.push({
        kind: 'link',
        names: [path],
        text: `Skipped link ${path}: ${reason}`
      })
  }
  return leftOut
}

// The segments of a relative path that stays below where it starts and out of .git.
export function plainSegments(path: string): string[] | undefined {
  if (isAbsolute(path)) return undefined
  const segments = path.split('/')
  const plain = segments.every(
    (segment) =>
      segment !== '' &&
      segment !== '.' &&
      segment !== '..' &&
      // A Windows path separator, or an NTFS stream: .git::$INDEX_ALLOCATION is .git.
      !/[\\:]/.test(segment) &&
      !isGitDirectory(segment)
  )
  return plain ? segments : undefined
}

function recreateLink(
  workspace: string,
  realWorkspace: string,
  path: string,
  target: string
): string | undefined {
  const at = plainSegments(path)
  const to = plainSegments(target)
  if (!at || !to) return 'it leaves the checkout or enters .git'
  if (!at.slice(0, -1).includes('node_modules'))
    return 'it is not in a node_modules directory'
  // The scanner would take a directory by that name for a module's settings.
  if (
    at.some((segment) => segment.toLowerCase() === 'sonar-project.properties')
  )
    return 'it makes a sonar-project.properties'
  const destination = join(workspace, ...to)
  const real = existsSync(destination) ? realPath(destination) : undefined
  const directory = real === undefined ? undefined : identity(real)
  if (
    real === undefined ||
    directory === undefined ||
    real === realWorkspace ||
    !isWithin(real, realWorkspace) ||
    relative(realWorkspace, real).split(sep).some(isGitDirectory) ||
    // Inside its own target, the link would lead back to itself.
    insideAny(workspace, join(...at), new Set([directory]))
  )
    return 'it does not lead to a directory in the checkout'
  const refused = makeDirectories(workspace, at.slice(0, -1))
  if (refused) return refused
  const location = join(workspace, ...at)
  // Committed, or made by an earlier entry: the checkout's own stays.
  if (lstatSync(location, { throwIfNoEntry: false })) return undefined
  // Windows makes directory links as junctions, which need no privilege but an absolute target.
  // Elsewhere the link is relative to where it really sits: the workspace's path may itself run
  // through a link, e.g. macOS's /tmp, while the directories made above never do.
  if (process.platform === 'win32') symlinkSync(real, location, 'junction')
  else
    symlinkSync(
      relative(join(realWorkspace, ...at.slice(0, -1)), real),
      location,
      'dir'
    )
  return undefined
}

// The scanner reads one from every module directory, unchecked, so none may come from the pull
// request or the artifact. Deleting by name lets the file system match it the way the scanner's
// lookup will, e.g. SONAR-PROJECT.PROPERTIES on the case-insensitive file systems of macOS and
// Windows, which a comparison of names would miss.
export function removeProjectSettings(workspace: string): void {
  const directories = entriesUnder(workspace)
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter(
      (directory) =>
        !relative(workspace, directory).split(sep).some(isGitDirectory)
    )
  for (const directory of [workspace, ...directories])
    rmSync(join(directory, 'sonar-project.properties'), {
      force: true,
      recursive: true
    })
}
