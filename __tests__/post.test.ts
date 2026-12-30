import { describe, it, expect, vi } from 'vitest'

const cleanUpCheckout = vi.fn()
const cleanUpSocketDirectory = vi.fn()
const reportInterrupted = vi.fn(async () => {})
vi.doMock('../src/checkout.js', () => ({ cleanUpCheckout }))
vi.doMock('../src/socket-directory.js', () => ({ cleanUpSocketDirectory }))
vi.doMock('../src/status.js', () => ({ reportInterrupted }))

describe('the post step', () => {
  it('cleans up before it reports', async () => {
    await import('../src/post.js')

    expect(cleanUpCheckout).toHaveBeenCalledOnce()
    expect(cleanUpSocketDirectory).toHaveBeenCalledOnce()
    expect(reportInterrupted).toHaveBeenCalledOnce()
    for (const cleanUp of [cleanUpCheckout, cleanUpSocketDirectory])
      expect(cleanUp.mock.invocationCallOrder[0]).toBeLessThan(
        reportInterrupted.mock.invocationCallOrder[0]
      )
  })
})
