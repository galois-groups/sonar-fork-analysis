import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, writeFileSync } from 'node:fs'
import * as core from '../__fixtures__/core.js'

vi.doMock('@actions/core', () => core)
const { cleanUpSocketDirectory, socketDirectory } =
  await import('../src/socket-directory.js')

describe('cleanUpSocketDirectory', () => {
  afterEach(() => {
    vi.resetAllMocks()
  })

  it('removes what a cancelled run left', () => {
    const { directory, socket } = socketDirectory()
    writeFileSync(socket, '')
    const [name, value] = core.saveState.mock.calls[0]
    core.getState.mockImplementation((asked) =>
      asked === name ? String(value) : ''
    )

    cleanUpSocketDirectory()
    expect(existsSync(directory)).toBe(false)
    // A run that ended normally removed it already.
    expect(cleanUpSocketDirectory).not.toThrow()
  })

  it('does nothing where no scanner ran', () => {
    core.getState.mockReturnValue('')
    expect(cleanUpSocketDirectory).not.toThrow()
  })
})
