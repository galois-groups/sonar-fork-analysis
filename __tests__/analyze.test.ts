import { test } from '@fast-check/vitest'
import { describe, it, expect, beforeAll } from 'vitest'
import {
  lstatSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync
} from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import * as fc from 'fast-check'
import { identitiesUnder, landsOn } from '../__fixtures__/identity.js'
import { windows } from '../__fixtures__/platform.js'
import {
  texts,
  workspace,
  home,
  artifact,
  outside,
  file,
  withFreshDirectories,
  climbOut
} from '../__fixtures__/directories.js'
import {
  formatProperties,
  readManifest,
  resolveSettings,
  trustedProperties
} from '../src/analyze.js'
import { parseProperties } from '../src/properties.js'
import { NO_FILE } from '../src/languages.js'
import {
  isWithin,
  recreateLinks as recreate,
  unpackWorkspace as unpack
} from '../src/unpack.js'
import { settingText, settingsWithoutPlaceholders } from './arbitraries.js'

describe('resolveSettings', () => {
  withFreshDirectories()

  it('maps placeholders onto the workspace and the private home', () => {
    file(join(workspace, 'app/src/main/java/App.java'))
    const resolved = resolveSettings(
      {
        'sonar.projectBaseDir': '{workspace}/app',
        'sonar.sources': '{workspace}/app/src/main/java',
        'sonar.java.binaries': '{workspace}/app/target/classes',
        'sonar.java.libraries': '{home}/.m2/junit.jar',
        'sonar.java.source': '21'
      },
      workspace,
      home,
      artifact
    )
    expect(Object.fromEntries(resolved.properties)).toEqual({
      'sonar.projectBaseDir': join(workspace, 'app'),
      'sonar.sources': join(workspace, 'app/src/main/java'),
      'sonar.java.binaries': join(workspace, 'app/target/classes'),
      'sonar.java.libraries': join(home, '.m2/junit.jar'),
      'sonar.java.source': '21'
    })
    expect(resolved.sourceRoots).toEqual([join(workspace, 'app/src/main/java')])
  })

  it("passes on the pattern of Python's test reports and lists the files it names", () => {
    const key = 'sonar.python.xunit.reportPath'
    mkdirSync(join(workspace, 'app'))
    const shipped = join(artifact, 'workspace')
    for (const path of ['app/reports/1.xml', 'app/reports/2.xml', 'app/a.py'])
      file(join(shipped, path))
    file(join(shipped, 'reports/3.xml'))
    const resolved = resolveSettings(
      {
        'sonar.modules': 'app',
        'app.sonar.projectBaseDir': '{workspace}/app',
        [`app.${key}`]: 'reports/*.xml'
      },
      workspace,
      home,
      shipped
    )
    expect(resolved.properties.get(`app.${key}`)).toBe('reports/*.xml')
    expect(resolved.reports.toSorted()).toEqual([
      join(workspace, 'app/reports/1.xml'),
      join(workspace, 'app/reports/2.xml')
    ])
    expect(resolved.leftOut).toEqual([])
  })

  it("matches a pattern against the module's shipped files as Sonar does, not as Node's glob", () => {
    const key = 'sonar.python.xunit.reportPath'
    const shipped = join(artifact, 'workspace')
    file(join(artifact, 'settings.json'))
    file(join(shipped, 'x/a.xml'))
    file(join(shipped, '{..,x}/b.xml'))
    const reportsOf = (pattern: string): string[] =>
      resolveSettings({ [key]: pattern }, workspace, home, shipped).reports
    expect(reportsOf('{..,x}/*')).toEqual([join(workspace, '{..,x}/b.xml')])
    expect(reportsOf(String.raw`x\*`)).toEqual([join(workspace, 'x/a.xml')])
    expect(reportsOf('../*')).toEqual([])
  })

  it('lists no reports for a pattern when the artifact ships no files', () => {
    const key = 'sonar.python.xunit.reportPath'
    file(join(workspace, 'reports/1.xml'))
    const resolved = resolveSettings(
      { [key]: 'reports/*.xml' },
      workspace,
      home,
      join(artifact, 'workspace')
    )
    expect(resolved.properties.get(key)).toBe('reports/*.xml')
    expect(resolved.reports).toEqual([])
  })

  it('lists the report files where they land in the checkout', () => {
    const resolved = resolveSettings(
      {
        'sonar.sources': '.',
        'sonar.javascript.lcov.reportPaths': 'coverage/lcov.info'
      },
      workspace,
      home,
      artifact
    )
    expect(resolved.reports).toEqual([
      join(realpathSync.native(workspace), 'coverage/lcov.info')
    ])
  })

  it('takes a list too long to spread onto the stack', () => {
    const resolved = resolveSettings(
      {
        'sonar.sources': '.',
        'sonar.javascript.lcov.reportPaths': Array(200_000).fill('a').join(',')
      },
      workspace,
      home,
      artifact
    )
    expect(resolved.reports).toHaveLength(200_000)
  })

  it('drops settings the analysis decides itself', () => {
    const resolved = resolveSettings(
      {
        'sonar.sca.enabled': 'true',
        'sonar.sca.mavenOptions': '-Dexec=evil',
        'sonar.host.url': 'https://evil.example.com',
        'sonar.scanner.javaOpts': '-javaagent:x.jar',
        'sonar.projectKey': 'someone-else'
      },
      workspace,
      home,
      artifact
    )
    expect(resolved.properties.size).toBe(0)
    expect(texts(resolved.leftOut)).toEqual([
      'Dropped settings a build never ships: sonar.sca.enabled, sonar.sca.mavenOptions, sonar.host.url, sonar.scanner.javaOpts, sonar.projectKey'
    ])
  })

  it('leaves patterns to the build, which ships what they match', () => {
    const resolved = resolveSettings(
      {
        'sonar.coverage.jacoco.xmlReportPaths':
          '**/jacoco.xml,{workspace}/target/jacoco.xml'
      },
      workspace,
      home,
      artifact
    )
    expect(
      resolved.properties.get('sonar.coverage.jacoco.xmlReportPaths')
    ).toBe(join(workspace, 'target/jacoco.xml'))
    expect(texts(resolved.leftOut)).toEqual([
      'Dropped sonar.coverage.jacoco.xmlReportPaths entry: **/jacoco.xml'
    ])
  })

  it.skipIf(windows)(
    'refuses patterns behind placeholders and in checkout paths',
    () => {
      mkdirSync(join(workspace, '**'))
      file(join(workspace, '**/tsconfig.json'))
      const resolved = resolveSettings(
        {
          'sonar.javascript.lcov.reportPaths':
            '{workspace}/**/lcov.info,{home}/*.info',
          'sonar.typescript.tsconfigPaths': '**/tsconfig.json'
        },
        workspace,
        home,
        artifact
      )
      expect(resolved.properties.get('sonar.javascript.lcov.reportPaths')).toBe(
        ''
      )
      expect(resolved.properties.get('sonar.typescript.tsconfigPaths')).toBe('')
      expect(texts(resolved.leftOut)).toHaveLength(3)
    }
  )

  it.skipIf(windows)(
    'refuses a base directory the scanner would read as a pattern',
    () => {
      mkdirSync(join(workspace, '**'))
      expect(() =>
        resolveSettings(
          {
            'sonar.projectBaseDir': '{workspace}/**',
            'sonar.coverage.jacoco.xmlReportPaths': 'jacoco.xml'
          },
          workspace,
          home,
          artifact
        )
      ).toThrow('no base directory in the checkout')
    }
  )

  it('refuses a base directory inside .git, also through a link', () => {
    mkdirSync(join(workspace, '.git/hooks'), { recursive: true })
    symlinkSync('.git', join(workspace, 'git'))
    for (const base of ['{workspace}/.git/hooks', '{workspace}/git/hooks'])
      expect(() =>
        resolveSettings(
          { 'sonar.modules': 'm', 'm.sonar.projectBaseDir': base },
          workspace,
          home,
          artifact
        )
      ).toThrow('gives module m no base directory in the checkout')
  })

  it('names the project when it has no base directory', () => {
    expect(() =>
      resolveSettings(
        { 'sonar.projectBaseDir': '{workspace}/missing' },
        workspace,
        home,
        artifact
      )
    ).toThrow(
      'The artifact gives the project no base directory in the checkout'
    )
  })

  // The build writes every absolute path as {workspace}/… or {home}/…, so anything else was added.
  it('drops other placeholders and absolute paths, even into the workspace', () => {
    file(join(workspace, 'lib.jar'))
    const absolute = join(workspace, 'lib.jar')
    const resolved = resolveSettings(
      { 'sonar.java.libraries': `{nothing}/lib.jar,${absolute}` },
      workspace,
      home,
      artifact
    )
    expect(resolved.properties.get('sonar.java.libraries')).toBe('')
    expect(texts(resolved.leftOut)).toEqual([
      'Dropped sonar.java.libraries entry: {nothing}/lib.jar',
      `Dropped sonar.java.libraries entry: ${absolute}`
    ])
  })

  it('drops paths escaping the workspace or home', () => {
    const resolved = resolveSettings(
      {
        'sonar.java.binaries':
          '{workspace}/../outside,{home}/../../etc,/etc/passwd,../up'
      },
      workspace,
      home,
      artifact
    )
    expect(resolved.properties.get('sonar.java.binaries')).toBe('')
    expect(texts(resolved.leftOut)).toHaveLength(4)
  })

  it.skipIf(windows)(
    'drops paths through a link that climbs out of the checkout',
    () => {
      climbOut()
      const resolved = resolveSettings(
        { 'sonar.java.binaries': '{workspace}/a/leak' },
        workspace,
        home,
        artifact
      )
      expect(resolved.properties.get('sonar.java.binaries')).toBe('')
      expect(texts(resolved.leftOut)).toHaveLength(1)
    }
  )

  it('drops paths that would appear behind a link out of the checkout', () => {
    symlinkSync(outside, join(workspace, 'out'))
    const resolved = resolveSettings(
      { 'sonar.java.binaries': '{workspace}/out/classes' },
      workspace,
      home,
      artifact
    )
    expect(resolved.properties.get('sonar.java.binaries')).toBe('')
    expect(texts(resolved.leftOut)).toHaveLength(1)
  })

  it('accepts build directories that only appear when unpacking', () => {
    const resolved = resolveSettings(
      {
        'sonar.sources': '',
        'sonar.projectBuildDir': '{workspace}/target',
        'sonar.java.binaries': '{workspace}/target/classes'
      },
      workspace,
      home,
      artifact
    )
    expect(resolved.properties.get('sonar.projectBuildDir')).toBe(
      join(workspace, 'target')
    )
    expect(texts(resolved.leftOut)).toEqual([])
    expect(resolved.sourceRoots).toEqual([])
  })

  it('keeps build directories inside the workspace', () => {
    const resolved = resolveSettings(
      { 'sonar.projectBuildDir': '{home}/target' },
      workspace,
      home,
      artifact
    )
    expect(resolved.properties.get('sonar.projectBuildDir')).toBe('')
  })

  it('resolves relative entries against their module', () => {
    file(join(workspace, 'app/src/App.java'))
    const resolved = resolveSettings(
      {
        'sonar.modules': 'app',
        'app.sonar.projectBaseDir': '{workspace}/app',
        'app.sonar.sources': 'src',
        'app.sonar.java.binaries': 'target/classes'
      },
      workspace,
      home,
      artifact
    )
    expect(resolved.properties.get('app.sonar.sources')).toBe(
      join(workspace, 'app/src')
    )
    expect(resolved.properties.get('app.sonar.java.binaries')).toBe(
      join(workspace, 'app/target/classes')
    )
  })

  it('refuses a module without a base directory in the checkout', () => {
    // The scanner would place it under its parent by id.
    expect(() =>
      resolveSettings(
        { 'sonar.modules': 'app', 'app.sonar.sources': 'src' },
        workspace,
        home,
        artifact
      )
    ).toThrow(/module app no base directory/)
    expect(() =>
      resolveSettings(
        {
          'sonar.modules': 'app',
          'app.sonar.projectBaseDir': '{home}'
        },
        workspace,
        home,
        artifact
      )
    ).toThrow(/module app no base directory/)
  })

  it('refuses a module whose base goes to another module, as the engine assigns keys', () => {
    // a.b takes every a.b.* key before a does, so a's module b.c gets no base: the engine would
    // place it at a/b.c, unchecked.
    mkdirSync(join(workspace, 'a'))
    mkdirSync(join(workspace, 'ab'))
    mkdirSync(join(workspace, 'checked'))
    expect(() =>
      resolveSettings(
        {
          'sonar.modules': 'a,a.b',
          'a.sonar.modules': 'b.c',
          'a.sonar.projectBaseDir': '{workspace}/a',
          'a.b.sonar.projectBaseDir': '{workspace}/ab',
          'a.b.c.sonar.projectBaseDir': '{workspace}/checked'
        },
        workspace,
        home,
        artifact
      )
    ).toThrow(/module a\.b\.c no base directory/)
  })

  it('drops settings holding half of a character', () => {
    // Java reads a\ud800b as a?b, which the checkout could hold as a link.
    const resolved = resolveSettings(
      {
        'sonar.java.binaries': '{workspace}/a\ud800b',
        'sonar.exclusions\udfff': 'x',
        'sonar.java.source': '21'
      },
      workspace,
      home,
      artifact
    )
    expect([...resolved.properties.keys()]).toEqual(['sonar.java.source'])
    expect(texts(resolved.leftOut)).toHaveLength(2)
  })

  it('follows links in the checkout before accepting a path', () => {
    file(join(workspace, 'gen/.keep'))
    symlinkSync(outside, join(workspace, 'leak'))
    symlinkSync(join(workspace, 'gen'), join(workspace, 'alias'))
    const resolved = resolveSettings(
      { 'sonar.sources': '{workspace}/leak,{workspace}/alias' },
      workspace,
      home,
      artifact
    )
    expect(resolved.properties.get('sonar.sources')).toBe(
      join(workspace, 'alias')
    )
    // Protected where the files really are, so nothing can be unpacked into gen/ either.
    expect(resolved.sourceRoots).toEqual([join(workspace, 'gen')])
  })

  it('protects the whole module when it names no sources', () => {
    expect(resolveSettings({}, workspace, home, artifact).sourceRoots).toEqual([
      workspace
    ])
  })

  it('protects the tests as well as the sources, and keeps lists as lists', () => {
    for (const directory of ['src', 'lib', 'test'])
      mkdirSync(join(workspace, directory))
    const resolved = resolveSettings(
      { 'sonar.sources': 'src,lib', 'sonar.tests': 'test' },
      workspace,
      home,
      artifact
    )
    expect(resolved.properties.get('sonar.sources')).toBe(
      `${join(workspace, 'src')},${join(workspace, 'lib')}`
    )
    expect(resolved.sourceRoots).toEqual([
      join(workspace, 'src'),
      join(workspace, 'lib'),
      join(workspace, 'test')
    ])
  })

  it('drops values the scanner would expand, e.g. into the Sonar token', () => {
    file(join(workspace, 'src/App.java'))
    const resolved = resolveSettings(
      {
        'sonar.sources': '{workspace}/src',
        'sonar.projectDescription': '${env.SONAR_TOKEN}',
        'sonar.exclusions': '**/${sonar.login}/**',
        'sonar.links.homepage': 'https://x.example/${env.HOME}',
        'sonar.projectVersion': 'costs $5 {or more}'
      },
      workspace,
      home,
      artifact
    )
    expect(Object.fromEntries(resolved.properties)).toEqual({
      'sonar.sources': join(workspace, 'src'),
      'sonar.projectVersion': 'costs $5 {or more}'
    })
    expect(texts(resolved.leftOut)).toHaveLength(3)
  })

  it('reads the module tree only after dropping placeholders', () => {
    // Otherwise b's keys would pass the allowlist as a module's and be written unchecked.
    const resolved = resolveSettings(
      { 'sonar.modules': 'b,${env.SONAR_TOKEN}', 'b.sonar.sources': '/etc' },
      workspace,
      home,
      artifact
    )
    expect(resolved.properties.has('b.sonar.sources')).toBe(false)
  })

  it('drops a placeholder before reading modules from it', () => {
    const resolved = resolveSettings(
      { 'sonar.modules': '${env.SONAR_TOKEN}' },
      workspace,
      home,
      artifact
    )
    expect(resolved.properties.has('sonar.modules')).toBe(false)
  })

  it('only accepts sources the checkout already has', () => {
    file(join(workspace, 'src/App.java'))
    const resolved = resolveSettings(
      { 'sonar.sources': '{workspace}/src,{workspace}/target/evil' },
      workspace,
      home,
      artifact
    )
    expect(resolved.properties.get('sonar.sources')).toBe(
      join(workspace, 'src')
    )
    expect(resolved.sourceRoots).toEqual([join(workspace, 'src')])
  })
})

