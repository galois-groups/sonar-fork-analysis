import { beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { LeftOut } from '../src/warnings.js'

// What was left out, as the log says it.
export const texts = (items: LeftOut[]): string[] =>
  items.map((item) => item.text)

export let root: string
export let workspace: string
export let home: string
export let artifact: string
export let outside: string

export function file(path: string, content = 'x'): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  return path
}

function freshDirectories(): void {
  // The real path, as analyze compares them: macOS's temporary directory is behind a link.
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'analyze-')))
  workspace = join(root, 'work')
  home = join(root, 'home')
  artifact = join(root, 'artifact')
  outside = join(root, 'outside')
  for (const directory of [workspace, home, artifact, outside])
    mkdirSync(directory)
}

const removeDirectories = (): void => {
  rmSync(root, { recursive: true, force: true })
}

// Fresh directories for each test of the calling describe, and for each run of a property. With
// once, one set for all of them, for a property that only reads.
export function withFreshDirectories(once = false): void {
  if (once) {
    beforeAll(freshDirectories)
    afterAll(removeDirectories)
  } else {
    beforeEach(freshDirectories)
    afterEach(removeDirectories)
  }
}

// a/leak leads out of the checkout: up leads to the checkout, and .. leaves it from there. Node's own
// realpathSync drops up/.. first, so it finds the decoy a/outside. Windows reads the target that way
// too, so there the link really leads to the decoy.
export function climbOut(): void {
  mkdirSync(join(workspace, 'a/outside'), { recursive: true })
  symlinkSync('..', join(workspace, 'a/up'))
  symlinkSync('up/../outside', join(workspace, 'a/leak'))
}
