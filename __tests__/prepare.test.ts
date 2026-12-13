import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  chmodSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, parse, resolve, sep } from 'node:path'
import { runningAsRoot } from '../__fixtures__/platform.js'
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
  STAND_IN_SCRIPT
} from '../src/prepare.js'
import { typeInformation } from '../src/node-types.js'
import type { BuildTool } from '../src/build-tool.js'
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

describe('typeInformation', () => {
  const files = (directory: string): string[] =>
    typeInformation(directory, workspace).files.sort()

  it('finds the declarations in every node_modules, and the package.json files leading to them', () => {
    file(join(workspace, 'package.json'))
    file(join(workspace, 'src/types.d.ts'))
    file(join(workspace, 'node_modules/express/index.js'))
    const found = [
      file(join(workspace, 'node_modules/express/index.d.ts')),
      file(join(workspace, 'node_modules/express/package.json')),
      file(join(workspace, 'node_modules/a/node_modules/b/lib/x.d.mts')),
      file(join(workspace, 'packages/web/node_modules/c/index.d.cts'))
    ]
    expect(files(workspace)).toEqual(found.sort())
  })

  it('takes the tsconfig files projects extend, and nothing else of a package', () => {
    const tsconfig = file(
      join(workspace, 'node_modules/@tsconfig/node22/tsconfig.json')
    )
    file(join(workspace, 'node_modules/@tsconfig/node22/README.md'))
    expect(files(workspace)).toEqual([tsconfig])
  })

  it('takes the node_modules above the project up to the workspace, where workspaces install', () => {
    const project = join(workspace, 'packages/web')
    const own = file(join(project, 'node_modules/local/index.d.ts'))
    const hoisted = file(join(workspace, 'node_modules/express/index.d.ts'))
    file(join(root, 'node_modules/outside/index.d.ts'))
    expect(files(project)).toEqual([own, hoisted].sort())
  })

  it("records a workspace's links to its own packages, without following them", () => {
    file(join(workspace, 'packages/shared/src/index.ts'))
    mkdirSync(join(workspace, 'node_modules/@app'), { recursive: true })
    symlinkSync(
      '../../packages/shared',
      join(workspace, 'node_modules/@app/shared')
    )
    expect(typeInformation(workspace, workspace)).toEqual({
      files: [],
      links: [{ path: 'node_modules/@app/shared', target: 'packages/shared' }],
      outside: 0
    })
  })

  it("takes pnpm's store and the links leading into it", () => {
    const store = 'node_modules/.pnpm/express@5/node_modules'
    const declaration = file(join(workspace, store, 'express/index.d.ts'))
    symlinkSync(
      join(workspace, store, 'express'),
      join(workspace, 'node_modules/express')
    )
    expect(typeInformation(workspace, workspace)).toEqual({
      files: [declaration],
      links: [{ path: 'node_modules/express', target: `${store}/express` }],
      outside: 0
    })
  })

  it('records no link leading out of the workspace, to a file or nowhere', () => {
    file(join(home, 'elsewhere/index.d.ts'))
    file(join(workspace, 'node_modules/typescript/bin/tsc'))
    mkdirSync(join(workspace, 'node_modules/.bin'))
    symlinkSync(join(home, 'elsewhere'), join(workspace, 'node_modules/out'))
    symlinkSync(
      '../typescript/bin/tsc',
      join(workspace, 'node_modules/.bin/tsc')
    )
    symlinkSync('missing', join(workspace, 'node_modules/dangling'))
    const found = typeInformation(workspace, workspace)
    expect(found.links).toEqual([])
    // Only the directory outside counts as left out, not the file or the broken link.
    expect(found.outside).toBe(1)
  })

  it("takes a linked workspace package's own dependencies, which pnpm doesn't hoist", () => {
    const app = join(workspace, 'packages/app')
    mkdirSync(join(app, 'node_modules/@app'), { recursive: true })
    // Before the link: Windows makes a link to a missing target a file link.
    const zod = file(
      join(workspace, 'packages/shared/node_modules/zod/index.d.ts')
    )
    symlinkSync('../../../shared', join(app, 'node_modules/@app/shared'))
    expect(typeInformation(app, workspace)).toEqual({
      files: [zod],
      links: [
        {
          path: 'packages/app/node_modules/@app/shared',
          target: 'packages/shared'
        }
      ],
      outside: 0
    })
  })

  it("reads a workspace package's node_modules once, though a link also leads there", () => {
    file(join(workspace, 'packages/shared/package.json'))
    const zod = file(
      join(workspace, 'packages/shared/node_modules/zod/index.d.ts')
    )
    mkdirSync(join(workspace, 'node_modules/@app'), { recursive: true })
    symlinkSync(
      '../../packages/shared',
      join(workspace, 'node_modules/@app/shared')
    )
    // Not the package's own files: the analysis has them in its checkout.
    expect(typeInformation(workspace, workspace).files).toEqual([zod])
  })

  it("reads a package in pnpm's store once, through the store", () => {
    const store = 'node_modules/.pnpm/express@5/node_modules'
    const declaration = file(
      join(workspace, store, 'express/node_modules/qs/index.d.ts')
    )
    symlinkSync(
      join(workspace, store, 'express'),
      join(workspace, 'node_modules/express')
    )
    expect(typeInformation(workspace, workspace).files).toEqual([declaration])
  })

  it('records no link to the workspace itself', () => {
    mkdirSync(join(workspace, 'node_modules'))
    symlinkSync('..', join(workspace, 'node_modules/self'))
    expect(typeInformation(workspace, workspace)).toEqual({
      files: [],
      links: [],
      outside: 0
    })
  })

  it('skips .git', () => {
    file(join(workspace, '.git/modules/lib/node_modules/x/index.d.ts'))
    expect(files(workspace)).toEqual([])
  })

  it("stops at the file system's root when the workspace is the root", () => {
    const declaration = file(join(workspace, 'node_modules/x/index.d.ts'))
    expect(typeInformation(workspace, parse(workspace).root).files).toContain(
      declaration
    )
  })

  it.skipIf(runningAsRoot)('skips a directory it cannot read', () => {
    const locked = join(workspace, 'data')
    file(join(locked, 'x'))
    const found = file(join(workspace, 'node_modules/x/index.d.ts'))
    chmodSync(locked, 0o000)
    try {
      expect(files(workspace)).toEqual([found])
    } finally {
      chmodSync(locked, 0o755)
    }
  })

  it('are shipped with the settings, links in the manifest', () => {
    const declaration = file(join(workspace, 'node_modules/x/index.d.ts'))
    const links = [{ path: 'node_modules/y', target: 'packages/y' }]
    stageAnalysis(
      new Map([['sonar.projectBaseDir', workspace]]),
      { workspace, home },
      staging,
      'scanner',
      undefined,
      [declaration],
      links
    )
    expect(
      existsSync(join(staging, 'workspace/node_modules/x/index.d.ts'))
    ).toBe(true)
    expect(
      JSON.parse(readFileSync(join(staging, 'settings.json'), 'utf8')).links
    ).toEqual(links)
  })
})