describe('readManifest', () => {
  withFreshDirectories()

  const read = (manifest: unknown) =>
    readManifest(JSON.stringify(manifest), 'the artifact')

  it('takes text settings and leaves links and the pull request to their own checks', () => {
    expect(
      read({ format: 1, settings: { 'sonar.sources': 'src' }, links: 'x' })
    ).toEqual({
      settings: { 'sonar.sources': 'src' },
      links: 'x',
      pullRequest: undefined
    })
  })

  it('refuses another format or no object at all', () => {
    for (const manifest of [{ format: 2, settings: {} }, null, [], 'text'])
      expect(() => read(manifest)).toThrow(
        'the artifact was prepared by an incompatible version of this action'
      )
  })

  it('refuses settings that are not all text', () => {
    for (const settings of [
      null,
      ['sonar.sources'],
      { 'sonar.sources': ['src'] },
      { 'sonar.sources': 1 }
    ])
      expect(() => read({ format: 1, settings })).toThrow(
        'the artifact holds settings that are not all text'
      )
  })
})

describe('resolveSettings and the scanner', () => {
  withFreshDirectories()

  it.skipIf(windows)('refuses paths the scanner would read as others', () => {
    mkdirSync(join(workspace, 'x '))
    symlinkSync(outside, join(workspace, 'x'))
    mkdirSync(join(workspace, 'a\r'))
    const resolved = resolveSettings(
      {
        'sonar.sources': '{workspace}/x ',
        'sonar.java.binaries': '{workspace}/a\r,{workspace}/"b"',
        'sonar.tests': '{workspace}/x\u3000'
      },
      workspace,
      home,
      artifact
    )
    expect(resolved.properties.get('sonar.sources')).toBe('')
    expect(resolved.properties.get('sonar.java.binaries')).toBe('')
    expect(resolved.properties.get('sonar.tests')).toBe('')
    expect(texts(resolved.leftOut)).toHaveLength(4)
  })

  it.skipIf(windows)('reads single paths whole, commas included', () => {
    // The scanner reads <workspace>/a,<workspace>/b as one path: here, through the link a, to outside.
    mkdirSync(join(workspace, 'a'))
    mkdirSync(join(workspace, 'b'))
    mkdirSync(join(workspace, `a,${workspace}`), { recursive: true })
    symlinkSync(outside, join(workspace, `a,${workspace}`, 'b'))
    const both = '{workspace}/a,{workspace}/b'
    const resolved = resolveSettings(
      { 'sonar.projectBuildDir': both, 'sonar.jacoco.reportPath': both },
      workspace,
      home,
      artifact
    )
    expect(resolved.properties.has('sonar.projectBuildDir')).toBe(false)
    expect(resolved.properties.has('sonar.jacoco.reportPath')).toBe(false)
    expect(() =>
      resolveSettings(
        { 'sonar.projectBaseDir': both },
        workspace,
        home,
        artifact
      )
    ).toThrow('no base directory in the checkout')
  })

  it('refuses a pattern the scanner would read as another', () => {
    const key = 'sonar.python.xunit.reportPath'
    for (const pattern of [' *.xml', '*.xml\u3000', '"*.xml"', '*.xml\r']) {
      const resolved = resolveSettings(
        { [key]: pattern },
        workspace,
        home,
        artifact
      )
      expect(resolved.properties.get(key)).toBe('')
      expect(texts(resolved.leftOut)).toHaveLength(1)
    }
  })

  it('refuses such a base directory', () => {
    mkdirSync(join(workspace, 'x '))
    symlinkSync(outside, join(workspace, 'x'))
    expect(() =>
      resolveSettings(
        { 'sonar.projectBaseDir': '{workspace}/x ' },
        workspace,
        home,
        artifact
      )
    ).toThrow('no base directory in the checkout')
  })
})

