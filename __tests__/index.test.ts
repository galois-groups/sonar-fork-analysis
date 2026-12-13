import { describe, it, expect, vi } from 'vitest'

const run = vi.fn(async () => {})
vi.doMock('../src/main.js', () => ({ run }))

describe('the main step', () => {
  it('runs the action', async () => {
    await import('../src/index.js')

    expect(run).toHaveBeenCalledOnce()
  })
})
