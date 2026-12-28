import {
  cpSync,
  existsSync,
  globSync,
  mkdirSync,
  readdirSync,
  statSync,
  writeFileSync,
  type Dirent
} from 'node:fs'
import { isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import type { BuildTool } from './build-tool.js'
import { OFFLINE_PROXY } from './languages.js'
import {
  isCheckoutPath,
  isReportPattern,
  OUTPUT_PATH_KEYS,
  WILDCARD,
  byCodeUnit,
  isPathList,
  isReport,
  isShippedPath,
  moduleTree,
  wildcardPattern,
  type ModuleTree
} from './settings.js'
import { isGitDirectory } from './unpack.js'
import type { LeftOut } from './warnings.js'

export const ARTIFACT_FORMAT = 1

// Reports sensors look for on their own when no path is configured, relative to each module.
const IMPLICIT_REPORTS = [
  'target/site/jacoco/jacoco.xml',
  'target/site/jacoco-it/jacoco.xml',
  'build/reports/jacoco/test/jacocoTestReport.xml'
]

// The analyzers' own defaults, which the dump doesn't show. These often lie among the sources, where the
// analysis only accepts reports a setting names. So prepare names them unless the build does.
const DEFAULT_REPORTS: [string, string][] = [
  ['sonar.python.coverage.reportPaths', 'coverage-reports/*coverage-*.xml'],
  ['sonar.python.xunit.reportPath', 'xunit-reports/xunit-result-*.xml'],
  ['sonar.ruby.coverage.reportPaths', 'coverage/.resultset.json']
]

type Root = 'workspace' | 'home' | 'androidSdk'
export type Roots = {
  workspace: string
  home: string
  androidSdk?: string | undefined
}

export function simulationProperties(dumpFile: string): string[] {
  // Older plugins read the first name, current ones the second. Not an unreachable sonar.host.url:
  // the scanner refuses a host next to the region a build may set.
  return [
    ...OFFLINE_PROXY,
    `-Dsonar.scanner.dumpToFile=${dumpFile}`,
    `-Dsonar.scanner.internal.dumpToFile=${dumpFile}`
  ]
}

// The npm scanner asks the server for its version, its Java and its engine before it writes the dump.
// These settings skip all three from 5.0.0, so nothing runs and nothing contacts the server. Older
// versions download the engine anyway, so they get the real server: SonarQube Cloud serves it without
// a token.
export function npmSimulationProperties(
  dumpFile: string,
  placeholder: string,
  userHome: string,
  hostUrl: string
): string[] {
  const properties = [
    `-Dsonar.scanner.internal.dumpToFile=${dumpFile}`,
    // Any version that serves Java and the engine, so it doesn't ask the server for its own.
    '-Dsonar.scanner.internal.sqVersion=2025.1',
    // Neither runs: the scanner exits once it has written the dump. The engine must be a file.
    `-Dsonar.scanner.javaExePath=${placeholder}`,
    `-Dsonar.scanner.engineJarPath=${placeholder}`,
    `-Dsonar.userHome=${userHome}`
  ]
  if (hostUrl) properties.push(`-Dsonar.host.url=${hostUrl}`)
  return properties
}

// pysonar has no simulation mode. Like every scanner, it passes the settings to the engine as JSON on
// standard input. So in place of Java it runs Node with a script that saves that input and exits.
// pysonar wants a token and a project key first; the filter drops both placeholders. Given SonarQube
// Server's URL, it would ask the server for its version. Without a URL, it assumes SonarQube Cloud
// and contacts no server.
export function pythonSimulationProperties(
  standIn: { node: string; script: string },
  placeholder: string,
  userHome: string
): string[] {
  return [
    '-Dsonar.token=placeholder',
    '-Dsonar.projectKey=placeholder',
    `-Dsonar.scanner.javaExePath=${standIn.node}`,
    // pysonar splits it the way a POSIX shell does.
    `-Dsonar.scanner.javaOpts=${shellQuoted(standIn.script)}`,
    // pysonar only checks that it can read the file.
    `-Dsonar.scanner.engineJarPath=${placeholder}`,
    `-Dsonar.userHome=${userHome}`,
    '-Dsonar.host.url='
  ]
}

// Before 1.8.0, pysonar ignores engineJarPath and downloads the engine, which fails with the
// placeholder token.
export function simulationFailure(exitCode: number, output: string): string {
  const old = /The provided token is invalid/.test(output)
    ? ': before 1.8.0, pysonar downloads the engine from the server first, which refuses it without a token. Update it to 1.8.0 or later'
    : ''
  return `pysonar failed with exit code ${exitCode}${old}`
}

// Single quotes keep the backslashes of Windows paths. A quote ends them, is escaped and opens new ones.
export function shellQuoted(text: string): string {
  return `'${text.replaceAll("'", "'\"'\"'")}'`
}

// The script that stands in for Java. It saves what pysonar writes to its input as dump.json next to
// itself, so no path goes into its code.
export const STAND_IN_SCRIPT = [
  "import { writeFileSync } from 'node:fs'",
  'const chunks = []',
  "process.stdin.on('data', (chunk) => chunks.push(chunk))",
  "process.stdin.on('end', () => writeFileSync(new URL('dump.json', import.meta.url), Buffer.concat(chunks)))",
  ''
].join('\n')

// The npm scanner passes sonar.projectBaseDir as written, often relative, and none for a module that
// sets none. The engine resolves a module's against its parent's base directory, and derives a missing
// one from the module id, so this does the same before the paths are staged. Other tools write
// absolute bases for every module, which this leaves as they are.
export function resolveModuleBases(
  settings: Map<string, string>,
  workingDirectory: string
): Map<string, string> {
  const tree = moduleTree(settings)
  const resolved = new Map(settings)
  const bases = new Map<string, string>()
  const derived: string[] = []
  for (const prefix of tree.prefixes) {
    const key = tree.keyOf(prefix, 'sonar.projectBaseDir')
    const value = key === undefined ? undefined : settings.get(key)
    const parentPrefix = tree.parents.get(prefix)
    const parent =
      parentPrefix === undefined ? workingDirectory : bases.get(parentPrefix)
    if (parent === undefined || (prefix === '' && value === undefined)) continue
    const base = moduleBase(prefix, parentPrefix ?? '', parent, value)
    bases.set(prefix, base)
    if (key === undefined) derived.push(prefix)
    resolved.set(key ?? `${prefix}sonar.projectBaseDir`, base)
  }
  checkDerived(resolved, derived)
  return resolved
}

// The engine resolves a module's base against its parent's, or puts the module under it by its id.
function moduleBase(
  prefix: string,
  parentPrefix: string,
  parent: string,
  value?: string
): string {
  return value === undefined
    ? join(parent, prefix.slice(parentPrefix.length, -1))
    : resolve(parent, value)
}

// A new key could go to another module than meant, as module ids may hold dots.
function checkDerived(settings: Map<string, string>, prefixes: string[]): void {
  const tree = moduleTree(settings)
  for (const prefix of prefixes)
    if (
      tree.keyOf(prefix, 'sonar.projectBaseDir') !==
      `${prefix}sonar.projectBaseDir`
    )
      throw new Error(
        `Could not give module ${prefix.slice(0, -1)} its base directory`
      )
}

// Named after the project, so the build and the analysis agree without further settings, and every
// project of a monorepo gets its own. Artifact names cannot hold ':', which project keys may.
export const ARTIFACT_PREFIX = 'sonar-fork-analysis-'

export function artifactName(projectKey: string): string {
  if (!/^[\w.:-]+$/.test(projectKey)) {
    throw new Error(`Invalid project key '${projectKey}'`)
  }
  return `${ARTIFACT_PREFIX}${projectKey.replaceAll(':', '_')}`
}

// '+' cannot occur in a project key, so no prepared artifact can take this name.
export function directArtifactName(projectKey: string): string {
  return `${artifactName(projectKey)}+direct`
}

// The first releases whose simulation mode writes the settings (checked 2026-10-03).
const MINIMUM_PLUGIN = {
  maven: 'sonar-maven-plugin 3.2',
  gradle: 'the org.sonarqube plugin 2.1'
}

export function missingDump(tool: BuildTool): string {
  if (tool.name === 'scanner')
    return 'The Sonar scanner succeeded but wrote no analysis settings'
  if (tool.name === 'npm')
    return 'The npm scanner succeeded but wrote no analysis settings; the fork path needs @sonar/scan 4.2.7 or later'
  if (tool.name === 'python')
    return "pysonar succeeded but didn't pass its settings to the engine: check that sonar.scanner.dryRun is not set"
  return `The ${tool.name === 'maven' ? 'Maven' : 'Gradle'} build succeeded but its Sonar plugin wrote no analysis settings; the fork path needs ${MINIMUM_PLUGIN[tool.name]} or later`
}

// A link in node_modules, both paths relative to the workspace, with forward slashes.
export type PackageLink = { path: string; target: string }

export function posix(path: string): string {
  return path.split(sep).join('/')
}

export function locate(path: string, roots: Roots): [Root, string] | undefined {
  for (const root of ['workspace', 'home'] as const) {
    const rel = pathWithin(roots[root], path)
    if (rel !== undefined) return [root, rel]
  }
  return undefined
}

function pathWithin(root: string, path: string): string | undefined {
  const rel = relative(root, path)
  return rel.startsWith('..') || isAbsolute(rel) ? undefined : rel
}

// The Android plugin for Gradle lists the SDK's own jars as libraries, such as android.jar with the types
// of Android itself. Most runners keep the SDK outside the home directory, where other libraries are.
function locateSdkJar(
  bareKey: string,
  path: string,
  sdk?: string
): [Root, string] | undefined {
  if (!sdk || !bareKey.endsWith('.libraries') || !path.endsWith('.jar'))
    return undefined
  const rel = pathWithin(sdk, path)
  return rel === undefined ? undefined : ['androidSdk', rel]
}

// Where the artifact holds a file. The analysis knows no SDK, so its jars join the other libraries.
function inArtifact(root: Root, rel: string): string {
  return root === 'androidSdk'
    ? join('home', 'android-sdk', rel)
    : join(root, rel)
}

function token(root: Root, rel: string): string {
  return posix(inArtifact(root, rel)).replace(/[^/]+/, '{$&}')
}

function filesUnder(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
}

function entriesOf(directory: string): Dirent[] {
  try {
    return readdirSync(directory, { withFileTypes: true })
  } catch {
    // Missing or unreadable: no reports to find there.
    return []
  }
}

// Where to look for a pattern's matches: the directory before its first wildcard.
function fixedPart(pattern: string): string {
  return pattern.slice(
    0,
    pattern.lastIndexOf('/', pattern.search(WILDCARD)) + 1
  )
}

// The files a report pattern matches, found as Sonar's analyzers do: hidden ones included, without
// following links to directories. JaCoCo's starts at the pattern's fixed part, which may be absolute or
// hold '..'. The others only look in the module and drop a leading slash. The search doesn't enter .git,
// since the analysis takes no files from it.
function* reportFiles(pattern: string, base: string): Generator<string> {
  let path = pattern.replaceAll('\\', '/')
  if (path.startsWith('/')) {
    const root = fixedPart(path)
    if (root === '/' || !existsSync(root)) path = path.slice(1)
  }
  const start = fixedPart(path)
  const matcher = wildcardPattern(path.slice(start.length))
  const pending = ['']
  for (const directory of pending)
    for (const entry of entriesOf(resolve(base, start + directory))) {
      const rel = directory + entry.name
      const file = resolve(base, start + rel)
      if (entry.isDirectory()) {
        if (!isGitDirectory(entry.name)) pending.push(`${rel}/`)
      } else if (
        matcher.test(rel) &&
        existsSync(file) &&
        statSync(file).isFile()
      )
        yield posix(normalize(start + rel))
    }
}

function isPath(bareKey: string): boolean {
  return (
    isShippedPath(bareKey) ||
    isCheckoutPath(bareKey) ||
    OUTPUT_PATH_KEYS.has(bareKey)
  )
}

// The scanner reads only lists as comma-separated, any other path setting as one path.
function pathEntries(bareKey: string, value: string): string[] {
  return (isPathList(bareKey) ? value.split(',') : [value])
    .map((path) => path.trim())
    .filter((path) => path !== '')
}

// Whether a missing path is dropped without a warning. Sonar itself ignores missing sources and tests
// in a module with modules of its own, and missing tests that a module inherits. Other inherited
// settings are reported once, where they are set. Anything else may be a mistake, so it stays for the
// analysis to report.
function mayMiss(
  key: string,
  dumped: Map<string, string>,
  tree: ModuleTree
): boolean {
  const { prefix, bareKey } = tree.split(key)
  const isSources = bareKey === 'sonar.sources'
  const hasModules = [...tree.parents.values()].includes(prefix)
  if (hasModules && (isSources || bareKey === 'sonar.tests')) return true
  return isCheckoutPath(bareKey) && !isSources && !dumped.has(key)
}

// The entries of a path setting as the analysis will read them, and the files they name.
function stagePaths(
  key: string,
  bareKey: string,
  value: string,
  base: string,
  roots: Roots,
  skipMissing: boolean,
  leftOut: LeftOut[]
): { entries: string[]; located: [Root, string][] } {
  const isShipped = isShippedPath(bareKey)
  // Only the matching files are shipped, so the analysis gets them listed instead of the pattern, unless
  // the analyzer needs the pattern itself. Java looks for class directories and libraries with a glob of
  // its own. Like Node's, it matches directories and reads brackets as a set. Unlike Node's, it also
  // looks in hidden folders: here **/*.jar misses jars in .m2, but .m2/**/*.jar finds them.
  const matches = (pattern: string): string[] =>
    isReport(bareKey)
      ? [...reportFiles(pattern, base)]
      : globSync(pattern, { cwd: base }).map(posix)
  const expanded = pathEntries(bareKey, value).flatMap((entry) =>
    isShipped && WILDCARD.test(entry)
      ? matches(entry).sort(byCodeUnit)
      : [entry]
  )
  const entries: string[] = []
  const located: [Root, string][] = []
  for (const entry of expanded) {
    const path = resolve(base, entry)
    // A pattern left here doesn't name a file itself, so it stays for the analysis to report.
    const isSkipped = isShipped || (skipMissing && !WILDCARD.test(entry))
    if (isSkipped && !existsSync(path)) continue
    const where =
      locate(path, roots) ?? locateSdkJar(bareKey, path, roots.androidSdk)
    if (!where) {
      leftOut.push({
        kind: 'entry',
        key,
        entry,
        text: `Dropped ${key} entry outside the workspace: ${entry}`
      })
      continue
    }
    located.push(where)
    // Relative entries stay relative: they resolve against the module the same way on both sides. The
    // analysis takes a leading brace for a placeholder.
    entries.push(
      isAbsolute(entry) || entry.startsWith('{') ? token(...where) : entry
    )
  }
  const pattern = value.trim()
  if (entries.length > 0 && isReportPattern(bareKey, pattern))
    return { entries: [pattern], located }
  return { entries, located }
}

function implicitReports(base: string, roots: Roots): [Root, string][] {
  const located: [Root, string][] = []
  for (const report of IMPLICIT_REPORTS) {
    const path = join(base, report)
    const where = existsSync(path) && locate(path, roots)
    if (where) located.push(where)
  }
  return located
}

function baseOf(
  settings: Map<string, string>,
  tree: ModuleTree,
  prefix: string
): string | undefined {
  return settings.get(tree.keyOf(prefix, 'sonar.projectBaseDir') ?? '')
}

// The settings, with the path settings a module has from its parent written out for the module. The
// engine resolves a relative path against each module's own base directory. The analysis makes every
// path absolute, so a module would look in its parent's directory instead.
function withInheritedPaths(
  settings: Map<string, string>
): Map<string, string> {
  const tree = moduleTree(settings)
  const completed = new Map(settings)
  type Paths = Map<string, string>
  const pathsOf = new Map(
    tree.prefixes.map((prefix): [string, Paths] => [
      prefix,
      new Map<string, string>()
    ])
  )
  for (const [key, value] of settings) {
    const { prefix, bareKey } = tree.split(key)
    if (isPath(bareKey)) (pathsOf.get(prefix) as Paths).set(bareKey, value)
  }
  // Parents first, so what a module gets reaches its own modules too.
  for (const [prefix, parent] of tree.parents) {
    const own = pathsOf.get(prefix) as Paths
    for (const [bareKey, value] of pathsOf.get(parent) as Paths) {
      if (own.has(bareKey)) continue
      own.set(bareKey, value)
      // An absolute path means the same in every module. That includes sonar.projectBaseDir, the one
      // path setting the engine doesn't pass on.
      if (pathEntries(bareKey, value).some((entry) => !isAbsolute(entry)))
        completed.set(prefix + bareKey, value)
    }
  }
  return completed
}

// A module left without a setting would get its parent's, so it gets an empty one instead.
function stopInheritance(
  out: Record<string, string>,
  keys: Iterable<string>,
  tree: ModuleTree
): void {
  const isOut = (prefix: string | undefined, bareKey: string): boolean =>
    prefix !== undefined &&
    (prefix + bareKey in out || isOut(tree.parents.get(prefix), bareKey))
  for (const key of keys) {
    const { prefix, bareKey } = tree.split(key)
    if (!(key in out) && isOut(tree.parents.get(prefix), bareKey)) out[key] = ''
  }
}

export type Staged = {
  settings: Record<string, string>
  files: string[]
  // Entries outside the workspace.
  leftOut: LeftOut[]
}

// Rewrites paths to {workspace}/… and {home}/… so the analysis can map them onto its own
// directories, and copies the build output they point to into the staging directory.
export function stageAnalysis(
  dumped: Map<string, string>,
  roots: Roots,
  staging: string,
  buildTool: BuildTool['name'],
  pullRequest?: number,
  extraFiles: string[] = [],
  links: PackageLink[] = []
): Staged {
  const settings = withInheritedPaths(new Map([...DEFAULT_REPORTS, ...dumped]))
  const tree = moduleTree(settings)
  const shipped = new Map<string, [Root, string]>()
  const leftOut: LeftOut[] = []
  const out: Record<string, string> = {}

  const ship = ([root, rel]: [Root, string]): void => {
    shipped.set(`${root}:${rel}`, [root, rel])
  }

  for (const [key, value] of settings) {
    const { prefix, bareKey } = tree.split(key)
    const isShipped = isShippedPath(bareKey)
    if (!isPath(bareKey)) {
      out[key] = value
      continue
    }
    const base = baseOf(settings, tree, prefix) ?? roots.workspace
    const { entries, located } = stagePaths(
      key,
      bareKey,
      value,
      base,
      roots,
      mayMiss(key, dumped, tree),
      leftOut
    )
    if (isShipped) located.forEach(ship)
    if (entries.length > 0 || !isShipped) out[key] = entries.join(',')
  }
  stopInheritance(out, settings.keys(), tree)

  for (const prefix of tree.prefixes) {
    const base = baseOf(settings, tree, prefix)
    if (base) implicitReports(base, roots).forEach(ship)
  }

  for (const path of extraFiles) {
    const located = locate(path, roots)
    if (located) ship(located)
  }

  mkdirSync(staging)
  for (const [root, rel] of shipped.values()) {
    cpSync(
      join(roots[root] as string, rel),
      join(staging, inArtifact(root, rel)),
      {
        recursive: true,
        dereference: true
      }
    )
  }
  writeFileSync(
    join(staging, 'settings.json'),
    JSON.stringify(
      { format: ARTIFACT_FORMAT, buildTool, pullRequest, settings: out, links },
      null,
      2
    )
  )
  return { settings: out, files: filesUnder(staging), leftOut }
}