describe('resolveSettings on any artifact', () => {
  withFreshDirectories(true)

  const segment = fc.constantFrom(
    '..',
    '.',
    '',
    'a',
    'b',
    'out',
    'secret',
    'up',
    'leak',
    'outside',
    'a\ud800',
    'x',
    'x ',
    ' ',
    'a\r',
    '"',
    '\u3000',
    '\u00a0',
    '*',
    '**',
    '?',
    '~'
  )
  const relativePath = fc
    .array(segment, { maxLength: 5 })
    .map((segments) => segments.join('/'))
  const entry = fc.oneof(
    relativePath,
    relativePath.map((path) => `{workspace}/${path}`),
    relativePath.map((path) => `{home}/${path}`),
    relativePath.map((path) => `/${path}`),
    fc.constantFrom(
      '{workspace}',
      '{home}',
      '{other}/a',
      '{workspace}/a/leak',
      '{workspace}/a/leak/secret'
    )
  )
  // How the scanner reads each kind of setting, written out here rather than taken from the code:
  // lists or single paths, and whether the private home may hold what they point to.
  const kinds: Partial<
    Record<string, { list: boolean; home: boolean; pattern?: boolean }>
  > = {
    'sonar.python.xunit.reportPath': { list: false, home: true, pattern: true },
    'sonar.java.binaries': { list: true, home: true },
    'sonar.coverageReportPaths': { list: true, home: true },
    'sonar.jacoco.reportPath': { list: false, home: true },
    'sonar.sources': { list: true, home: false },
    'sonar.projectBuildDir': { list: false, home: false },
    'sonar.kotlin.gradleProjectRoot': { list: false, home: false },
    'sonar.projectBaseDir': { list: false, home: false },
    'sonar.cobol.copy.directories': { list: true, home: false },
    'sonar.cobol.sql.catalog.csv.path': { list: false, home: false },
    'sonar.pli.includeDdname.SYSLIB.path': { list: true, home: false }
  }
  const artifact = fc
    .record({
      key: fc.constantFrom(...Object.keys(kinds)),
      entries: fc.array(entry, { maxLength: 4 }),
      module: fc.option(fc.array(entry, { minLength: 1, maxLength: 2 }))
    })
    .map(({ key, entries, module }): Record<string, string> =>
      module === null
        ? { [key]: entries.join(',') }
        : {
            'sonar.modules': 'm',
            'm.sonar.projectBaseDir': module.join(','),
            [`m.${key}`]: entries.join(',')
          }
    )

  // Every way the scanner might read a path: as written, trimmed by the CLI (up to a space), trimmed
  // by the engine's list parser (Unicode spaces too), with that parser's \r read as \n, and with
  // half a character pair read as '?' by Java.
  const readings = (path: string): string[] => {
    // eslint-disable-next-line no-control-regex -- control characters are what it trims
    const ends = /^[\s\0-\x08\x0e-\x1f]+|[\s\0-\x08\x0e-\x1f]+$/g
    const trimmed = path.replace(ends, '')
    return [path, trimmed, trimmed.replace(/\r/g, '\n')].flatMap((read) => [
      read,
      read.replace(/\p{Cs}/gu, '?')
    ])
  }

  let inCheckout: Set<string>
  const within = (path: string, root: string): boolean =>
    path === root || path.startsWith(root + sep)

  beforeAll(() => {
    // Links the checkout could hold, to a file the analysis must never read.
    file(join(outside, 'secret'))
    symlinkSync(outside, join(workspace, 'out'))
    // a/leak climbs out through a/up, except on Windows, which leads it to the decoy a/outside.
    climbOut()
    mkdirSync(join(workspace, 'b'))
    // Names the scanner reads as the links next to them: trimmed, and \r as \n.
    mkdirSync(join(workspace, 'x '))
    symlinkSync(outside, join(workspace, 'x'))
    // Names Windows refuses.
    if (process.platform !== 'win32') {
      mkdirSync(join(workspace, 'a\r'))
      symlinkSync(outside, join(workspace, 'a\n'))
      // Where Java reads half a character pair as '?'.
      symlinkSync(outside, join(workspace, 'a?'))
    }
    // The analysis creates the private home only after resolving, when it unpacks the artifact.
    rmSync(home, { recursive: true })
    inCheckout = identitiesUnder(workspace)
  })

  test.prop([artifact], { numRuns: 1000 })(
    'never lets a path out of the workspace or the private home',
    (settings) => {
      let resolved
      try {
        resolved = resolveSettings(
          settings,
          workspace,
          home,
          join(outside, 'none')
        )
      } catch (error) {
        // Refusing the artifact is the other safe outcome.
        if ((error as Error).message.includes('no base directory')) return
        throw error
      }
      for (const [key, value] of resolved.properties) {
        const kind = kinds[key.replace(/^m\./, '')]
        if (!kind) continue
        // Python's analyzer matches a pattern against the paths inside the module's directory.
        if (kind.pattern && /[*?]/.test(value)) {
          expect(isAbsolute(value)).toBe(false)
          expect(value.split('/')).not.toContain('..')
          expect(new Set(readings(value))).toEqual(new Set([value]))
          continue
        }
        const paths = kind.list ? value.split(',') : [value]
        for (const path of paths.filter((path) => path !== '')) {
          expect(path).toBe(resolve(path))
          expect(/[*?]/.test(path)).toBe(false)
          expect(kind.list && path.includes('"')).toBe(false)
          for (const read of readings(path)) {
            // The analysis makes the private home, fresh, only after resolving.
            if (kind.home && within(read, home)) continue
            const lands = landsOn(read)
            expect({
              read,
              inCheckout: lands && inCheckout.has(lands)
            }).toEqual({ read, inCheckout: true })
          }
        }
      }
    }
  )
})

