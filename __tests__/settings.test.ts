import { test } from '@fast-check/vitest'
import { describe, it, expect } from 'vitest'
import {
  byCodeUnit,
  filterSettings,
  isAllowed,
  isReportPattern,
  wildcardPattern,
  isCheckoutPath,
  isPathList,
  isShippedPath,
  isTypeInformation,
  moduleTree,
  REREAD_PATH
} from '../src/settings.js'
import * as fc from 'fast-check'
import { engineEntry, moduleSettings, trustedKeys } from './arbitraries.js'

const modulePrefixes = (settings: Map<string, string>): string[] =>
  moduleTree(settings).prefixes

const settings = new Map([
  ['sonar.modules', 'org.acme:parent-tests'],
  ['org.acme:parent-tests.sonar.modules', 'org.acme:bean-tests'],
  ['org.acme:parent-tests.org.acme:bean-tests.sonar.exclusions', '**/pojo/**'],
  ['org.acme:parent-tests.sonar.java.binaries', '/work/tests/target/classes'],
  ['sonar.projectName', 'acme'],
  ['sonar.host.url', 'https://evil.example.com'],
  ['sonar.token', 'secret'],
  ['org.acme:parent-tests.sonar.scanner.javaOpts', '-javaagent:/x.jar'],
  ['sonar.working.directory', '/'],
  ['sonar.nodejs.executable', '/tmp/evil'],
  ['sonar.region', 'us'],
  ['sonar.gradle.scanAll', 'true'],
  ['org.acme:parent-tests.sonar.sca.enabled', 'true'],
  ['org.acme:parent-tests.sonar.lang.patterns.py', '**/*.java'],
  ['env.GITHUB_TOKEN', 'ghs_secret'],
  ['java.home', '/usr/lib/jvm']
])

describe('byCodeUnit', () => {
  test.prop([fc.array(fc.string({ unit: 'binary' }))])(
    'sorts as .sort() does without a compare function',
    (strings) => {
      expect(strings.toSorted(byCodeUnit)).toEqual(strings.toSorted())
    }
  )

  // Sorting alone can't tell 0 from -1 for equal strings.
  it('returns -1, 0 or 1 like any compare function', () => {
    expect(byCodeUnit('a', 'b')).toBe(-1)
    expect(byCodeUnit('b', 'a')).toBe(1)
    expect(byCodeUnit('a', 'a')).toBe(0)
    // By code unit: capitals come first.
    expect(byCodeUnit('B', 'a')).toBe(-1)
  })
})

describe('moduleTree', () => {
  it('follows nested modules whose ids contain dots', () => {
    expect(modulePrefixes(settings)).toEqual([
      '',
      'org.acme:parent-tests.',
      'org.acme:parent-tests.org.acme:bean-tests.'
    ])
  })

  it.each([
    ['the same id twice', new Map([['sonar.modules', 'a,a']])],
    [
      'a nested module whose path is a sibling id',
      new Map([
        ['sonar.modules', 'a,a.b'],
        ['a.sonar.modules', 'b']
      ])
    ]
  ])('refuses %s, as the engine does', (_, tree) => {
    expect(() => modulePrefixes(tree)).toThrow(/Invalid module id/)
  })

  it('gives each key to the module the engine gives it to', () => {
    // a.b takes every a.b.* key before a, so a's module b.c gets none: no base, so it is refused later.
    const tree = moduleTree(
      new Map([
        ['sonar.modules', 'a,a.b'],
        ['a.sonar.modules', 'b.c'],
        ['a.b.c.sonar.projectBaseDir', '/work/checked']
      ])
    )
    expect(tree.prefixes).toEqual(['', 'a.b.', 'a.', 'a.b.c.'])
    expect(tree.split('a.b.c.sonar.projectBaseDir')).toEqual({
      prefix: 'a.b.',
      bareKey: 'c.sonar.projectBaseDir'
    })
    expect(tree.keyOf('a.b.c.', 'sonar.projectBaseDir')).toBeUndefined()
  })

  it('keeps ids that are prefixes of their siblings apart, like Tycho builds', () => {
    const tree = moduleTree(
      new Map([
        ['sonar.modules', 'X:core,X:core.tests'],
        ['X:core.sonar.sources', 'src'],
        ['X:core.tests.sonar.sources', 'test']
      ])
    )
    expect(tree.split('X:core.sonar.sources').prefix).toBe('X:core.')
    expect(tree.split('X:core.tests.sonar.sources').prefix).toBe(
      'X:core.tests.'
    )
  })

  it.each(['..', '.', 'up/..', 'C:\\x'])(
    'refuses the module id %s, which would leave its parent',
    (id) => {
      expect(() => modulePrefixes(new Map([['sonar.modules', id]]))).toThrow(
        /Invalid module id/
      )
    }
  )

  it.each(['sonar', 'sonar.sca', 'sonar.working'])(
    'refuses the module id %s, which would take settings from its parent',
    (id) => {
      expect(() => modulePrefixes(new Map([['sonar.modules', id]]))).toThrow(
        /Invalid module id/
      )
    }
  )

  it('trims the spaces around module ids, as the scanner does', () => {
    expect(modulePrefixes(new Map([['sonar.modules', 'a, b ']]))).toEqual([
      '',
      'b.',
      'a.'
    ])
  })
})

