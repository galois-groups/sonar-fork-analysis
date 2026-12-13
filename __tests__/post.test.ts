import { describe, it, expect, vi } from 'vitest'

const cleanUpCheckout = vi.fn()
const reportInterrupted = vi.fn(async () => {})
vi.doMock('../src/checkout.js', () => ({ cleanUpCheckout }))
vi.doMock('../src/status.js', () => ({ reportInterrupted }))

describe('the post step', () => {
  it('cleans up the checkout before it reports', async () => {
    await import('../src/post.js')

    expect(cleanUpCheckout).toHaveBeenCalledOnce()
    expect(reportInterrupted).toHaveBeenCalledOnce()
    expect(cleanUpCheckout.mock.invocationCallOrder[0]).toBeLessThan(
      reportInterrupted.mock.invocationCallOrder[0]
    )
  })
})