describe('resolveSettings on any pattern', () => {
  withFreshDirectories(true)

  const key = 'sonar.python.xunit.reportPath'
  const segment = fc.constantFrom(
    '..',
    '.',
    '',
    'a',
    'x',
    '*',
    '**',
    '?',
    '*.xml',
    '{..,a}',
    '{a,x}',
    '\\',
    'C:',
    '~',
    'etc'
  )
  const pattern = fc
    .tuple(
      fc.constantFrom('', '/', '\\'),
      fc.array(segment, { minLength: 1, maxLength: 4 }),
      fc.constantFrom('/', '\\')
    )
    .map(([start, segments, separator]) => start + segments.join(separator))
    // Without these it is a plain path, which the other properties cover.
    .filter((value) => /[*?]/.test(value))
  const settings = fc.oneof(
    pattern.map((value): Record<string, string> => ({ [key]: value })),
    pattern.map((value): Record<string, string> => ({
      'sonar.modules': 'm',
      'm.sonar.projectBaseDir': '{workspace}/a',
      [`m.${key}`]: value
    }))
  )

  let shipped: string
  beforeAll(() => {
    shipped = join(artifact, 'workspace')
    for (const path of ['a/x.xml', 'a/b/y.xml', 'x/z.xml', '{..,a}/w.xml'])
      file(join(shipped, path))
    // Next to the shipped files, and on the runner: what a pattern must never reach.
    file(join(artifact, 'settings.json'))
    file(join(outside, 'etc/secret.xml'))
    mkdirSync(join(workspace, 'a'))
  })

  test.prop([settings], { numRuns: 1000 })(
    'lists as reports only files the artifact ships for the module',
    (settings) => {
      const resolved = resolveSettings(settings, workspace, home, shipped)
      // A value Sonar doesn't get as a pattern takes the plain path's checks, as other properties show.
      const name = 'sonar.modules' in settings ? `m.${key}` : key
      fc.pre(resolved.properties.get(name) === settings[name])
      for (const report of resolved.reports) {
        expect(isWithin(report, workspace)).toBe(true)
        const path = relative(workspace, report)
        expect(lstatSync(join(shipped, path)).isFile()).toBe(true)
        if ('sonar.modules' in settings)
          expect(path.startsWith(`a${sep}`)).toBe(true)
      }
    }
  )
})