describe('moduleTree and the scanner', () => {
  it.each([
    'app,"sonar.sca"',
    '"sonar.working"',
    '\u0001sonar.sca',
    'app,\u3000sonar.sca',
    'app,\u00a0x'
  ])(
    'refuses the module list %j, which the scanner reads otherwise',
    (list) => {
      expect(() => modulePrefixes(new Map([['sonar.modules', list]]))).toThrow(
        /Invalid module id/
      )
    }
  )
})

describe('moduleTree on any artifact', () => {
  test.prop([moduleSettings], { numRuns: 1000 })(
    'lets no module take a setting the analysis sets on the project',
    (settings) => {
      let tree
      try {
        tree = moduleTree(settings)
      } catch (error) {
        // Refusing the artifact is the other safe outcome.
        if ((error as Error).message.startsWith('Invalid module id')) return
        throw error
      }
      for (const prefix of tree.prefixes) {
        // Stricter than the engine, where only the project's own modules take its keys.
        for (const key of trustedKeys)
          expect(prefix !== '' && key.startsWith(prefix)).toBe(false)
        // The engine splits lists as CSV and trims ids its own way (see arbitraries.ts): with no
        // quotes, it must read the same ids.
        const list = settings.get(tree.keyOf(prefix, 'sonar.modules') ?? '')
        expect(list ?? '').not.toContain('"')
        for (const module of (list ?? '').split(','))
          expect(module.trim()).toBe(engineEntry(module) ?? '')
      }
    }
  )
})

describe('moduleTree.split', () => {
  it('strips the prefix of the module the key belongs to', () => {
    expect(
      moduleTree(settings).split(
        'org.acme:parent-tests.org.acme:bean-tests.sonar.exclusions'
      )
    ).toEqual({
      prefix: 'org.acme:parent-tests.org.acme:bean-tests.',
      bareKey: 'sonar.exclusions'
    })
  })
})

describe('isReportPattern', () => {
  const key = 'sonar.python.xunit.reportPath'

  it.each(['reports/*.xml', '**/result-?.xml', 'a..b/*.xml'])(
    'takes the pattern %s',
    (value) => {
      expect(isReportPattern(key, value)).toBe(true)
    }
  )

  it.each([
    'reports/a.xml',
    '/reports/*.xml',
    String.raw`\reports\*.xml`,
    'C:/reports/*.xml',
    'c:*.xml',
    '../*.xml',
    'a/../../*.xml',
    String.raw`a\..\..\*.xml`
  ])('refuses %s', (value) => {
    expect(isReportPattern(key, value)).toBe(false)
  })

  it('takes no pattern for another setting', () => {
    expect(isReportPattern('sonar.jacoco.reportPath', '*.xml')).toBe(false)
  })
})

