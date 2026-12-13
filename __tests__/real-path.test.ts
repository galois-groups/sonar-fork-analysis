import { describe, it, expect, afterEach } from 'vitest'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runningAsRoot, windows } from '../__fixtures__/platform.js'
import { realLocation, realPath } from '../src/real-path.js'

const directories: string[] = []

function directory(): string {
  const made = mkdtempSync(join(tmpdir(), 'real-path-'))
  directories.push(made)
  return made
}

afterEach(() => {
  for (const made of directories.splice(0))
    rmSync(made, { recursive: true, force: true })
})

describe('realLocation', () => {
  it('places a path through a file where the file really is', () => {
    const made = directory()
    writeFileSync(join(made, 'file'), '')
    expect(realLocation(join(made, 'file', 'x'))).toBe(
      join(realPath(made), 'file', 'x')
    )
  })

  // Windows has no search permission to take away, and root passes it.
  it.skipIf(windows || runningAsRoot)(
    'places a path in a directory it may not search where the directory really is',
    () => {
      const made = directory()
      mkdirSync(join(made, 'closed'))
      chmodSync(join(made, 'closed'), 0o000)
      try {
        expect(realLocation(join(made, 'closed', 'x'))).toBe(
          join(realPath(made), 'closed', 'x')
        )
      } finally {
        chmodSync(join(made, 'closed'), 0o755)
      }
    }
  )
})