describe('formatProperties', () => {
  it('writes what the properties parser reads back', () => {
    const properties = new Map([
      ['org.acme:app.sonar.sources', '/work/app/src'],
      ['sonar.projectName', ' Leading space, tab\tand\nnewline'],
      ['path', 'C:\\dir'],
      ['sonar.projectDescription', 'Caffè ☕ 😀']
    ])
    const formatted = formatProperties(properties)
    expect(formatted).toMatch(/^[\x20-\x7e\n]*$/)
    expect(parseProperties(formatted)).toEqual(properties)
  })

  test.prop([settingsWithoutPlaceholders], { numRuns: 1000 })(
    'gives back exactly the settings it wrote, one per line',
    (entries) => {
      const formatted = formatProperties(new Map(entries))
      expect(formatted).toMatch(/^[\x20-\x7e\n]*$/)
      expect(formatted.split('\n').filter((line) => line !== '')).toHaveLength(
        entries.length
      )
      expect(parseProperties(formatted)).toEqual(new Map(entries))
    }
  )

  test.prop([settingText, fc.stringMatching(/^[\w.]+$/), settingText], {
    numRuns: 1000
  })('refuses a placeholder wherever it is', (before, name, after) => {
    const value = `${before}\${${name}}${after}`
    expect(() =>
      formatProperties(new Map([['sonar.projectName', value]]))
    ).toThrow(/holds a placeholder/)
  })
})

