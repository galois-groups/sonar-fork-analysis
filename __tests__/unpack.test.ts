import { describe, it, expect } from 'vitest'
import {
  existsSync,
  lstatSync,
  readlinkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync
} from 'node:fs'
import { join } from 'node:path'
import { macOS, windows } from '../__fixtures__/platform.js'
import {
  texts,
  root,
  workspace,
  artifact,
  outside,
  file,
  withFreshDirectories,
  climbOut
} from '../__fixtures__/directories.js'
import {
  checkNoLinks,
  recreateLinks as recreate,
  removeOutwardLinks as removeOutward,
  removeProjectSettings,
  unpackWorkspace as unpack
} from '../src/unpack.js'

const unpackWorkspace = (
  from: string,
  workspace: string,
  protectedRoots: string[],
  reports: string[] = []
): string[] => texts(unpack(from, workspace, protectedRoots, reports))
const recreateLinks = (...args: Parameters<typeof recreate>): string[] =>
  texts(recreate(...args))
const removeOutwardLinks = (
  ...args: Parameters<typeof removeOutward>
): string[] => texts(removeOutward(...args))

describe('unpackWorkspace', () => {
  withFreshDirectories()

  it('adds build output next to the checkout', () => {
    file(join(artifact, 'app/target/classes/App.class'), 'bytes')
    expect(unpackWorkspace(artifact, workspace, [])).toEqual([])
    expect(
      readFileSync(join(workspace, 'app/target/classes/App.class'), 'utf8')
    ).toBe('bytes')
  })

  it('never overwrites the checkout', () => {
    file(join(workspace, 'libs/tool.jar'), 'committed')
    file(join(artifact, 'libs/tool.jar'), 'from the fork')
    expect(unpackWorkspace(artifact, workspace, [])).toEqual([
      `Skipped ${join('libs', 'tool.jar')}: it already exists in the checkout`
    ])
    expect(readFileSync(join(workspace, 'libs/tool.jar'), 'utf8')).toBe(
      'committed'
    )
  })

  it('unpacks nothing from an artifact that ships no files', () => {
    expect(unpackWorkspace(join(artifact, 'missing'), workspace, [])).toEqual(
      []
    )
  })

  it('does not follow a symlink committed in the checkout', () => {
    symlinkSync(outside, join(workspace, 'target'))
    file(join(artifact, 'target/classes/App.class'))
    expect(unpackWorkspace(artifact, workspace, [])[0]).toMatch(/is a link/)
    expect(existsSync(join(outside, 'classes'))).toBe(false)
  })

  it('does not write through a dangling symlink', () => {
    symlinkSync(join(outside, 'missing'), join(workspace, 'target'))
    file(join(artifact, 'target/App.class'))
    expect(unpackWorkspace(artifact, workspace, [])[0]).toMatch(/is a link/)
    expect(existsSync(join(outside, 'missing'))).toBe(false)
  })

  it('does not write a file through a dangling symlink of its name', () => {
    symlinkSync(join(outside, 'missing'), join(workspace, 'App.class'))
    file(join(artifact, 'App.class'))
    expect(unpackWorkspace(artifact, workspace, [])).toEqual([
      'Skipped App.class: it already exists in the checkout'
    ])
    expect(existsSync(join(outside, 'missing'))).toBe(false)
  })

  it('keeps out of .git and the sources', () => {
    const sources = join(workspace, 'src')
    mkdirSync(sources)
    file(join(artifact, '.git/hooks/post-checkout'))
    file(join(artifact, 'src/Evil.java'))
    expect(unpackWorkspace(artifact, workspace, [sources]).sort()).toEqual([
      `Skipped ${join('.git', 'hooks', 'post-checkout')}: inside .git`,
      `Skipped ${join('src', 'Evil.java')}: inside the sources`
    ])
  })

  it('unpacks into a checkout reached through a link', () => {
    const linked = join(outside, 'checkout')
    symlinkSync(workspace, linked, 'dir')
    file(join(artifact, 'App.class'), 'bytes')
    expect(unpackWorkspace(artifact, linked, [])).toEqual([])
    expect(readFileSync(join(workspace, 'App.class'), 'utf8')).toBe('bytes')
  })

  it('protects sources several directories down, as in a Maven module', () => {
    const sources = join(workspace, 'app/src/main/java')
    mkdirSync(sources, { recursive: true })
    file(join(artifact, 'app/src/main/java/Evil.java'))
    expect(unpackWorkspace(artifact, workspace, [sources])).toEqual([
      `Skipped ${join('app', 'src', 'main', 'java', 'Evil.java')}: inside the sources`
    ])
  })

  it('knows the sources by identity, not by the name they are reached through', () => {
    // As on a case-insensitive file system, where SRC is src.
    const sources = join(workspace, 'src')
    mkdirSync(sources)
    symlinkSync(sources, join(outside, 'alias'))
    file(join(artifact, 'src/Evil.ts'))
    expect(
      unpackWorkspace(artifact, workspace, [join(outside, 'alias')])
    ).toEqual([`Skipped ${join('src', 'Evil.ts')}: inside the sources`])
  })

  it('protects the sources when the checkout itself is reached through a link', () => {
    const linked = join(outside, 'checkout')
    symlinkSync(workspace, linked, 'dir')
    file(join(artifact, 'Evil.java'))
    expect(unpackWorkspace(artifact, linked, [linked])).toEqual([
      'Skipped Evil.java: inside the sources'
    ])
  })

  it('stays quiet about type information the checkout already has', () => {
    file(join(workspace, 'node_modules/fixture/index.d.ts'), 'committed')
    file(join(workspace, 'node_modules/fixture/index.js'), 'committed')
    file(join(artifact, 'node_modules/fixture/index.d.ts'))
    file(join(artifact, 'node_modules/fixture/index.js'))
    expect(unpackWorkspace(artifact, workspace, [])).toEqual([
      `Skipped ${join('node_modules', 'fixture', 'index.js')}: it already exists in the checkout`
    ])
  })

  it('lets only reports and type declarations join the sources', () => {
    // A Node project analysing the whole of it: sonar.sources=.
    const real = realpathSync.native(workspace)
    file(join(artifact, 'coverage/lcov.info'))
    file(join(artifact, 'node_modules/express/index.d.ts'))
    file(join(artifact, 'node_modules/express/package.json'))
    file(join(artifact, 'node_modules/@tsconfig/node22/tsconfig.json'))
    file(join(artifact, 'node_modules/express/index.js'))
    file(join(artifact, 'src/global.d.ts'))
    file(join(artifact, 'src/package.json'))
    expect(
      unpackWorkspace(
        artifact,
        workspace,
        [real],
        [join(real, 'coverage/lcov.info')]
      ).sort()
    ).toEqual([
      `Skipped ${join('node_modules', 'express', 'index.js')}: inside the sources`,
      `Skipped ${join('src', 'global.d.ts')}: inside the sources`,
      `Skipped ${join('src', 'package.json')}: inside the sources`
    ])
    expect(existsSync(join(workspace, 'coverage/lcov.info'))).toBe(true)
    expect(existsSync(join(workspace, 'node_modules/express/index.d.ts'))).toBe(
      true
    )
  })

  it.each([
    'app/.git/config',
    'app/.GIT/config',
    'app/.git./config',
    'GIT~1/x',
    'GIT~12/x'
  ])('never plants a repository, such as %s', (path) => {
    file(join(artifact, path))
    expect(unpackWorkspace(artifact, workspace, [])).toEqual([
      `Skipped ${join(...path.split('/'))}: inside .git`
    ])
  })

  it('takes names that only look like .git, such as .github', () => {
    file(join(artifact, '.github/coverage.xml'))
    file(join(artifact, 'vendor/lib.git/coverage.xml'))
    expect(unpackWorkspace(artifact, workspace, [])).toEqual([])
    expect(existsSync(join(workspace, '.github/coverage.xml'))).toBe(true)
    expect(existsSync(join(workspace, 'vendor/lib.git/coverage.xml'))).toBe(
      true
    )
  })

  it('never adds scanner settings', () => {
    file(join(artifact, 'app/sonar-project.properties'))
    expect(unpackWorkspace(artifact, workspace, [])[0]).toMatch(
      /read it as settings/
    )
    expect(existsSync(join(workspace, 'app/sonar-project.properties'))).toBe(
      false
    )
  })
})

