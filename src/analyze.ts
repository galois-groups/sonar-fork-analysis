import { existsSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { NO_FILE, untestedLanguages } from './languages.js'
import type { PullRequest } from './origin.js'
import { ARTIFACT_FORMAT } from './prepare.js'
import { realLocation, realPath } from './real-path.js'
import {
  isCheckoutPath,
  OUTPUT_PATH_KEYS,
  REREAD_PATH,
  WILDCARD,
  filterSettings,
  isPathList,
  isReport,
  isReportPattern,
  wildcardPattern,
  isShippedPath,
  moduleTree,
  type ModuleTree
} from './settings.js'
import { filesWithin, isGitDirectory, isRecord, isWithin } from './unpack.js'
import type { LeftOut } from './warnings.js'

// Everything here handles an artifact built by code from a pull request, possibly a fork's, in a job
// that holds the Sonar token. Nothing in it is trusted: no path may leave the workspace or the
// private home, nothing may be overwritten, and no source may be added: only reports and type
// information join the source directories.

function inside(root: string, path: string): string | undefined {
  const resolved = resolve(root, path)
  const rel = relative(root, resolved)
  return rel.startsWith('..') || isAbsolute(rel) ? undefined : resolved
}

function mapPlaceholder(
  entry: string,
  workspace: string,
  home: string
): string | undefined {
  if (entry === '{workspace}') return workspace
  if (entry.startsWith('{workspace}/'))
    return inside(workspace, `.${entry.slice('{workspace}'.length)}`)
  if (entry.startsWith('{home}/'))
    return inside(home, `.${entry.slice('{home}'.length)}`)
  return undefined
}

// Relative paths resolve against the module's base; an absolute one could point anywhere.
function mapEntry(
  entry: string,
  base: string,
  workspace: string,
  home: string
): string | undefined {
  if (entry.startsWith('{')) return mapPlaceholder(entry, workspace, home)
  if (isAbsolute(entry)) return undefined
  return inside(workspace, resolve(base, entry))
}

// The scanner replaces ${env.NAME} in a setting with that environment variable, where the Sonar token
// is, and ${name} with another setting, before using it; there is no way to escape either.
const PLACEHOLDER = /\$\{[\w.]+\}/

const LONE_SURROGATE = /\p{Cs}/u

export type Resolved = {
  properties: Map<string, string>
  sourceRoots: string[]
  // The report files the settings name, where they land in the checkout.
  reports: string[]
  leftOut: LeftOut[]
}

export type Manifest = {
  settings: Record<string, string>
  // Checked entry by entry where they are used.
  links: unknown
  pullRequest: unknown
}

// The artifact's settings.json comes from the fork's build, so its shape is checked before anything
// reads it.
export function readManifest(text: string, name: string): Manifest {
  const manifest: unknown = JSON.parse(text)
  if (!isRecord(manifest) || manifest.format !== ARTIFACT_FORMAT)
    throw new Error(
      `${name} was prepared by an incompatible version of this action`
    )
  const { settings, links, pullRequest } = manifest
  if (
    !isRecord(settings) ||
    !Object.values(settings).every((value) => typeof value === 'string')
  )
    throw new Error(`${name} holds settings that are not all text`)
  return { settings: settings as Record<string, string>, links, pullRequest }
}

// Where the analysis may find the files the settings name, as given and as really located.
type Places = {
  workspace: string
  home: string
  realWorkspace: string
  realHome: string
}

// Must run on the pristine checkout: sources and tests are only accepted if the checkout has them.
// Paths are compared by their real location, since the checkout may contain links. The files in the
// artifact's workspace directory show which reports a pattern names.
export function resolveSettings(
  settings: Record<string, string>,
  workspace: string,
  home: string,
  shipped: string
): Resolved {
  const leftOut: LeftOut[] = []
  const kept = allowedSettings(settings, leftOut)
  const tree = moduleTree(kept)
  const places: Places = {
    workspace,
    home,
    realWorkspace: realPath(workspace),
    // The analysis makes it after resolving, so it doesn't exist yet.
    realHome: realLocation(home) ?? home
  }
  const bases = moduleBases(kept, tree, places)
  let sourceRoots: string[] = []
  let reports: string[] = []
  const properties = new Map<string, string>()
  const withSources = new Set<string>()
  for (const [key, value] of kept) {
    const { prefix, bareKey } = tree.split(key)
    if (
      !isShippedPath(bareKey) &&
      !OUTPUT_PATH_KEYS.has(bareKey) &&
      !isCheckoutPath(bareKey)
    ) {
      properties.set(key, value)
      continue
    }
    const base = bases.get(prefix) as string
    if (isPassedPattern(bareKey, value)) {
      properties.set(key, value)
      reports = reports.concat(shippedMatches(value, base, places, shipped))
      continue
    }
    const paths = resolvePaths(key, bareKey, value, base, places, leftOut)
    if (!paths) continue
    properties.set(key, paths.join(','))
    if (isSourceList(bareKey)) {
      withSources.add(prefix)
      // concat, as a spread would put every entry on the stack, which a long list overflows.
      sourceRoots = sourceRoots.concat(paths.map((path) => realPath(path)))
    }
    if (isReport(bareKey))
      reports = reports.concat(
        paths
          .filter((path) => isWithin(path, workspace))
          .map((path) => join(places.realWorkspace, relative(workspace, path)))
      )
  }
  // Without either setting the scanner analyses the whole base directory.
  for (const [prefix, base] of bases) {
    if (!withSources.has(prefix)) sourceRoots.push(realPath(base))
  }
  return { properties, sourceRoots, reports, leftOut }
}

function isPassedPattern(bareKey: string, value: string): boolean {
  return isReportPattern(bareKey, value) && !REREAD_PATH.test(value)
}

function isSourceList(bareKey: string): boolean {
  return bareKey === 'sonar.sources' || bareKey === 'sonar.tests'
}

// Where the shipped files a module's pattern matches land in the checkout. Matched the way Sonar will
// match them: Node's glob would read a pattern from the artifact differently, e.g. \etc\* as /etc/*.
function shippedMatches(
  pattern: string,
  base: string,
  places: Places,
  shipped: string
): string[] {
  const module = relative(places.workspace, base)
  const directory = join(shipped, module)
  if (!isWithin(directory, shipped) || !existsSync(directory)) return []
  const matcher = wildcardPattern(pattern)
  return filesWithin(directory)
    .filter((path) => matcher.test(path))
    .map((path) => join(places.realWorkspace, module, path))
}

// First of all, so the allowlist and everything after it read the same module tree: a value
// could quote the token, and sonar.modules decides how every other key is read.
function allowedSettings(
  settings: Record<string, string>,
  leftOut: LeftOut[]
): Map<string, string> {
  const expandable = new Map<string, string>()
  for (const [key, value] of Object.entries(settings)) {
    if (PLACEHOLDER.test(value))
      leftOut.push({
        kind: 'setting',
        names: [key],
        text: `Dropped ${key}: it holds a placeholder the scanner would expand`
      })
    // Half of a surrogate pair: Node's file system reads it as U+FFFD, the scanner's Java as '?', so
    // a path checked here would not be the one used.
    else if (LONE_SURROGATE.test(key) || LONE_SURROGATE.test(value))
      leftOut.push({
        kind: 'setting',
        names: [key],
        text: `Dropped ${JSON.stringify(key)}: it holds half of a character`
      })
    else expandable.set(key, value)
  }
  const { kept, dropped, replaced, ignored } = filterSettings(expandable)
  // The build only ships what the allowlist keeps, so anything else was added to the artifact.
  const unexpected = [...dropped, ...replaced, ...ignored]
  if (unexpected.length > 0)
    leftOut.push({
      kind: 'setting',
      names: unexpected,
      text: `Dropped settings a build never ships: ${unexpected.join(', ')}`
    })
  return kept
}

// The scanner resolves a module's relative paths against its base directory, and derives a missing
// one from the module id, so every module must come with a base checked here.
function moduleBases(
  kept: Map<string, string>,
  tree: ModuleTree,
  places: Places
): Map<string, string> {
  const bases = new Map<string, string>()
  for (const prefix of tree.prefixes) {
    const base = kept.get(tree.keyOf(prefix, 'sonar.projectBaseDir') ?? '')
    const mapped =
      base === undefined && prefix === ''
        ? places.workspace
        : base && mapPlaceholder(base, places.workspace, places.home)
    // The scanner reads patterns in report paths, and a checkout may hold a directory named **.
    // Inside .git, reached through a link, the sweep of settings files wouldn't look.
    if (
      !mapped ||
      mapped.includes(',') ||
      WILDCARD.test(mapped) ||
      REREAD_PATH.test(mapped) ||
      !existsSync(mapped) ||
      !isWithin(realPath(mapped), places.realWorkspace) ||
      relative(places.realWorkspace, realPath(mapped))
        .split(sep)
        .some(isGitDirectory)
    ) {
      const subject = prefix ? `module ${prefix.slice(0, -1)}` : 'the project'
      throw new Error(
        `The artifact gives ${subject} no base directory in the checkout`
      )
    }
    bases.set(prefix, mapped)
  }
  return bases
}

// The entries of a path setting that pass the checks, or nothing when the setting itself fails.
function resolvePaths(
  key: string,
  bareKey: string,
  value: string,
  base: string,
  places: Places,
  leftOut: LeftOut[]
): string[] | undefined {
  // Read as one path, the value would be none of the entries checked below.
  if (!isPathList(bareKey) && value.includes(',')) {
    leftOut.push({
      kind: 'setting',
      names: [key],
      text: `Dropped ${key}: the scanner reads it as one path`
    })
    return undefined
  }
  const paths: string[] = []
  for (const entry of value.split(',').filter((path) => path !== '')) {
    const path = acceptedPath(entry, bareKey, base, places)
    if (path === undefined)
      leftOut.push({
        kind: 'entry',
        key,
        entry,
        text: `Dropped ${key} entry: ${entry}`
      })
    else paths.push(path)
  }
  return paths
}

function acceptedPath(
  entry: string,
  bareKey: string,
  base: string,
  places: Places
): string | undefined {
  const path = mapEntry(entry, base, places.workspace, places.home)
  // The build expands patterns into the files it ships; the scanner would expand what is left
  // over files no check here has seen. Nor may the scanner read the path differently.
  if (!path || WILDCARD.test(path) || REREAD_PATH.test(path)) return undefined
  // Shipped paths may live in the private home; output directories appear when unpacking;
  // checkout paths must already be in the checkout.
  const shipped = isShippedPath(bareKey)
  if (!existsSync(path) && !shipped && !OUTPUT_PATH_KEYS.has(bareKey))
    return undefined
  // A path that appears later lands under its deepest existing directory, which may be a link.
  const real = realLocation(path)
  const accepted =
    real !== undefined &&
    (isWithin(real, places.realWorkspace) ||
      (shipped && isWithin(real, places.realHome)))
  return accepted ? path : undefined
}

function escape(text: string, isKey: boolean): string {
  let escaped = text
    .replaceAll('\\', String.raw`\\`)
    .replaceAll('\n', String.raw`\n`)
    .replaceAll('\r', String.raw`\r`)
    .replaceAll('\t', String.raw`\t`)
    .replaceAll('\f', String.raw`\f`)
    // Correct whichever encoding the scanner reads the file with.
    .replaceAll(
      /[^\x20-\x7e]/g,
      (char) =>
        String.raw`\u${(char.codePointAt(0) as number).toString(16).padStart(4, '0')}`
    )
  if (isKey) escaped = escaped.replaceAll(/[:= #!]/g, String.raw`\$&`)
  else escaped = escaped.replace(/^ /, String.raw`\ `)
  return escaped
}

// Refuses a placeholder from any source, e.g. a pull request's branch name, which its author chooses.
export function formatProperties(properties: Map<string, string>): string {
  for (const [key, value] of properties) {
    if (PLACEHOLDER.test(value)) {
      throw new Error(
        `${key} holds a placeholder the Sonar scanner would expand: ${value}`
      )
    }
  }
  return [...properties]
    .map(([key, value]) => `${escape(key, true)}=${escape(value, false)}`)
    .join('\n')
    .concat('\n')
}

export type Target = {
  projectKey: string
  organization: string
  hostUrl: string
}

export type Analysed = {
  headSha: string
  pullRequest?: PullRequest | undefined
  branch?: string | undefined
}

// Set by the trusted side only; they override anything that came with the artifact.
export function trustedProperties(
  target: Target,
  analysed: Analysed,
  workingDirectory: string,
  languages: string[]
): Map<string, string> {
  const properties = new Map([
    ['sonar.projectKey', target.projectKey],
    ['sonar.scm.revision', analysed.headSha],
    // The scanner empties its working directory, which by default is a name the checkout could link.
    ['sonar.working.directory', workingDirectory],
    // Sonar's dependency analysis lists dependencies by running the project's own build tools
    // (mvnw, gradlew, npm), i.e. the pull request's code, with the token in the environment.
    ['sonar.sca.enabled', 'false'],
    // So does the engine's build system autoconfiguration, which runs the checkout's mvnw, Gradle or
    // .NET build; this turns off all of it, including the readers deriving the project's layout from
    // its build files (SonarCloud engine 13.14, Gradle from 13.16, .NET from 13.27; SonarQube's from
    // 13.15, Gradle from 13.16).
    ['sonar.scanner.autoconfig.enabled', 'false'],
    // Turning languages off below works only while the engine loads just the analyzers of the
    // languages it finds. These are the engine's defaults, but a server's settings could change them.
    ['sonar.plugins.loadAll', 'false'],
    ['sonar.plugins.downloadOnlyRequired', 'true']
  ])
  // Files of untested languages get no language, so the engine never loads those analyzers.
  for (const language of untestedLanguages(languages))
    properties.set(`sonar.lang.patterns.${language}`, NO_FILE)
  if (target.organization)
    properties.set('sonar.organization', target.organization)
  if (target.hostUrl) properties.set('sonar.host.url', target.hostUrl)
  if (analysed.pullRequest) {
    properties.set('sonar.pullrequest.key', analysed.pullRequest.key)
    properties.set('sonar.pullrequest.branch', analysed.pullRequest.branch)
    properties.set('sonar.pullrequest.base', analysed.pullRequest.base)
  } else if (analysed.branch) {
    properties.set('sonar.branch.name', analysed.branch)
  }
  return properties
}