describe('wildcardPattern', () => {
  // As Sonar's WildcardPattern reads them (plugin API, engine 13.7).
  it.each([
    ['**/*.xml', 'a.xml'],
    ['**/*.xml', 'a/b/c.xml'],
    ['*.xml', 'a.xml'],
    ['reports/**', 'reports/a/b.xml'],
    ['**.xml', 'a/b.xml'],
    ['a?.xml', 'ab.xml'],
    ['?', '😀'],
    [String.raw`\reports\*.xml`, 'reports/a.xml'],
    ['/reports/*.xml', 'reports/a.xml'],
    ['{a,b}/*.xml', '{a,b}/c.xml'],
    ['a+b(c)[d]^$|/*', 'a+b(c)[d]^$|/e'],
    ['.tox/*.xml', '.tox/a.xml']
  ])('matches %s against %s', (pattern, path) => {
    expect(wildcardPattern(pattern).test(path)).toBe(true)
  })

  it.each([
    ['*.xml', 'a/b.xml'],
    ['a*.xml', 'a/b.xml'],
    ['a*.xml', 'b.xml'],
    ['a?.xml', 'a/.xml'],
    ['{a,b}/*.xml', 'a/c.xml'],
    ['.tox/*.xml', 'xtox/a.xml'],
    ['reports/*.xml', 'other/reports/a.xml'],
    ['**', 'a\u0085b'],
    ['../*', 'a'],
    ['?', 'ab']
  ])('does not match %s against %s', (pattern, path) => {
    expect(wildcardPattern(pattern).test(path)).toBe(false)
  })
})

describe('isAllowed', () => {
  it.each([
    'sonar.coverageReportPaths',
    'sonar.python.ruff.reportPaths',
    'sonar.cs.opencover.reportsPaths',
    'sonar.php.tests.reportPath',
    'sonar.cloudformation.file.identifier',
    'sonar.terraform.activate',
    'sonar.go.exclusions',
    'sonar.test.exclusions',
    'sonar.inclusions',
    'sonar.test.inclusions',
    'sonar.typescript.tsconfigPaths',
    'sonar.python.version',
    'sonar.android.minsdkversion.min',
    'sonar.java.useJdkReleaseOption',
    'sonar.cobol.dialect',
    'sonar.cobol.copy.directories',
    'sonar.cobol.compilationConstants.1.value',
    'sonar.pli.includeDdname.SYSLIB.path',
    'sonar.pli.includeDdname.SYSLIB.suffix',
    'sonar.rpg.leftMarginWidth',
    'sonar.docker.file.patterns',
    'sonar.python.file.suffixes',
    'sonar.cobol.file.suffixes',
    'sonar.filesize.limit',
    'sonar.cpd.py.minimumTokens',
    'sonar.cpd.java.minimumLines',
    'sonar.cobol.compilationConstants.12.name',
    'sonar.issue.ignore.multicriteria',
    'sonar.issue.enforce.multicriteria.1.ruleKey',
    'sonar.links.homepage'
  ])('allows %s', (key) => {
    expect(isAllowed(key)).toBe(true)
  })

  it.each([
    'sonar.sca.exclusions',
    'sonar.scanner.excludeHiddenFiles',
    'sonar.scm.exclusions.disabled',
    'sonar.featureflag.anything.activate',
    'sonar.plsql.jdbc.driver.path',
    'sonar.nodejs.executable',
    'sonar.cfamily.compile-commands',
    'sonar.rust.cargo.manifestPaths',
    'sonar.javascript.node.maxspace',
    // Only the Sonar workflow decides which languages run.
    'sonar.lang.patterns.java',
    'sonar.lang.patterns.py.file.suffixes',
    // A DD name with a dot is not one the path checks recognise.
    'sonar.pli.includeDdname.a.b.path',
    'sonar.cpd.a.b.minimumTokens',
    'env.COVERAGE_REPORTPATHS',
    // Allowed names with something before or after them are other settings.
    'sonar.coverageReportPaths.x',
    'sonar.pli.includeDdname.SYSLIB.pathx',
    'sonar.x.sonar.pli.includeDdname.SYSLIB.path',
    'sonar.pli.includeDdname.SYSLIB.suffixx',
    'sonar.x.sonar.pli.includeDdname.SYSLIB.suffix',
    'sonar.cpd.java.minimumTokensx',
    'sonar.x.sonar.cpd.java.minimumTokens',
    'sonar.cobol.compilationConstants.1.valuex',
    'sonar.x.sonar.cobol.compilationConstants.1.value'
  ])('refuses %s', (key) => {
    expect(isAllowed(key)).toBe(false)
  })

  it('ships reports by their name', () => {
    expect(isShippedPath('sonar.kotlin.detekt.reportPaths')).toBe(true)
    expect(isShippedPath('sonar.java.binaries')).toBe(true)
    expect(isShippedPath('sonar.sources')).toBe(false)
  })

  // Every path setting outside COBOL and PL/I by name: losing one breaks the analysis of pull requests
  // from forks.
  it.each([
    ['sonar.binaries', true, true],
    ['sonar.libraries', true, true],
    ['sonar.java.binaries', true, true],
    ['sonar.java.libraries', true, true],
    ['sonar.java.test.binaries', true, true],
    ['sonar.java.test.libraries', true, true],
    ['sonar.groovy.binaries', true, true],
    ['sonar.sources', false, true],
    ['sonar.tests', false, true],
    ['sonar.projectBaseDir', false, false],
    ['sonar.kotlin.gradleProjectRoot', false, false],
    ['sonar.typescript.tsconfigPaths', false, true],
    ['sonar.typescript.tsconfigPath', false, false],
    ['sonar.dre.mulesoft.muleArtifactPath', false, false]
  ])('carries %s, shipped: %s, read as a list: %s', (key, shipped, list) => {
    expect(isAllowed(key)).toBe(true)
    expect(isShippedPath(key)).toBe(shipped)
    expect(isCheckoutPath(key)).toBe(!shipped)
    expect(isPathList(key)).toBe(list)
  })

  // As the plugins read them: getStringArray for the lists, get for the CSV catalog's directory.
  it.each([
    ['sonar.cobol.copy.directories', true],
    ['sonar.cobol.db2include.directories', true],
    ['sonar.cobol.acucobol.preprocessor.directives.directories', true],
    ['sonar.pli.includeDdname.SYSLIB.path', true],
    ['sonar.cobol.sql.catalog.csv.path', false]
  ])('checks %s as a path in the checkout, read as a list: %s', (key, list) => {
    expect(isCheckoutPath(key)).toBe(true)
    expect(isPathList(key)).toBe(list)
  })

  it('reads a setting as a list when its name ends in Paths, and only then', () => {
    expect(isPathList('sonar.typescript.tsconfigPaths')).toBe(true)
    expect(isPathList('sonar.typescript.tsconfigPathsx')).toBe(false)
  })
})