describe('checkNoLinks', () => {
  withFreshDirectories()

  it('rejects an artifact containing a symlink', () => {
    symlinkSync('/etc/passwd', join(artifact, 'passwd'))
    expect(() => {
      checkNoLinks(artifact)
    }).toThrow(/link or special file/)
  })

  it('accepts plain files and directories', () => {
    file(join(artifact, 'a/b.txt'))
    expect(() => {
      checkNoLinks(artifact)
    }).not.toThrow()
  })

  it('accepts names in any language', () => {
    for (const name of ['café', '日本語', '😀', 'x\uFFFD'])
      file(join(artifact, name, name))
    expect(() => {
      checkNoLinks(artifact)
    }).not.toThrow()
    for (const name of ['café', '日本語', '😀', 'x\uFFFD'])
      symlinkSync(outside, join(workspace, name))
    expect(removeOutwardLinks(workspace)).toHaveLength(4)
  })

  it.skipIf(macOS)('rejects a file name that is not valid UTF-8', () => {
    const hidden = hideBehindDecoy(join(artifact, 'a'))
    symlinkSync('/etc/passwd', Buffer.concat([hidden, Buffer.from('/passwd')]))
    expect(() => {
      checkNoLinks(artifact)
    }).toThrow("A file name in a isn't valid UTF-8")
  })

  it.skipIf(macOS)(
    'names the artifact itself when the name is at its top',
    () => {
      hideBehindDecoy(artifact)
      expect(() => {
        checkNoLinks(artifact)
      }).toThrow("A file name in . isn't valid UTF-8")
    }
  )
})