describe('formatProperties with placeholders', () => {
  it('refuses a placeholder from any source', () => {
    expect(() =>
      formatProperties(
        new Map([['sonar.pullrequest.branch', '${env.SONAR_TOKEN}']])
      )
    ).toThrow(/sonar.pullrequest.branch holds a placeholder/)
  })

  it('keeps dollar signs and braces that are no placeholder', () => {
    for (const branch of ['feature/$money', 'a/${unclosed', 'b/$ {x}', 'c/${}'])
      expect(() =>
        formatProperties(new Map([['sonar.pullrequest.branch', branch]]))
      ).not.toThrow()
  })
})

describe('trustedProperties', () => {
  const target = { projectKey: 'key', organization: 'org', hostUrl: '' }

  it('describes a pull request', () => {
    expect(
      Object.fromEntries(
        trustedProperties(
          target,
          {
            headSha: 'abc',
            pullRequest: { key: '7', branch: 'feature', base: 'main' }
          },
          '/tmp/scannerwork',
          ['java', 'php', 'rust']
        )
      )
    ).toEqual({
      'sonar.projectKey': 'key',
      'sonar.scm.revision': 'abc',
      'sonar.working.directory': '/tmp/scannerwork',
      'sonar.sca.enabled': 'false',
      'sonar.scanner.autoconfig.enabled': 'false',
      'sonar.plugins.loadAll': 'false',
      'sonar.plugins.downloadOnlyRequired': 'true',
      'sonar.lang.patterns.php': NO_FILE,
      'sonar.lang.patterns.rust': NO_FILE,
      'sonar.organization': 'org',
      'sonar.pullrequest.key': '7',
      'sonar.pullrequest.branch': 'feature',
      'sonar.pullrequest.base': 'main'
    })
  })

  it('keeps everything that runs build tools off on branches too', () => {
    const properties = trustedProperties(
      target,
      { headSha: 'abc', branch: 'release' },
      '/tmp/scannerwork',
      ['java']
    )
    expect(properties.get('sonar.sca.enabled')).toBe('false')
    expect(properties.get('sonar.scanner.autoconfig.enabled')).toBe('false')
  })

  it('blocks untested languages on branches too, and only those', () => {
    const properties = trustedProperties(
      target,
      { headSha: 'abc', branch: 'release' },
      '/tmp/scannerwork',
      ['java', 'kotlin', 'php']
    )
    expect(
      [...properties.keys()].filter((key) =>
        key.startsWith('sonar.lang.patterns.')
      )
    ).toEqual(['sonar.lang.patterns.php'])
  })

  it('names the server and the organization only when it is given them', () => {
    const named = (given: typeof target) =>
      trustedProperties(
        given,
        { headSha: 'abc', branch: 'release' },
        '/tmp/scannerwork',
        ['java']
      )
    const server = named({ ...target, hostUrl: 'https://sonar.example.com' })
    expect(server.get('sonar.host.url')).toBe('https://sonar.example.com')
    const neither = named({ ...target, organization: '' })
    expect(neither.has('sonar.host.url')).toBe(false)
    expect(neither.has('sonar.organization')).toBe(false)
  })

  it('names branches other than the default one', () => {
    expect(
      trustedProperties(
        target,
        { headSha: 'abc', branch: 'release' },
        '/tmp/scannerwork',
        ['java']
      ).get('sonar.branch.name')
    ).toBe('release')
  })
})