describe('isTypeInformation', () => {
  it.each([
    'package.json',
    'index.d.ts',
    'index.d.mts',
    'index.d.cts',
    'tsconfig.json',
    'tsconfig.base.json'
  ])('takes %s', (name) => {
    expect(isTypeInformation(name)).toBe(true)
  })

  it.each(['index.ts', 'index.d.ts.x', 'tsconfig.json.x', 'x-tsconfig.json'])(
    'refuses %s',
    (name) => {
      expect(isTypeInformation(name)).toBe(false)
    }
  )
})

describe('REREAD_PATH', () => {
  it('finds quotes, control characters and spaces at either end, and nothing else', () => {
    for (const path of ['"a"', 'a\tb', ' a', 'a '])
      expect(REREAD_PATH.test(path)).toBe(true)
    expect(REREAD_PATH.test('my reports/a b.xml')).toBe(false)
  })
})

describe('filterSettings', () => {
  const { kept, dropped, replaced, ignored } = filterSettings(settings)

  it('keeps analysis settings at every module level', () => {
    expect([...kept.keys()]).toEqual([
      'sonar.modules',
      'org.acme:parent-tests.sonar.modules',
      'org.acme:parent-tests.org.acme:bean-tests.sonar.exclusions',
      'org.acme:parent-tests.sonar.java.binaries',
      'sonar.projectName'
    ])
  })

  it('tells the settings the fork path leaves out, in modules too', () => {
    expect(dropped).toEqual([
      'sonar.nodejs.executable',
      'sonar.region',
      'org.acme:parent-tests.sonar.sca.enabled',
      'org.acme:parent-tests.sonar.lang.patterns.py'
    ])
  })

  it('sets apart those the analysis sets itself', () => {
    expect(replaced).toEqual([
      'sonar.host.url',
      'sonar.token',
      'org.acme:parent-tests.sonar.scanner.javaOpts',
      'sonar.working.directory',
      'sonar.gradle.scanAll'
    ])
  })

  it('sets apart environment and JVM properties', () => {
    expect(ignored).toEqual(['env.GITHUB_TOKEN', 'java.home'])
  })
})