describe('removeProjectSettings', () => {
  withFreshDirectories()

  it('removes settings files anywhere in the checkout', () => {
    const rootSettings = file(join(workspace, 'sonar-project.properties'))
    const moduleSettings = file(join(workspace, 'app/sonar-project.properties'))
    removeProjectSettings(workspace)
    expect(existsSync(rootSettings)).toBe(false)
    expect(existsSync(moduleSettings)).toBe(false)
    expect(lstatSync(workspace).isDirectory()).toBe(true)
  })

  it('removes a directory taking the name too, and leaves .git alone', () => {
    const named = join(workspace, 'app/sonar-project.properties')
    file(join(named, 'inside'))
    const inGit = [
      file(join(workspace, '.git/sonar-project.properties')),
      file(join(workspace, '.git/info/sonar-project.properties'))
    ]
    removeProjectSettings(workspace)
    expect(existsSync(named)).toBe(false)
    for (const path of inGit) expect(existsSync(path)).toBe(true)
  })

  it('runs again after unpacking', () => {
    const settings = file(join(workspace, 'app/sonar-project.properties'))
    file(join(artifact, 'app/target/App.class'))
    unpackWorkspace(artifact, workspace, [])
    expect(existsSync(settings)).toBe(false)
  })

  it('never reaches through a link', () => {
    const elsewhere = file(join(outside, 'sonar-project.properties'))
    symlinkSync(outside, join(workspace, 'linked'))
    file(join(workspace, 'module/sonar-project.properties'))

    removeProjectSettings(workspace)

    expect(existsSync(elsewhere)).toBe(true)
    expect(existsSync(join(workspace, 'module/sonar-project.properties'))).toBe(
      false
    )
  })
})

