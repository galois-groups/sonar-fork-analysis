import { describe, it, expect, afterAll } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { windows } from '../__fixtures__/platform.js'
import { runProgram } from '../src/program.js'

const root = mkdtempSync(join(tmpdir(), 'program-'))

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('runProgram', () => {
  // Windows names can't hold a double quote.
  it.each(windows ? ['a b'] : ['a b', 'a "b" c'])(
    'runs a program from a folder named %s',
    async (name) => {
      const directory = join(root, name)
      mkdirSync(directory)
      const program = join(directory, windows ? 'tool.cmd' : 'tool')
      writeFileSync(
        program,
        windows ? '@echo ran %1\r\n' : '#!/bin/sh\necho ran "$1"\n',
        { mode: 0o755 }
      )
      let output = ''
      const exitCode = await runProgram(program, ['it'], {
        silent: true,
        listeners: {
          stdout: (data) => {
            output += data.toString()
          }
        }
      })
      expect(exitCode).toBe(0)
      expect(output.trim()).toBe('ran it')
    }
  )
})
