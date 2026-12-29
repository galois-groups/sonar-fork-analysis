import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import {
  artifactName,
  missingDump,
  npmSimulationProperties,
  pythonSimulationProperties,
  resolveModuleBases,
  shellQuoted,
  simulationFailure,
  simulationProperties,
  stageAnalysis,
  STAND_IN_SCRIPT,
  type Staged
} from '../src/prepare.js'
import type { BuildTool } from '../src/build-tool.js'
import { windows } from '../__fixtures__/platform.js'
import { moduleTree } from '../src/settings.js'

let root: string
let workspace: string
let home: string
let staging: string

function file(path: string): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, 'x')
  return path
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'prepare-'))
  workspace = join(root, 'work')
  home = join(root, 'home')
  staging = join(root, 'staging')
  mkdirSync(workspace)
  mkdirSync(home)
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('simulationProperties', () => {
  it('passes both dump property names and a proxy that refuses connections', () => {
    expect(simulationProperties('/tmp/dump')).toEqual([
      '-Dsonar.scanner.proxyHost=127.0.0.1',
      '-Dsonar.scanner.proxyPort=9',
      '-Dsonar.scanner.dumpToFile=/tmp/dump',
      '-Dsonar.scanner.internal.dumpToFile=/tmp/dump'
    ])
  })
})

describe('npmSimulationProperties', () => {
  it('skips what the npm scanner would fetch, and names the server only when the input does', () => {
    const skips = [
      '-Dsonar.scanner.internal.dumpToFile=/tmp/dump.json',
      '-Dsonar.scanner.internal.sqVersion=2025.1',
      '-Dsonar.scanner.javaExePath=/tmp/placeholder.jar',
      '-Dsonar.scanner.engineJarPath=/tmp/placeholder.jar',
      '-Dsonar.userHome=/tmp/home'
    ]
    expect(
      npmSimulationProperties(
        '/tmp/dump.json',
        '/tmp/placeholder.jar',
        '/tmp/home',
        ''
      )
    ).toEqual(skips)
    expect(
      npmSimulationProperties(
        '/tmp/dump.json',
        '/tmp/placeholder.jar',
        '/tmp/home',
        'https://sonar.example.org'
      )
    ).toEqual([...skips, '-Dsonar.host.url=https://sonar.example.org'])
  })
})