describe('removeOutwardLinks', () => {
  withFreshDirectories()

  it.skipIf(windows)(
    'removes a link that climbs out of the checkout through another link',
    () => {
      climbOut()
      expect(removeOutward(workspace)).toEqual([
        {
          kind: 'link',
          names: [join('a', 'leak')],
          text: `Removed ${join('a', 'leak')}: a link leading out of the checkout`
        }
      ])
      expect(lstatSync(join(workspace, 'a/up')).isSymbolicLink()).toBe(true)
    }
  )

  it.skipIf(macOS)(
    'refuses a checkout with a file name that is not valid UTF-8',
    () => {
      const hidden = hideBehindDecoy(join(workspace, 'src'))
      symlinkSync('/proc/self', Buffer.concat([hidden, Buffer.from('/proc')]))
      expect(() => removeOutwardLinks(workspace)).toThrow(
        "A file name in src isn't valid UTF-8"
      )
    }
  )

  it('removes links leading out of the checkout, and keeps the others', () => {
    file(join(workspace, 'src/A.java'))
    symlinkSync(outside, join(workspace, 'src/leak'))
    symlinkSync('/proc/self', join(workspace, 'proc'))
    symlinkSync(join(workspace, 'missing'), join(workspace, 'dangling'))
    // Inside the checkout, but on to the link that leaves it.
    symlinkSync(join(workspace, 'src/leak'), join(workspace, 'chain'))
    symlinkSync(join(workspace, 'src'), join(workspace, 'sources'))

    const warnings = removeOutwardLinks(workspace)

    const left = (name: string): boolean =>
      lstatSync(join(workspace, name), { throwIfNoEntry: false }) !== undefined
    expect(['src/leak', 'proc', 'dangling', 'chain'].map(left)).toEqual([
      false,
      false,
      false,
      false
    ])
    expect(left('sources')).toBe(true)
    expect(existsSync(join(outside))).toBe(true)
    expect(warnings).toHaveLength(4)
  })
})