// The job summary lists them by kind.
describe('what the analysis leaves out', () => {
  withFreshDirectories()

  it('names each item by its kind', () => {
    const resolved = resolveSettings(
      {
        'sonar.host.url': 'https://evil.example.com',
        'sonar.projectDescription': '${env.SONAR_TOKEN}',
        'sonar.exclusions\udfff': 'x',
        'sonar.projectBuildDir': '{workspace}/a,{workspace}/b',
        'sonar.coverage.jacoco.xmlReportPaths': '**/jacoco.xml'
      },
      workspace,
      home,
      artifact
    )
    file(join(workspace, 'libs/tool.jar'))
    file(join(artifact, 'libs/tool.jar'))

    expect([
      ...resolved.leftOut,
      ...unpack(artifact, workspace, [], []),
      ...recreate(workspace, [
        { path: 'src/x', target: 'src' },
        { path: 'node_modules/h' }
      ])
    ]).toEqual([
      {
        kind: 'setting',
        names: ['sonar.projectDescription'],
        text: 'Dropped sonar.projectDescription: it holds a placeholder the scanner would expand'
      },
      {
        kind: 'setting',
        names: ['sonar.exclusions\udfff'],
        text: 'Dropped "sonar.exclusions\\udfff": it holds half of a character'
      },
      expect.objectContaining({ kind: 'setting', names: ['sonar.host.url'] }),
      {
        kind: 'setting',
        names: ['sonar.projectBuildDir'],
        text: 'Dropped sonar.projectBuildDir: the scanner reads it as one path'
      },
      expect.objectContaining({
        kind: 'entry',
        key: 'sonar.coverage.jacoco.xmlReportPaths',
        entry: '**/jacoco.xml'
      }),
      expect.objectContaining({
        kind: 'file',
        names: [join('libs', 'tool.jar')]
      }),
      expect.objectContaining({ kind: 'link', names: ['src/x'] }),
      expect.objectContaining({
        kind: 'link',
        names: ['{"path":"node_modules/h"}']
      })
    ])
  })
})
