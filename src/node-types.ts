import { lstatSync, readdirSync, statSync, type Dirent } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { locate, posix, type PackageLink } from './prepare.js'
import { realPath } from './real-path.js'
import { isTypeInformation } from './settings.js'

export type TypeInformation = {
  files: string[]
  links: PackageLink[]
  // Links to directories outside the workspace, e.g. npm link or pnpm's global store, left out.
  outside: number
}

// The analysis has no node_modules, as nothing may install the pull request's dependencies there, so
// TypeScript would resolve fewer types and type-aware rules report less. This is what it reads there,
// from the project's node_modules and those of the directories above it up to the workspace, where
// npm and Yarn workspaces install. Links are not followed but recorded, when they lead to a directory
// in the workspace, so the analysis can make them again: workspaces link their own packages, pnpm
// every package. A workspace package a link leads to keeps its own dependencies in its node_modules,
// unhoisted with pnpm, so that is read too. A directory the build can't read is skipped.
export function typeInformation(
  directory: string,
  workspace: string
): TypeInformation {
  const walk: Walk = {
    workspace,
    realWorkspace: realPath(workspace),
    seen: new Set(),
    packages: [],
    found: { files: [], links: [], outside: 0 }
  }
  visitDirectory(walk, directory, false)
  for (
    let above = dirname(directory);
    locate(above, { workspace, home: workspace });
    above = dirname(above)
  ) {
    visitPackages(walk, join(above, 'node_modules'))
    if (above === dirname(above)) break
  }
  for (let next = walk.packages.shift(); next; next = walk.packages.shift())
    visitPackages(walk, join(workspace, relative(walk.realWorkspace, next)))
  return walk.found
}

type Walk = {
  workspace: string
  realWorkspace: string
  // The node_modules directories visited, by real path, so links to one don't visit it again.
  seen: Set<string>
  // Workspace packages' own node_modules, by real path, still to visit.
  packages: string[]
  found: TypeInformation
}

function visitDirectory(walk: Walk, path: string, inPackages: boolean): void {
  for (const entry of readableEntries(path)) {
    const child = join(path, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === '.git') continue
      const isPackages = entry.name === 'node_modules'
      if (isPackages && !inPackages && !firstVisit(walk, child)) continue
      visitDirectory(walk, child, inPackages || isPackages)
    } else if (!inPackages) continue
    else if (entry.isSymbolicLink()) recordLink(walk, child)
    else if (entry.isFile() && isTypeInformation(entry.name))
      walk.found.files.push(child)
  }
}

function visitPackages(walk: Walk, path: string): void {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return
  if (firstVisit(walk, path)) visitDirectory(walk, path, true)
}

function firstVisit(walk: Walk, path: string): boolean {
  const real = realPath(path)
  if (walk.seen.has(real)) return false
  walk.seen.add(real)
  return true
}

function readableEntries(path: string): Dirent[] {
  try {
    return readdirSync(path, { withFileTypes: true })
  } catch {
    return []
  }
}

function recordLink(walk: Walk, link: string): void {
  const target = linkTarget(link, walk.realWorkspace)
  if (target === 'outside') walk.found.outside++
  else if (target) {
    walk.found.links.push({
      path: posix(relative(walk.workspace, link)),
      target: posix(target)
    })
    if (!target.split(sep).includes('node_modules'))
      walk.packages.push(join(walk.realWorkspace, target, 'node_modules'))
  }
}

// Where a link leads, relative to the workspace, if that is a directory inside it; 'outside' for a
// directory elsewhere. Links to files, such as node_modules/.bin, and broken ones don't count. A
// link to the workspace itself gives '', which recordLink skips.
function linkTarget(link: string, realWorkspace: string): string | undefined {
  try {
    const target = realPath(link)
    if (!statSync(target).isDirectory()) return undefined
    const rel = relative(realWorkspace, target)
    return rel.startsWith('..') || isAbsolute(rel) ? 'outside' : rel
  } catch {
    return undefined
  }
}
