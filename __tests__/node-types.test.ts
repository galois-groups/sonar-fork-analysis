import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  chmodSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, parse } from 'node:path'
import { runningAsRoot } from '../__fixtures__/platform.js'
import { typeInformation } from '../src/node-types.js'
import { stageAnalysis } from '../src/prepare.js'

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
