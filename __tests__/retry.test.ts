import { describe, it, expect, afterEach, vi } from 'vitest'
import * as core from '../__fixtures__/core.js'

const randomInt = vi.fn((_min: number, max: number) => max - 1)
vi.doMock('@actions/core', () => core)
vi.doMock('node:crypto', () => ({ randomInt }))
const { retry } = await import('../src/retry.js')

const sleep = vi.fn<(seconds: number) => Promise<void>>(async () => {})
const policy = { attempts: 3, minSeconds: 10, maxSeconds: 20, sleep }

afterEach(() => {
  vi.clearAllMocks()
  vi.useRealTimers()
})

describe('retry', () => {
  it('returns the first success without waiting', async () => {
    await expect(retry(async () => 'done', policy)).resolves.toBe('done')
    expect(sleep).not.toHaveBeenCalled()
  })

  it('tries again after a failure, waiting 10 to 20 seconds', async () => {
    const action = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValue('done')

    await expect(retry(action, policy)).resolves.toBe('done')
    expect(action).toHaveBeenCalledTimes(2)
    // randomInt leaves out its upper bound.
    expect(randomInt).toHaveBeenCalledWith(10, 21)
    expect(sleep).toHaveBeenCalledWith(20)
    expect(core.info.mock.calls).toEqual([
      ['network'],
      ['Waiting 20 seconds before trying again']
    ])
  })

  it('gives up after three attempts with the last error', async () => {
    const action = vi
      .fn<() => Promise<string>>()
      .mockImplementation(async () => {
        throw new Error(`attempt ${action.mock.calls.length}`)
      })

    await expect(retry(action, policy)).rejects.toThrow('attempt 3')
    expect(action).toHaveBeenCalledTimes(3)
    expect(sleep).toHaveBeenCalledTimes(2)
  })

  it('waits the seconds it chose when given no policy', async () => {
    vi.useFakeTimers()
    randomInt.mockReturnValueOnce(10)
    const action = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValue('done')

    const result = retry(action)
    await vi.advanceTimersByTimeAsync(9_999)
    expect(action).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(action).toHaveBeenCalledTimes(2)
    await expect(result).resolves.toBe('done')
  })
})