describe('recreateLinks', () => {
  withFreshDirectories()

  const link = (path: string): string | undefined =>
    lstatSync(join(workspace, path), {
      throwIfNoEntry: false
    })?.isSymbolicLink()
      ? readlinkSync(join(workspace, path))
      : undefined

  it("makes a workspace's and pnpm's links again, relative and inside the checkout", () => {
    mkdirSync(join(workspace, 'packages/shared'), { recursive: true })
    const store = 'node_modules/.pnpm/express@5/node_modules/express'
    mkdirSync(join(workspace, store), { recursive: true })
    expect(
      recreateLinks(workspace, [
        { path: 'node_modules/@app/shared', target: 'packages/shared' },
        { path: 'node_modules/express', target: store }
      ])
    ).toEqual([])
    // Windows makes junctions, whose target is absolute.
    const windows = process.platform === 'win32'
    expect(link('node_modules/@app/shared')).toBe(
      windows
        ? join(workspace, 'packages', 'shared')
        : join('..', '..', 'packages', 'shared')
    )
    expect(link('node_modules/express')).toBe(
      windows
        ? join(workspace, store)
        : join('.pnpm', 'express@5', 'node_modules', 'express')
    )
  })

  it.skipIf(windows)(
    'refuses a target that climbs out of the checkout through another link',
    () => {
      climbOut()
      expect(
        recreateLinks(workspace, [{ path: 'node_modules/x', target: 'a/leak' }])
      ).toEqual([
        'Skipped link node_modules/x: it does not lead to a directory in the checkout'
      ])
    }
  )

  it('refuses links leaving the checkout, entering .git or outside node_modules', () => {
    mkdirSync(join(workspace, '.git/hooks'), { recursive: true })
    mkdirSync(join(workspace, 'src'))
    symlinkSync(outside, join(workspace, 'out'))
    expect(
      recreateLinks(workspace, [
        { path: 'node_modules/a', target: '../outside' },
        { path: 'node_modules/b', target: '/etc' },
        { path: 'node_modules/c', target: '.git/hooks' },
        { path: 'node_modules/d', target: 'out' },
        { path: 'src/e', target: 'src' },
        { path: 'node_modules/.git', target: 'src' },
        { path: 'node_modules/f', target: 'missing' },
        { path: 'node_modules/g', target: 'node_modules\\..\\..' },
        { path: 'node_modules', target: 'src' },
        { path: 'node_modules/h' }
      ])
    ).toEqual([
      'Skipped link node_modules/a: it leaves the checkout or enters .git',
      'Skipped link node_modules/b: it leaves the checkout or enters .git',
      'Skipped link node_modules/c: it leaves the checkout or enters .git',
      'Skipped link node_modules/d: it does not lead to a directory in the checkout',
      'Skipped link src/e: it is not in a node_modules directory',
      'Skipped link node_modules/.git: it leaves the checkout or enters .git',
      'Skipped link node_modules/f: it does not lead to a directory in the checkout',
      'Skipped link node_modules/g: it leaves the checkout or enters .git',
      'Skipped link node_modules: it is not in a node_modules directory',
      'Skipped a link: {"path":"node_modules/h"} names no path and target'
    ])
    expect(readdirOrEmpty(join(workspace, 'node_modules'))).toEqual([])
  })

  it('refuses links inside their own target, which would lead back to themselves', () => {
    mkdirSync(join(workspace, 'node_modules/x'), { recursive: true })
    // X is x on the file systems of macOS and Windows, which ignore case.
    const caseless = existsSync(join(workspace, 'node_modules/X'))
    expect(
      recreateLinks(workspace, [
        // On macOS, a link with an empty target, which leads nowhere.
        { path: 'node_modules/pkg', target: 'node_modules' },
        { path: 'node_modules/a/b', target: 'node_modules' },
        { path: 'node_modules/X/c', target: 'node_modules/x' }
      ])
    ).toEqual([
      'Skipped link node_modules/pkg: it does not lead to a directory in the checkout',
      'Skipped link node_modules/a/b: it does not lead to a directory in the checkout',
      ...(caseless
        ? [
            'Skipped link node_modules/X/c: it does not lead to a directory in the checkout'
          ]
        : [])
    ])
    expect(new Set(readdirOrEmpty(join(workspace, 'node_modules')))).toEqual(
      new Set(caseless ? ['x'] : ['X', 'x'])
    )
  })

  it("refuses Windows' aliases of .git, and checks a long segment quickly", () => {
    mkdirSync(join(workspace, 'src'))
    // A regular expression for the trailing dots and spaces took 20 seconds on this one.
    const long = `${' '.repeat(100_000)}x`
    const started = Date.now()
    expect(
      recreateLinks(workspace, [
        { path: 'node_modules/.git. .', target: 'src' },
        { path: 'node_modules/GIT~1', target: 'src' },
        { path: 'node_modules/a', target: `src/${long}` }
      ])
    ).toEqual([
      'Skipped link node_modules/.git. .: it leaves the checkout or enters .git',
      'Skipped link node_modules/GIT~1: it leaves the checkout or enters .git',
      'Skipped link node_modules/a: it does not lead to a directory in the checkout'
    ])
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('refuses what only resolving the target reveals: .git through a committed link, a file, the root', () => {
    mkdirSync(join(workspace, '.git'))
    symlinkSync('.git', join(workspace, 'g'))
    file(join(workspace, 'README.md'))
    symlinkSync('.', join(workspace, 'r'))
    expect(
      recreateLinks(workspace, [
        { path: 'node_modules/a', target: 'g' },
        { path: 'node_modules/b', target: 'README.md' },
        { path: 'node_modules/c', target: 'packages/..' },
        { path: 'node_modules/d', target: 'r' }
      ])
    ).toEqual([
      'Skipped link node_modules/a: it does not lead to a directory in the checkout',
      'Skipped link node_modules/b: it does not lead to a directory in the checkout',
      'Skipped link node_modules/c: it leaves the checkout or enters .git',
      'Skipped link node_modules/d: it does not lead to a directory in the checkout'
    ])
  })

  it('refuses NTFS streams, settings files and names the file system rejects', () => {
    mkdirSync(join(workspace, 'packages/app'), { recursive: true })
    const warnings = recreateLinks(workspace, [
      { path: 'node_modules/a', target: '.git::$INDEX_ALLOCATION' },
      { path: '.git::$INDEX_ALLOCATION/node_modules/b', target: 'packages' },
      {
        path: 'packages/app/sonar-project.properties/node_modules/c',
        target: 'packages'
      },
      { path: 'node_modules/d\0', target: 'packages' }
    ])
    expect(warnings.slice(0, 3)).toEqual([
      'Skipped link node_modules/a: it leaves the checkout or enters .git',
      'Skipped link .git::$INDEX_ALLOCATION/node_modules/b: it leaves the checkout or enters .git',
      'Skipped link packages/app/sonar-project.properties/node_modules/c: it makes a sonar-project.properties'
    ])
    expect(warnings[3]).toMatch(/^Skipped link node_modules\/d\0: /)
    expect(
      existsSync(join(workspace, 'packages/app/sonar-project.properties'))
    ).toBe(false)
  })

  it('points a link at where its target really is, whatever path leads to the workspace', () => {
    const real = join(root, 'real')
    mkdirSync(join(real, 'packages/shared'), { recursive: true })
    symlinkSync(real, join(root, 'via'))
    const viaLink = join(root, 'via')
    expect(
      recreateLinks(viaLink, [
        { path: 'node_modules/@app/shared', target: 'packages/shared' }
      ])
    ).toEqual([])
    expect(realpathSync.native(join(viaLink, 'node_modules/@app/shared'))).toBe(
      realpathSync.native(join(real, 'packages/shared'))
    )
  })

  it('never makes a link through a link the checkout commits', () => {
    mkdirSync(join(workspace, 'packages/shared'), { recursive: true })
    symlinkSync(outside, join(workspace, 'node_modules'))
    expect(
      recreateLinks(workspace, [
        { path: 'node_modules/shared', target: 'packages/shared' }
      ])
    ).toEqual([
      'Skipped link node_modules/shared: its directory is a link or a file in the checkout'
    ])
    expect(existsSync(join(outside, 'shared'))).toBe(false)
  })

  it("leaves the checkout's own entries alone", () => {
    mkdirSync(join(workspace, 'packages/shared'), { recursive: true })
    file(join(workspace, 'node_modules/shared/package.json'), 'committed')
    expect(
      recreateLinks(workspace, [
        { path: 'node_modules/shared', target: 'packages/shared' }
      ])
    ).toEqual([])
    expect(link('node_modules/shared')).toBeUndefined()
  })

  it('ignores a manifest without links', () => {
    expect(recreateLinks(workspace, undefined)).toEqual([])
  })
})

// Makes a directory whose name isn't valid UTF-8, next to a decoy named as Node reads both.
function hideBehindDecoy(parent: string): Buffer {
  // A byte UTF-8 never has, or on Windows a lone surrogate, which NTFS holds and Node reads as these
  // bytes.
  const bad = Buffer.from(
    process.platform === 'win32' ? [0xed, 0xa0, 0x80] : [0xff]
  )
  mkdirSync(join(parent, `x${bad.toString()}`), { recursive: true })
  const hidden = Buffer.concat([Buffer.from(join(parent, 'x')), bad])
  mkdirSync(hidden)
  return hidden
}

function readdirOrEmpty(directory: string): string[] {
  return existsSync(directory) ? readdirSync(directory) : []
}