describe('pythonSimulationProperties', () => {
  it('runs the stand-in for Java, and names no server', () => {
    expect(
      pythonSimulationProperties(
        { node: '/node', script: '/tmp/stand-in.mjs' },
        '/tmp/placeholder.jar',
        '/tmp/home'
      )
    ).toEqual([
      '-Dsonar.token=placeholder',
      '-Dsonar.projectKey=placeholder',
      '-Dsonar.scanner.javaExePath=/node',
      "-Dsonar.scanner.javaOpts='/tmp/stand-in.mjs'",
      '-Dsonar.scanner.engineJarPath=/tmp/placeholder.jar',
      '-Dsonar.userHome=/tmp/home',
      '-Dsonar.host.url='
    ])
  })

  // How Python's shlex.split, which pysonar uses, reads the quoted text.
  it.each([
    ['/tmp/a b/stand-in.mjs', "'/tmp/a b/stand-in.mjs'"],
    ['C:\\Temp\\stand-in.mjs', "'C:\\Temp\\stand-in.mjs'"],
    ["/tmp/it's", `'/tmp/it'"'"'s'`]
  ])('quotes %s for a POSIX shell', (path, quoted) => {
    expect(shellQuoted(path)).toBe(quoted)
  })

  it('tells an old pysonar, which refuses the placeholder token, to update', () => {
    expect(simulationFailure(2, 'ERROR: Missing property')).toBe(
      'pysonar failed with exit code 2'
    )
    expect(
      simulationFailure(
        1,
        'ERROR: The provided token is invalid for the server at "https://sonarcloud.io".'
      )
    ).toMatch(
      /^pysonar failed with exit code 1: before 1\.8\.0, pysonar downloads the engine .* Update it to 1\.8\.0 or later$/
    )
  })

  it('has a script that saves its input next to itself', () => {
    const directory = mkdtempSync(join(tmpdir(), 'stand-in-'))
    try {
      // Characters a file URL encodes.
      const folder = join(directory, "it's 100% #mine")
      mkdirSync(folder)
      const dump = join(folder, 'dump.json')
      const script = join(folder, 'stand-in.mjs')
      writeFileSync(script, STAND_IN_SCRIPT)
      execFileSync(process.execPath, [script, '-jar', 'engine.jar'], {
        input: '{"scannerProperties":[]}',
        timeout: 60_000
      })
      expect(readFileSync(dump, 'utf8')).toBe('{"scannerProperties":[]}')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('resolveModuleBases', () => {
  const root = resolve('/work/repo')

  it('resolves a relative module base against its parent module, as the engine does', () => {
    const settings = resolveModuleBases(
      new Map([
        ['sonar.projectBaseDir', root],
        ['sonar.modules', 'app,lib'],
        ['app.sonar.projectBaseDir', 'packages/app'],
        ['app.sonar.modules', 'ui'],
        ['app.ui.sonar.projectBaseDir', 'web'],
        ['lib.sonar.projectBaseDir', join(root, 'lib')],
        ['lib.sonar.sources', 'src']
      ]),
      root
    )
    expect(Object.fromEntries(settings)).toEqual({
      'sonar.projectBaseDir': root,
      'sonar.modules': 'app,lib',
      'app.sonar.projectBaseDir': join(root, 'packages', 'app'),
      'app.sonar.modules': 'ui',
      'app.ui.sonar.projectBaseDir': join(root, 'packages', 'app', 'web'),
      'lib.sonar.projectBaseDir': join(root, 'lib'),
      'lib.sonar.sources': 'src'
    })
  })

  it('gives a module without a base its id as a directory under its parent, as the engine does', () => {
    const settings = resolveModuleBases(
      new Map([
        ['sonar.projectBaseDir', root],
        ['sonar.modules', 'frontend'],
        ['frontend.sonar.sources', 'src'],
        ['frontend.sonar.modules', 'ui']
      ]),
      root
    )
    expect(settings.get('frontend.sonar.projectBaseDir')).toBe(
      join(root, 'frontend')
    )
    expect(settings.get('frontend.ui.sonar.projectBaseDir')).toBe(
      join(root, 'frontend', 'ui')
    )
    expect(
      moduleTree(settings).keyOf('frontend.', 'sonar.projectBaseDir')
    ).toBe('frontend.sonar.projectBaseDir')
  })

  it("takes a module's parent from the tree, not from the dots in its key", () => {
    // Module a.b sits under the root: dropping the key's last segment would name a missing module a.
    const settings = resolveModuleBases(
      new Map([
        ['sonar.projectBaseDir', root],
        ['sonar.modules', 'a.b,c'],
        ['a.b.sonar.projectBaseDir', 'x'],
        ['c.sonar.modules', 'd.e']
      ]),
      root
    )
    expect(settings.get('a.b.sonar.projectBaseDir')).toBe(join(root, 'x'))
    expect(settings.get('c.d.e.sonar.projectBaseDir')).toBe(
      join(root, 'c', 'd.e')
    )
  })

  it('resolves a relative project base against the working directory', () => {
    const settings = resolveModuleBases(
      new Map([
        ['sonar.projectBaseDir', 'packages/app'],
        ['sonar.modules', 'ui']
      ]),
      root
    )
    expect(settings.get('sonar.projectBaseDir')).toBe(
      join(root, 'packages', 'app')
    )
    expect(settings.get('ui.sonar.projectBaseDir')).toBe(
      join(root, 'packages', 'app', 'ui')
    )
  })

  it("refuses a module's base that another module's id would take", () => {
    // Module app.sonar takes every key that starts with app.sonar., so the base made for app would go to it.
    expect(() =>
      resolveModuleBases(
        new Map([
          ['sonar.projectBaseDir', root],
          ['sonar.modules', 'app,app.sonar']
        ]),
        root
      )
    ).toThrow('Could not give module app its base directory')
  })

  it('leaves the modules as they are without a project base', () => {
    const settings = new Map([
      ['sonar.modules', 'app'],
      ['app.sonar.projectBaseDir', 'packages/app']
    ])
    expect(resolveModuleBases(settings, root)).toEqual(settings)
  })
})

describe('artifactName', () => {
  it('names the artifact after the project', () => {
    expect(artifactName('acme_app')).toBe('sonar-fork-analysis-acme_app')
  })

  it('replaces the colon, which artifact names cannot hold', () => {
    expect(artifactName('org.acme:app')).toBe(
      'sonar-fork-analysis-org.acme_app'
    )
  })

  it('rejects what is no project key', () => {
    expect(() => artifactName('a/b')).toThrow(/Invalid project key/)
    expect(() => artifactName('')).toThrow(/Invalid project key/)
  })
})

describe('missingDump', () => {
  it.each([
    ['scanner', /^The Sonar scanner succeeded but wrote no analysis settings$/],
    ['npm', /^The npm scanner .* needs @sonar\/scan 4\.2\.7 or later$/],
    ['python', /^pysonar .* check that sonar\.scanner\.dryRun is not set$/],
    ['maven', /^The Maven build .* needs sonar-maven-plugin 3\.2 or later$/],
    [
      'gradle',
      /^The Gradle build .* needs the org\.sonarqube plugin 2\.1 or later$/
    ]
  ] as const)('tells what %s needs to write the settings', (name, text) => {
    const tool: BuildTool = { name, executable: '', prefix: [] }
    expect(missingDump(tool)).toMatch(text)
  })
})

describe('stageAnalysis', () => {
  it('rewrites paths and ships only build output', () => {
    const app = join(workspace, 'app')
    file(join(app, 'target/classes/App.class'))
    file(join(app, 'src/main/java/App.java'))
    file(join(app, 'target/site/jacoco/jacoco.xml'))
    const jar = file(join(home, '.m2/repository/junit/junit.jar'))

    const staged = stageAnalysis(
      new Map([
        ['sonar.modules', 'app'],
        ['app.sonar.projectBaseDir', app],
        ['app.sonar.sources', join(app, 'src/main/java')],
        ['app.sonar.java.binaries', join(app, 'target/classes')],
        ['app.sonar.java.libraries', `${jar},${join(app, 'missing.jar')}`],
        ['app.sonar.java.source', '21']
      ]),
      { workspace, home },
      staging,
      'maven'
    )

    expect(staged.settings).toEqual({
      'sonar.modules': 'app',
      'app.sonar.projectBaseDir': '{workspace}/app',
      'app.sonar.sources': '{workspace}/app/src/main/java',
      'app.sonar.java.binaries': '{workspace}/app/target/classes',
      'app.sonar.java.libraries': '{home}/.m2/repository/junit/junit.jar',
      'app.sonar.java.source': '21'
    })
    const shipped = staged.files.map((path) =>
      path
        .slice(staging.length + 1)
        .split(sep)
        .join('/')
    )
    expect(shipped.sort()).toEqual([
      'home/.m2/repository/junit/junit.jar',
      'settings.json',
      'workspace/app/target/classes/App.class',
      'workspace/app/target/site/jacoco/jacoco.xml'
    ])
    expect(
      JSON.parse(readFileSync(join(staging, 'settings.json'), 'utf8'))
    ).toEqual({
      format: 1,
      buildTool: 'maven',
      settings: staged.settings,
      links: []
    })
  })

  it("ships the Android SDK's jars with the libraries from the home", () => {
    const sdk = join(root, 'sdk')
    const android = file(join(sdk, 'platforms/android-36/android.jar'))
    file(join(sdk, 'platforms/android-36/source.properties'))
    const other = file(join(root, 'other/other.jar'))
    const stage = (key: string, value: string, androidSdk?: string): Staged => {
      rmSync(staging, { recursive: true, force: true })
      return stageAnalysis(
        new Map([
          ['sonar.projectBaseDir', workspace],
          [key, value]
        ]),
        { workspace, home, androidSdk },
        staging,
        'gradle'
      )
    }
    for (const key of ['sonar.java.libraries', 'sonar.java.test.libraries']) {
      const staged = stage(key, `${android},${other}`, sdk)
      expect(staged.settings[key]).toBe(
        '{home}/android-sdk/platforms/android-36/android.jar'
      )
      expect(staged.leftOut.map((item) => item.text)).toEqual([
        `Dropped ${key} entry outside the workspace: ${other}`
      ])
      expect(
        existsSync(
          join(staging, 'home/android-sdk/platforms/android-36/android.jar')
        )
      ).toBe(true)
    }
    // Never the whole SDK, nor for another setting or without its place.
    const dropped: [string, string, string?][] = [
      ['sonar.java.libraries', join(sdk, 'platforms'), sdk],
      ['sonar.java.binaries', android, sdk],
      ['sonar.java.libraries', android],
      ['sonar.java.libraries', android, '']
    ]
    for (const [key, value, androidSdk] of dropped) {
      const staged = stage(key, value, androidSdk)
      expect(staged.settings[key]).toBeUndefined()
      expect(staged.leftOut).toHaveLength(1)
    }
  })

  it('keeps relative entries relative and ships what they point to', () => {
    file(join(workspace, 'reports/jacoco.xml'))
    const staged = stageAnalysis(
      new Map([
        ['sonar.projectBaseDir', workspace],
        ['sonar.coverage.jacoco.xmlReportPaths', 'reports/jacoco.xml']
      ]),
      { workspace, home },
      staging,
      'gradle'
    )
    expect(staged.settings['sonar.coverage.jacoco.xmlReportPaths']).toBe(
      'reports/jacoco.xml'
    )
    expect(existsSync(join(staging, 'workspace/reports/jacoco.xml'))).toBe(true)
  })

  // Stages a project whose root has the modules a, with its own module b, and c.
  function stageModules(settings: [string, string][]): Record<string, string> {
    return stageAnalysis(
      new Map([
        ['sonar.projectBaseDir', workspace],
        ['sonar.modules', 'a,c'],
        ['a.sonar.projectBaseDir', join(workspace, 'a')],
        ['a.sonar.modules', 'b'],
        ['a.b.sonar.projectBaseDir', join(workspace, 'a/b')],
        ['c.sonar.projectBaseDir', join(workspace, 'c')],
        ...settings
      ]),
      { workspace, home },
      staging,
      'scanner'
    ).settings
  }

  function settingsNamed(
    settings: Record<string, string>,
    key: string
  ): Record<string, string> {
    return Object.fromEntries(
      Object.entries(settings).filter(([name]) => name.endsWith(key))
    )
  }

  const shippedFrom = (module: string, path: string): boolean =>
    existsSync(join(staging, 'workspace', module, path))

  it("names Ruby's default coverage report where no setting does", () => {
    const key = 'sonar.ruby.coverage.reportPaths'
    const report = 'coverage/.resultset.json'
    for (const module of ['.', 'a', 'a/b'])
      file(join(workspace, module, report))
    file(join(workspace, 'a/other.json'))
    const settings = stageModules([[`a.${key}`, 'other.json']])
    // Module b has its parent's setting, which names no file there. Module c has no report.
    expect(settingsNamed(settings, key)).toEqual({
      [key]: report,
      [`a.${key}`]: 'other.json',
      [`a.b.${key}`]: '',
      [`c.${key}`]: ''
    })
    expect(shippedFrom('.', report)).toBe(true)
    expect(shippedFrom('a', report)).toBe(false)
  })

  it("names Python's default reports, and those of the build instead if it sets any", () => {
    const coverage = 'sonar.python.coverage.reportPaths'
    const tests = 'sonar.python.xunit.reportPath'
    for (const path of [
      'coverage-reports/a-coverage-1.xml',
      'coverage-reports/coverage-2.xml',
      'xunit-reports/xunit-result-1.xml',
      'c/coverage.xml',
      'c/coverage-reports/coverage-1.xml'
    ])
      file(join(workspace, path))
    const settings = stageModules([[`c.${coverage}`, 'coverage.xml']])
    expect(settingsNamed(settings, coverage)).toEqual({
      [coverage]:
        'coverage-reports/a-coverage-1.xml,coverage-reports/coverage-2.xml',
      [`a.${coverage}`]: '',
      [`a.b.${coverage}`]: '',
      [`c.${coverage}`]: 'coverage.xml'
    })
    expect(settings[tests]).toBe('xunit-reports/xunit-result-*.xml')
    expect(shippedFrom('.', 'xunit-reports/xunit-result-1.xml')).toBe(true)
    expect(shippedFrom('c', 'coverage-reports/coverage-1.xml')).toBe(false)
  })

  it("names none of the analyzers' default reports without the files", () => {
    expect(settingsNamed(stageModules([]), 'reportPaths')).toEqual({})
    rmSync(staging, { recursive: true })
    expect(settingsNamed(stageModules([]), 'reportPath')).toEqual({})
  })

  it("keeps the pattern of Python's test reports, which no list can replace", () => {
    const key = 'sonar.python.xunit.reportPath'
    for (const path of ['reports/1.xml', 'reports/2.xml', 'c/reports/3.xml'])
      file(join(workspace, path))
    const settings = stageModules([[key, ' reports/*.xml ']])
    expect(settingsNamed(settings, key)).toEqual({
      [key]: 'reports/*.xml',
      [`a.${key}`]: '',
      [`a.b.${key}`]: '',
      [`c.${key}`]: 'reports/*.xml'
    })
    expect(shippedFrom('.', 'reports/1.xml')).toBe(true)
    expect(shippedFrom('.', 'reports/2.xml')).toBe(true)
    expect(shippedFrom('c', 'reports/3.xml')).toBe(true)
  })

  it('looks for an inherited report in the module itself', () => {
    const key = 'sonar.python.coverage.reportPaths'
    for (const module of ['a/b', 'c'])
      file(join(workspace, module, 'coverage.xml'))
    const settings = stageModules([[key, 'coverage.xml']])
    expect(settingsNamed(settings, key)).toEqual({
      [`a.b.${key}`]: 'coverage.xml',
      [`c.${key}`]: 'coverage.xml'
    })
    for (const module of ['a/b', 'c'])
      expect(shippedFrom(module, 'coverage.xml')).toBe(true)
  })

  it('expands an inherited pattern in each module', () => {
    const key = 'sonar.java.binaries'
    file(join(workspace, 'a/b/build/classes/B.class'))
    const settings = stageModules([[key, '**/classes']])
    expect(settingsNamed(settings, key)).toEqual({
      [key]: 'a/b/build/classes',
      [`a.${key}`]: 'b/build/classes',
      [`a.b.${key}`]: 'build/classes',
      [`c.${key}`]: ''
    })
  })

  it('gives each module the source paths it inherits', () => {
    for (const path of ['a/lib', 'a/b/lib', 'c/src'])
      mkdirSync(join(workspace, path), { recursive: true })
    const settings = stageModules([
      ['sonar.sources', 'src'],
      ['a.sonar.sources', 'lib']
    ])
    expect(settingsNamed(settings, 'sonar.sources')).toEqual({
      // The root has no src of its own.
      'sonar.sources': '',
      'a.sonar.sources': 'lib',
      'a.b.sonar.sources': 'lib',
      'c.sonar.sources': 'src'
    })
  })

  it('gives each module the build directory it inherits, even a missing one', () => {
    const key = 'sonar.projectBuildDir'
    expect(settingsNamed(stageModules([[key, 'build']]), key)).toEqual({
      [key]: 'build',
      [`a.${key}`]: 'build',
      [`a.b.${key}`]: 'build',
      [`c.${key}`]: 'build'
    })
  })

  it('keeps the missing sources of a module for the analysis to report', () => {
    const settings = stageModules([
      ['sonar.sources', 'src'],
      ['c.sonar.sources', 'lib']
    ])
    expect(settingsNamed(settings, 'sonar.sources')).toEqual({
      // These two have modules of their own.
      'sonar.sources': '',
      'a.sonar.sources': '',
      'a.b.sonar.sources': 'src',
      'c.sonar.sources': 'lib'
    })
  })

  it("keeps a module's own missing tests for the analysis to report, not inherited ones", () => {
    const settings = stageModules([
      ['sonar.tests', 'test'],
      ['c.sonar.tests', 'spec']
    ])
    expect(settingsNamed(settings, 'sonar.tests')).toEqual({
      'sonar.tests': '',
      'a.sonar.tests': '',
      'a.b.sonar.tests': '',
      'c.sonar.tests': 'spec'
    })
  })

  it('keeps a missing tsconfig only where it is set', () => {
    const key = 'sonar.typescript.tsconfigPaths'
    const settings = stageModules([[key, 'tsconfig.json']])
    expect(settingsNamed(settings, key)).toEqual({
      [key]: 'tsconfig.json',
      [`a.${key}`]: '',
      [`a.b.${key}`]: '',
      [`c.${key}`]: ''
    })
  })

  it('keeps a pattern for the analysis to report', () => {
    const key = 'sonar.tests'
    expect(settingsNamed(stageModules([[key, 'test*']]), key)).toEqual({
      [key]: 'test*',
      [`a.${key}`]: 'test*',
      [`a.b.${key}`]: 'test*',
      [`c.${key}`]: 'test*'
    })
  })

  it('keeps a missing directory in a project without modules', () => {
    const staged = stageAnalysis(
      new Map([
        ['sonar.projectBaseDir', workspace],
        ['sonar.sources', 'missing']
      ]),
      { workspace, home },
      staging,
      'scanner'
    )
    expect(staged.settings['sonar.sources']).toBe('missing')
  })

  it('writes out an inherited list that mixes absolute and relative paths', () => {
    const key = 'sonar.java.libraries'
    for (const path of ['all.jar', 'c/own.jar']) file(join(workspace, path))
    const list = `${join(workspace, 'all.jar')},own.jar`
    expect(settingsNamed(stageModules([[key, list]]), key)).toEqual({
      [key]: '{workspace}/all.jar',
      [`a.${key}`]: '{workspace}/all.jar',
      [`a.b.${key}`]: '{workspace}/all.jar',
      [`c.${key}`]: '{workspace}/all.jar,own.jar'
    })
  })

  it("leaves an inherited absolute path to the module's parent", () => {
    const key = 'sonar.coverage.jacoco.xmlReportPaths'
    const report = join(workspace, 'jacoco.xml')
    file(report)
    expect(settingsNamed(stageModules([[key, report]]), key)).toEqual({
      [key]: '{workspace}/jacoco.xml'
    })
  })

  it('ships an aggregate coverage report, as Sonar advises for multi-module builds', () => {
    const report = join(workspace, 'report/build/jacoco.xml')
    file(report)
    const staged = stageAnalysis(
      new Map([
        ['sonar.projectBaseDir', workspace],
        ['sonar.coverage.jacoco.aggregateXmlReportPaths', report]
      ]),
      { workspace, home },
      staging,
      'gradle'
    )
    expect(
      staged.settings['sonar.coverage.jacoco.aggregateXmlReportPaths']
    ).toBe('{workspace}/report/build/jacoco.xml')
    expect(existsSync(join(staging, 'workspace/report/build/jacoco.xml'))).toBe(
      true
    )
  })

  it('ships the reports a pattern matches, listed', () => {
    file(join(workspace, 'a/target/site/jacoco/jacoco.xml'))
    file(join(workspace, 'b/c/target/site/jacoco/jacoco.xml'))
    file(join(workspace, 'b/target/other.xml'))
    const staged = stageAnalysis(
      new Map([
        ['sonar.projectBaseDir', workspace],
        [
          'sonar.coverage.jacoco.xmlReportPaths',
          '**/target/site/jacoco/jacoco.xml'
        ],
        ['sonar.java.libraries', `${workspace}/missing/*.jar`]
      ]),
      { workspace, home },
      staging,
      'maven'
    )
    expect(staged.settings).toEqual({
      'sonar.projectBaseDir': '{workspace}',
      'sonar.coverage.jacoco.xmlReportPaths':
        'a/target/site/jacoco/jacoco.xml,b/c/target/site/jacoco/jacoco.xml'
    })
    expect(
      existsSync(join(staging, 'workspace/b/c/target/site/jacoco/jacoco.xml'))
    ).toBe(true)
    expect(existsSync(join(staging, 'workspace/b/target/other.xml'))).toBe(
      false
    )
  })

  it('expands patterns against the module, absolute ones into placeholders', () => {
    const app = join(workspace, 'app')
    file(join(app, 'build/test-results/a.xml'))
    file(join(app, 'build/test-results/b.xml'))
    file(join(home, 'reports/lint.xml'))
    const staged = stageAnalysis(
      new Map([
        ['sonar.modules', 'app'],
        ['app.sonar.projectBaseDir', app],
        ['app.sonar.junit.reportPaths', 'build/test-results/*.xml'],
        ['app.sonar.androidLint.reportPaths', `${home}/reports/*.xml`]
      ]),
      { workspace, home },
      staging,
      'gradle'
    )
    expect(staged.settings['app.sonar.junit.reportPaths']).toBe(
      'build/test-results/a.xml,build/test-results/b.xml'
    )
    expect(staged.settings['app.sonar.androidLint.reportPaths']).toBe(
      '{home}/reports/lint.xml'
    )
    expect(
      existsSync(join(staging, 'workspace/app/build/test-results/b.xml'))
    ).toBe(true)
    expect(existsSync(join(staging, 'home/reports/lint.xml'))).toBe(true)
  })

  // The entries a setting with this pattern gets.
  const expanded = (key: string, pattern: string): string | undefined => {
    rmSync(staging, { recursive: true, force: true })
    return stageAnalysis(
      new Map([
        ['sonar.projectBaseDir', workspace],
        [key, pattern]
      ]),
      { workspace, home },
      staging,
      'scanner'
    ).settings[key]
  }

  it("finds reports as Sonar's analyzers do, not as Node's glob", () => {
    const key = 'sonar.python.coverage.reportPaths'
    for (const path of [
      '.tox/py/a.xml',
      'r/.b.xml',
      'r/c.xml',
      'r/d.XML',
      '{x}/[1]/e.xml',
      'r/dir.xml/f.txt',
      '.git/g.xml',
      'r/.git/h.xml'
    ])
      file(join(workspace, path))
    expect(expanded(key, '**/*.xml')).toBe(
      '.tox/py/a.xml,r/.b.xml,r/c.xml,{workspace}/{x}/[1]/e.xml'
    )
    expect(expanded(key, '**.xml')).toBe(expanded(key, '**/*.xml'))
    expect(expanded(key, 'r/*.xml')).toBe('r/.b.xml,r/c.xml')
    expect(expanded(key, '{x}/[1]/*')).toBe('{workspace}/{x}/[1]/e.xml')
    expect(expanded(key, '{r,x}/*')).toBeUndefined()
    expect(expanded(key, 'missing/*.xml')).toBeUndefined()
  })

  it('looks in the module for a pattern with a leading slash', () => {
    const key = 'sonar.javascript.lcov.reportPaths'
    for (const path of ['no-such-root/a.info', 'b.info'])
      file(join(workspace, path))
    expect(expanded(key, '/no-such-root/*.info')).toBe('no-such-root/a.info')
    expect(expanded(key, String.raw`\no-such-root\*.info`)).toBe(
      'no-such-root/a.info'
    )
    expect(expanded(key, '/*.info')).toBe('b.info')
    expect(expanded(key, '/**/*.info')).toBe('b.info,no-such-root/a.info')
  })

  it("starts at the pattern's fixed part, as JaCoCo does", () => {
    const key = 'sonar.coverage.jacoco.xmlReportPaths'
    file(join(workspace, 'r/c.xml'))
    expect(expanded(key, './r/../r/c.*')).toBe('r/c.xml')
    expect(expanded(key, String.raw`..\work\r\c.*`)).toBe('../work/r/c.xml')
    expect(expanded(key, join(workspace, 'r/*.xml'))).toBe(
      '{workspace}/r/c.xml'
    )
  })

  it('finds no reports through a link to a directory, unless the pattern names it', () => {
    const key = 'sonar.coverage.jacoco.xmlReportPaths'
    file(join(workspace, 'real/a.xml'))
    symlinkSync(
      join(workspace, 'real'),
      join(workspace, 'linked.xml'),
      'junction'
    )
    expect(expanded(key, '**/*.xml')).toBe('real/a.xml')
    expect(expanded(key, 'linked.xml/*.xml')).toBe('linked.xml/a.xml')
  })

  it.skipIf(windows)('takes links to reports, but no broken ones', () => {
    const key = 'sonar.python.coverage.reportPaths'
    file(join(workspace, 'real/a.xml'))
    symlinkSync('real/a.xml', join(workspace, 'b.xml'))
    symlinkSync('missing.xml', join(workspace, 'c.xml'))
    expect(expanded(key, '*.xml')).toBe('b.xml')
  })

  it("finds class directories as Java's glob does", () => {
    for (const path of ['a/classes/A.class', 'b/classes/B.class'])
      file(join(workspace, path))
    expect(expanded('sonar.java.binaries', '**/[ab]/classes')).toBe(
      'a/classes,b/classes'
    )
  })

  it('drops the matches of a pattern leaving the workspace', () => {
    file(join(root, 'secrets/a.xml'))
    const staged = stageAnalysis(
      new Map([
        ['sonar.projectBaseDir', workspace],
        ['sonar.coverageReportPaths', '../secrets/*.xml']
      ]),
      { workspace, home },
      staging,
      'maven'
    )
    expect(staged.settings['sonar.coverageReportPaths']).toBeUndefined()
    expect(staged.leftOut).toEqual([
      {
        kind: 'entry',
        key: 'sonar.coverageReportPaths',
        entry: '../secrets/a.xml',
        text: 'Dropped sonar.coverageReportPaths entry outside the workspace: ../secrets/a.xml'
      }
    ])
    expect(existsSync(join(staging, 'workspace'))).toBe(false)
  })

  it('ships the reports of any tool', () => {
    file(join(workspace, 'ruff.json'))
    const staged = stageAnalysis(
      new Map([
        ['sonar.python.ruff.reportPaths', join(workspace, 'ruff.json')]
      ]),
      { workspace, home },
      staging,
      'gradle'
    )
    expect(staged.settings['sonar.python.ruff.reportPaths']).toBe(
      '{workspace}/ruff.json'
    )
    expect(existsSync(join(staging, 'workspace/ruff.json'))).toBe(true)
  })

  it('keeps a single path whole, commas included', () => {
    const base = join(workspace, 'a,b')
    file(join(base, 'pom.xml'))
    const staged = stageAnalysis(
      new Map([['sonar.projectBaseDir', base]]),
      { workspace, home },
      staging,
      'maven'
    )
    expect(staged.settings['sonar.projectBaseDir']).toBe('{workspace}/a,b')
  })

  it('passes other settings unchanged, and rewrites the build directory without shipping it', () => {
    file(join(workspace, 'target/classes/App.class'))
    const staged = stageAnalysis(
      new Map([
        ['sonar.projectDescription', '../shared, the common code'],
        ['sonar.projectBuildDir', join(workspace, 'target')]
      ]),
      { workspace, home },
      staging,
      'maven'
    )
    expect(staged.settings).toEqual({
      'sonar.projectDescription': '../shared, the common code',
      'sonar.projectBuildDir': '{workspace}/target'
    })
    expect(staged.leftOut).toEqual([])
    expect(existsSync(join(staging, 'workspace'))).toBe(false)
  })

  it('trims list entries and drops empty ones, as the scanner does', () => {
    const staged = stageAnalysis(
      new Map([['sonar.sources', ' src , ,lib ']]),
      { workspace, home },
      staging,
      'maven'
    )
    expect(staged.settings['sonar.sources']).toBe('src,lib')
  })

  it('leaves patterns in paths into the checkout to the analysis', () => {
    file(join(workspace, 'src/a/index.ts'))
    const staged = stageAnalysis(
      new Map([['sonar.sources', 'src/*']]),
      { workspace, home },
      staging,
      'npm'
    )
    expect(staged.settings['sonar.sources']).toBe('src/*')
  })

  it('ships the file a link leads to, not the link', () => {
    file(join(workspace, 'reports/real.xml'))
    symlinkSync('real.xml', join(workspace, 'reports/jacoco.xml'))
    stageAnalysis(
      new Map([
        [
          'sonar.coverage.jacoco.xmlReportPaths',
          join(workspace, 'reports/jacoco.xml')
        ]
      ]),
      { workspace, home },
      staging,
      'maven'
    )
    const shipped = join(staging, 'workspace/reports/jacoco.xml')
    expect(lstatSync(shipped).isFile()).toBe(true)
    expect(readFileSync(shipped, 'utf8')).toBe('x')
  })

  it('drops paths outside the workspace and home with a warning', () => {
    const staged = stageAnalysis(
      new Map([['sonar.sources', '/etc/passwd']]),
      { workspace, home },
      staging,
      'maven'
    )
    expect(staged.settings['sonar.sources']).toBe('')
    expect(staged.leftOut.map((item) => item.text)).toEqual([
      'Dropped sonar.sources entry outside the workspace: /etc/passwd'
    ])
  })
})
