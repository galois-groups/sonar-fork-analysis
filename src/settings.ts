// Analysis settings that may travel from the build to the analysis. Everything else in a dump is
// dropped: environment variables, JVM properties, and whatever the analysis must decide itself
// (server, token, organization, project key, scanner, branch and pull request settings).

// Paths to build output the analysis needs; the files are shipped with the settings.
const SHIPPED_PATH_KEYS = new Set([
  'sonar.binaries',
  'sonar.libraries',
  'sonar.java.binaries',
  'sonar.java.libraries',
  'sonar.java.test.binaries',
  'sonar.java.test.libraries',
  'sonar.groovy.binaries'
])

// Reports only feed the analysis data, so any key named like one is shipped, including those of
// tools Sonar adds later: sonar.coverageReportPaths, sonar.python.ruff.reportPaths, ...
const REPORT_KEY = /reports?paths?$/i

// Sonar's path patterns: * and ? within a directory, ** across directories.
export const WILDCARD = /[*?]/

// The scanner trims values of everything up to a space, and reads lists as CSV: quotes group entries,
// \r turns into \n, and entries lose control characters and Unicode spaces (except no-break ones) at
// either end (scanner CLI 8.1, engine 13.7). A list with these is not read the way it was checked.
// In module lists any whitespace but a space is refused, so both sides trim the same ids the same way.
// eslint-disable-next-line no-control-regex -- control characters are what it looks for
const REREAD_IN_LIST = /["\x00-\x1f]|[^\S ]/
// eslint-disable-next-line no-control-regex -- control characters are what it looks for
export const REREAD_PATH = /["\x00-\x1f]|^\s|\s$/

// What TypeScript reads from node_modules to know a project's types: declarations, the package.json
// files that lead to them, and the tsconfig files projects extend. Prepare ships these and analyze
// lets them in; both must agree.
export function isTypeInformation(fileName: string): boolean {
  return (
    fileName === 'package.json' ||
    /\.d\.[cm]?ts$/.test(fileName) ||
    /^tsconfig.*\.json$/.test(fileName)
  )
}

export function isReport(bareKey: string): boolean {
  return REPORT_KEY.test(bareKey)
}

export function isShippedPath(bareKey: string): boolean {
  return SHIPPED_PATH_KEYS.has(bareKey) || REPORT_KEY.test(bareKey)
}

// The scanner reads these and every setting named ...Paths as lists; any other path setting as a
// single path, commas included (sonar.projectBaseDir is a plain new File(value), engine 13.7).
const LIST_PATH_KEYS = new Set([
  'sonar.sources',
  'sonar.tests',
  ...SHIPPED_PATH_KEYS,
  'sonar.cobol.copy.directories',
  'sonar.cobol.db2include.directories',
  'sonar.cobol.acucobol.preprocessor.directives.directories'
])

// PL/I's include directories, one list per DD name listed in sonar.pli.includeDdnames.
const PLI_INCLUDE_PATH = /^sonar\.pli\.includeDdname\.[^.]+\.path$/

export function isPathList(bareKey: string): boolean {
  return (
    LIST_PATH_KEYS.has(bareKey) ||
    PLI_INCLUDE_PATH.test(bareKey) ||
    /paths$/i.test(bareKey)
  )
}

// Python's analyzer reads this setting as one pattern, so no list of files can replace it. It matches the
// pattern against the paths in the module's own directory, without following links to directories.
// Without a match it reads the value as a plain path, which is how an absolute pattern or one with '..'
// would reach outside the module.
export function isReportPattern(bareKey: string, value: string): boolean {
  return (
    bareKey === 'sonar.python.xunit.reportPath' &&
    WILDCARD.test(value) &&
    // Absolute on any system, so the runner's own system doesn't change the answer.
    !/^(?:[/\\]|[a-z]:)/i.test(value) &&
    !value.split(/[/\\]/).includes('..')
  )
}

// Java's '.' matches no line terminator. JavaScript's matches U+0085, which Java counts as one.
const JAVA_DOT = String.raw`[^\n\r\u0085\u2028\u2029]`

// Sonar's WildcardPattern (plugin API, engine 13.7), which Python's analyzer matches report paths with:
// these characters are literal, * and ? stay within a directory, ** crosses them, '/' and '\' are both
// separators and one leading one is skipped. Node's glob reads braces and '\' its own way.
export function wildcardPattern(pattern: string): RegExp {
  let regex = '^'
  for (let i = /^[/\\]/.test(pattern) ? 1 : 0; i < pattern.length; i++) {
    const char = pattern.charAt(i)
    if ('()[]^$.{}+|'.includes(char)) regex += `\\${char}`
    else if (char === '*' && pattern.charAt(i + 1) === '*') {
      if (/[/\\]/.test(pattern.charAt(i + 2))) {
        regex += `(?:${JAVA_DOT}*/|)`
        i += 2
      } else {
        regex += `${JAVA_DOT}*`
        i += 1
      }
    } else if (char === '*') regex += '[^/]*?'
    else if (char === '?') regex += '[^/]'
    else if (char === '\\') regex += '/'
    else regex += char
  }
  // With u, as Java does, ? takes a whole character, not half of one outside the BMP.
  return new RegExp(`${regex}$`, 'u')
}

// Paths into the checked-out sources; never shipped, the analysis has its own checkout.
const CHECKOUT_PATH_KEYS = new Set([
  'sonar.sources',
  'sonar.tests',
  'sonar.projectBaseDir',
  'sonar.kotlin.gradleProjectRoot',
  'sonar.typescript.tsconfigPaths',
  // The singular name SonarJS still reads.
  'sonar.typescript.tsconfigPath',
  'sonar.dre.mulesoft.muleArtifactPath',
  'sonar.cobol.copy.directories',
  'sonar.cobol.db2include.directories',
  'sonar.cobol.acucobol.preprocessor.directives.directories',
  // A directory of CSV files.
  'sonar.cobol.sql.catalog.csv.path'
])

export function isCheckoutPath(bareKey: string): boolean {
  return CHECKOUT_PATH_KEYS.has(bareKey) || PLI_INCLUDE_PATH.test(bareKey)
}

// Build output directories: rewritten but never shipped whole, and not in the checkout.
export const OUTPUT_PATH_KEYS = new Set(['sonar.projectBuildDir'])

const PLAIN_KEYS = new Set([
  'sonar.modules',
  'sonar.projectName',
  'sonar.projectDescription',
  'sonar.projectVersion',
  'sonar.sourceEncoding',
  'sonar.java.source',
  'sonar.java.target',
  'sonar.java.enablePreview',
  'sonar.inclusions',
  'sonar.exclusions',
  'sonar.test.inclusions',
  'sonar.test.exclusions',
  'sonar.coverage.exclusions',
  'sonar.cpd.exclusions',
  'sonar.filesize.limit',
  'sonar.java.ignoreUnnamedModuleForSplitPackage',
  'sonar.java.useJdkReleaseOption',
  // Emitted by the Gradle plugin for Android projects.
  'sonar.android.detected',
  'sonar.android.minsdkversion.min',
  'sonar.android.minsdkversion.max',
  'sonar.kotlin.source.version',
  'sonar.python.version',
  'sonar.python.xunit.skipDetails',
  // pysonar sets it when the project declares test paths that don't exist.
  'sonar.python.testFileHeuristic.disabled',
  'sonar.javascript.environments',
  'sonar.javascript.globals',
  'sonar.javascript.ecmaScriptVersion',
  'sonar.javascript.disableTypeChecking',
  'sonar.javascript.createTSProgramForOrphanFiles',
  'sonar.javascript.detectBundles',
  'sonar.php.frameworkDetection',
  'sonar.terraform.provider.aws.version',
  'sonar.terraform.provider.azure.version',
  // How the parsers read fixed-format code: columns, dialect, preprocessors and SQL schemas.
  'sonar.cobol.dialect',
  'sonar.cobol.sourceFormat',
  'sonar.cobol.tab.width',
  'sonar.cobol.tab.ignoreTabStops',
  'sonar.cobol.byteBasedColumnCount',
  'sonar.cobol.copy.suffixes',
  'sonar.cobol.compilationConstants',
  'sonar.cobol.adaprep.activation',
  'sonar.cobol.exec.recoveryMode',
  'sonar.cobol.preprocessor.skipping.first.matching.characters',
  'sonar.cobol.aucobol.preprocessor.directives.default',
  'sonar.cobol.sql.catalog.defaultSchema',
  'sonar.pli.marginLeft',
  'sonar.pli.marginRight',
  'sonar.pli.extralingualCharacters',
  'sonar.pli.includeDdnames',
  'sonar.rpg.leftMarginWidth',
  'sonar.plsql.defaultSchema',
  'sonar.text.inclusions',
  'sonar.secrets.disableEntropyFilter',
  'sonar.secrets.disableKnownFakeSecretFilter',
  'sonar.secrets.disableTestFileDetection'
])

const PLAIN_PREFIXES = [
  'sonar.issue.ignore.',
  'sonar.issue.enforce.',
  'sonar.links.'
]

// Keys with a variable part: each language's duplication thresholds, and the entries of settings
// that list their own sub-keys, like sonar.cobol.compilationConstants=1,2.
const PLAIN_PATTERNS = [
  /^sonar\.cpd\.[^.]+\.minimum(?:Tokens|Lines)$/,
  /^sonar\.cobol\.compilationConstants\.[^.]+\.(?:name|value)$/,
  /^sonar\.pli\.includeDdname\.[^.]+\.suffix$/
]

// Settings every language has its own copy of, so new languages need no release. The engine ignores a
// language's file suffixes and patterns once sonar.lang.patterns.<language> is set. The analysis sets
// it for every untested language.
const PLAIN_SUFFIXES = [
  '.file.suffixes',
  '.file.patterns',
  '.file.identifier',
  '.activate',
  '.exclusions',
  '.ignoreHeaderComments'
]

// Never carried, whatever the patterns above match: these run programs (dependency analysis, JDBC
// drivers), point the scanner elsewhere, or describe the analysis rather than the project.
const DENIED_PREFIXES = [
  'sonar.sca.',
  'sonar.scanner.',
  'sonar.scm.',
  'sonar.branch.',
  'sonar.pullrequest.',
  'sonar.qualitygate.',
  'sonar.analysis.',
  'sonar.plsql.jdbc.',
  'sonar.featureflag.',
  // Only the Sonar workflow decides which languages run.
  'sonar.lang.patterns.'
]

// Dropped without a warning: what every build emits for its own scanner, which the analysis
// replaces, and switches the build plugin has already applied.
const REPLACED_KEYS = new Set([
  'sonar.host.url',
  'sonar.token',
  'sonar.login',
  'sonar.organization',
  'sonar.projectKey',
  // The engine names each module's work directory after its key, and empties it: a key holding ../
  // would point that anywhere. Without it, the engine derives the same parent:id key builds use.
  'sonar.moduleKey',
  'sonar.working.directory',
  'sonar.userHome',
  // pysonar always writes it.
  'sonar.verbose',
  'sonar.java.jdkHome',
  'sonar.skip',
  'sonar.maven.scanAll',
  'sonar.gradle.scanAll'
])

export function isAllowed(bareKey: string): boolean {
  if (
    !bareKey.startsWith('sonar.') ||
    DENIED_PREFIXES.some((prefix) => bareKey.startsWith(prefix))
  )
    return false
  return (
    isShippedPath(bareKey) ||
    isCheckoutPath(bareKey) ||
    OUTPUT_PATH_KEYS.has(bareKey) ||
    PLAIN_KEYS.has(bareKey) ||
    PLAIN_PREFIXES.some((prefix) => bareKey.startsWith(prefix)) ||
    PLAIN_PATTERNS.some((pattern) => pattern.test(bareKey)) ||
    PLAIN_SUFFIXES.some((suffix) => bareKey.endsWith(suffix))
  )
}

type SplitKey = { prefix: string; bareKey: string }

export type ModuleTree = {
  // Every module, as the prefix of the keys the engine gives it: '', 'a.', 'a.b.'. Parents first.
  prefixes: string[]
  // Each module's parent, by prefix. Module ids may hold dots, so a prefix alone doesn't tell.
  parents: Map<string, string>
  // The module the engine gives a key to, and the key within it.
  split(key: string): SplitKey
  // The key the engine gives a module as the given one, if any.
  keyOf(prefix: string, bareKey: string): string | undefined
}

// The modules and their keys, assigned the way the engine does (ProjectReactorBuilder, now
// ProjectStructureBuilder.extractPropertiesByModule): each level's sonar.modules, in reverse sorted
// order, and each module takes the keys starting with its id from what its earlier siblings left.
// The order of .sort() without a compare function, and of Java's String.compareTo: the same on every
// runner, unlike localeCompare, and the order the scanner's engine takes module ids in.
export function byCodeUnit(a: string, b: string): number {
  if (a < b) return -1
  return a > b ? 1 : 0
}

// Module ids may contain dots (groupId:artifactId), so a key's longest matching prefix can name a
// different module than the engine's; see real-engines.test.ts.
export function moduleTree(settings: Map<string, string>): ModuleTree {
  const assigned = new Map<string, SplitKey>()
  const prefixes: string[] = []
  const parents = new Map<string, string>()
  const seen = new Set<string>()
  const walk = (prefix: string, keys: Map<string, string>): void => {
    prefixes.push(prefix)
    seen.add(prefix)
    const listKey = keys.get('sonar.modules')
    const list = (listKey !== undefined && settings.get(listKey)) || ''
    // Quoted, "sonar.sca" would pass the check below and still name the module sonar.sca.
    if (REREAD_IN_LIST.test(list))
      throw new Error(`Invalid module id in ${JSON.stringify(list)}`)
    const modules = list
      .split(',')
      .map((module) => module.trim())
      .filter((module) => module.length > 0)
    for (const module of modules.toSorted(byCodeUnit).reverse()) {
      // The scanner turns a module id into a directory under its parent's, and moves every key
      // starting with the id out of the parent: 'sonar.sca' would take the trusted sonar.sca.enabled.
      if (
        module === '.' ||
        module === '..' ||
        /[/\\]/.test(module) ||
        module === 'sonar' ||
        module.startsWith('sonar.')
      )
        throw new Error(`Invalid module id: ${module}`)
      const nested = `${prefix}${module}.`
      // The engine refuses a module path it has seen, e.g. a,a or a,a.b next to a's own b.
      if (seen.has(nested))
        throw new Error(`Invalid module id: ${module} repeats ${nested}`)
      const own = new Map<string, string>()
      for (const [relative, original] of keys) {
        if (relative.startsWith(`${module}.`)) {
          own.set(relative.slice(module.length + 1), original)
          keys.delete(relative)
        }
      }
      parents.set(nested, prefix)
      walk(nested, own)
    }
    for (const [relative, original] of keys)
      assigned.set(original, { prefix, bareKey: relative })
  }
  walk('', new Map([...settings.keys()].map((key) => [key, key])))

  const byModule = new Map<string, Map<string, string>>()
  for (const [key, { prefix, bareKey }] of assigned) {
    if (!byModule.has(prefix)) byModule.set(prefix, new Map())
    byModule.get(prefix)?.set(bareKey, key)
  }
  return {
    prefixes,
    parents,
    split: (key) => assigned.get(key) ?? { prefix: '', bareKey: key },
    keyOf: (prefix, bareKey) => byModule.get(prefix)?.get(bareKey)
  }
}

export type Filtered = {
  kept: Map<string, string>
  // Analysis settings the fork path does not carry.
  dropped: string[]
  // Analysis settings the analysis sets itself.
  replaced: string[]
  // Environment variables and JVM properties.
  ignored: string[]
}

export function filterSettings(settings: Map<string, string>): Filtered {
  const tree = moduleTree(settings)
  const filtered: Filtered = {
    kept: new Map(),
    dropped: [],
    replaced: [],
    ignored: []
  }
  for (const [key, value] of settings) {
    const { bareKey } = tree.split(key)
    if (isAllowed(bareKey)) filtered.kept.set(key, value)
    else if (!bareKey.startsWith('sonar.')) filtered.ignored.push(key)
    else if (REPLACED_KEYS.has(bareKey) || bareKey.startsWith('sonar.scanner.'))
      filtered.replaced.push(key)
    else filtered.dropped.push(key)
  }
  return filtered
}
