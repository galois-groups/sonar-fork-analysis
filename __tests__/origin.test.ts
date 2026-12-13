import { describe, it, expect, afterEach, vi } from 'vitest'
import { answer, request } from '../__fixtures__/http.js'
import type { Context } from '../src/origin.js'

vi.doMock('../src/http.js', () => ({ request }))

const { choosePullRequest, goneHint, pullRequestGone, resolveOrigin } =
  await import('../src/origin.js')

const base: Context = {
  eventName: '',
  event: {},
  repository: 'owner/repo',
  sha: 'merge-sha',
  refName: 'main',
  apiUrl: 'https://api.github.com',
  token: 'gh-token'
}

function workflowRun(
  event: string,
  headBranch: string | null = 'feature',
  headRepository = 'forker/repo'
) {
  return {
    eventName: 'workflow_run',
    event: {
      repository: { default_branch: 'main' },
      workflow_run: {
        id: 42,
        event,
        head_sha: 'head-sha',
        head_branch: headBranch,
        head_repository: {
          full_name: headRepository,
          owner: { login: headRepository.split('/')[0] }
        }
      }
    }
  }
}

afterEach(() => {
  request.mockReset()
})

describe('resolveOrigin', () => {
  it('finds the pull request of a fork by its head', async () => {
    request.mockResolvedValue(
      answer(200, [
        {
          number: 3,
          head: { sha: 'old-sha', ref: 'feature' },
          base: { ref: 'main' }
        },
        {
          number: 7,
          head: { sha: 'head-sha', ref: 'feature' },
          base: { ref: 'main' }
        }
      ])
    )

    const origin = await resolveOrigin({
      ...base,
      ...workflowRun('pull_request')
    })

    expect(origin).toEqual({
      runId: 42,
      repository: 'forker/repo',
      headSha: 'head-sha',
      pullRequests: [{ key: '7', branch: 'feature', base: 'main' }]
    })
    const [url, init] = request.mock.calls[0]
    expect(url).toBe(
      'https://api.github.com/repos/owner/repo/pulls?state=open&head=forker%3Afeature&per_page=100'
    )
    expect(init!.headers).toEqual({
      Accept: 'application/vnd.github+json',
      Authorization: 'Bearer gh-token'
    })
  })

  it('skips a pull request that has moved on since the build', async () => {
    request.mockResolvedValue(answer(200, '[]'))

    const origin = await resolveOrigin({
      ...base,
      ...workflowRun('pull_request')
    })

    expect(origin).toHaveProperty('skip')
  })

  it('skips a run that names no branch to look the pull request up by', async () => {
    const origin = await resolveOrigin({
      ...base,
      ...workflowRun('pull_request', null)
    })

    expect(origin).toEqual({
      skip: {
        text: 'The run names no branch to find its pull request by.',
        markdown: 'The run names no branch to find its pull request by.'
      }
    })
    expect(request).not.toHaveBeenCalled()
  })

  it('fails when GitHub refuses the lookup', async () => {
    request.mockResolvedValue(answer(403))

    await expect(
      resolveOrigin({ ...base, ...workflowRun('pull_request') })
    ).rejects.toThrow(/GitHub answered 403/)
  })

  it('analyses pushes to other branches as branches', async () => {
    expect(
      await resolveOrigin({
        ...base,
        ...workflowRun('push', 'release', 'owner/repo')
      })
    ).toEqual({
      runId: 42,
      repository: 'owner/repo',
      headSha: 'head-sha',
      branch: 'release'
    })
    expect(
      await resolveOrigin({
        ...base,
        ...workflowRun('push', 'main', 'owner/repo')
      })
    ).toEqual({
      runId: 42,
      repository: 'owner/repo',
      headSha: 'head-sha'
    })
  })

  it("skips a fork's run that is not for a pull request", async () => {
    // e.g. a workflow the pull request added, named like ours, on pull_request_review
    expect(
      await resolveOrigin({
        ...base,
        ...workflowRun('pull_request_review', 'main')
      })
    ).toEqual({
      skip: {
        text: 'The run comes from a branch of forker/repo rather than a pull request: nothing to analyse.',
        markdown:
          'The run comes from a branch of <code>forker&#47;repo</code> rather than a pull request: nothing to analyse.'
      }
    })
  })

  it.each(['pull_request', 'pull_request_target'])(
    'takes a pull request of the current run from the event: %s',
    async (eventName) => {
      const origin = await resolveOrigin({
        ...base,
        eventName,
        event: {
          pull_request: {
            number: 9,
            head: {
              sha: 'pr-head',
              ref: 'topic',
              repo: { full_name: 'owner/repo' }
            },
            base: { ref: 'main' }
          }
        }
      })
      expect(origin).toEqual({
        repository: 'owner/repo',
        headSha: 'pr-head',
        pullRequests: [{ key: '9', branch: 'topic', base: 'main' }]
      })
    }
  )

  it('uses the pushed commit for the current run', async () => {
    expect(
      await resolveOrigin({
        ...base,
        eventName: 'push',
        event: { repository: { default_branch: 'main' } }
      })
    ).toEqual({ repository: 'owner/repo', headSha: 'merge-sha' })
    expect(
      await resolveOrigin({
        ...base,
        eventName: 'push',
        refName: 'release',
        event: { repository: { default_branch: 'main' } }
      })
    ).toEqual({
      repository: 'owner/repo',
      headSha: 'merge-sha',
      branch: 'release'
    })
  })
})

const toMain = { key: '7', branch: 'feature', base: 'main' }
const toRelease = { key: '8', branch: 'feature', base: 'release' }

describe('choosePullRequest', () => {
  it('takes the only candidate when the build names none', () => {
    expect(choosePullRequest([toMain], undefined)).toEqual({
      pullRequest: toMain
    })
  })

  it('has nothing to choose without candidates', () => {
    expect(() => choosePullRequest([], undefined)).toThrow(
      'There is no open pull request to analyse'
    )
  })

  it('lets the hint choose among the candidates', () => {
    expect(choosePullRequest([toMain, toRelease], 8)).toEqual({
      pullRequest: toRelease
    })
  })

  it.each([undefined, '8', 8.5, 0, -8, 99])(
    'falls back to the first candidate, with a warning, for the hint %o',
    (hint) => {
      expect(choosePullRequest([toMain, toRelease], hint)).toEqual({
        pullRequest: toMain,
        warning: expect.stringMatching(/2 open pull requests/)
      })
    }
  )
})

describe('goneHint', () => {
  it.each([
    [[toMain], 8],
    [[toMain, toRelease], 99]
  ])('gives a pull request number outside %o', (candidates, hint) => {
    expect(goneHint(candidates, hint)).toBe(hint)
  })

  it.each([7, undefined, '8', 8.5, 0, -8])(
    'gives nothing for the hint %o',
    (hint) => {
      expect(goneHint([toMain], hint)).toBeUndefined()
    }
  )

  it('gives nothing for a hint among several candidates', () => {
    expect(goneHint([toMain, toRelease], 8)).toBeUndefined()
  })
})

describe('pullRequestGone', () => {
  const head = { repository: 'Forker/Repo', branch: 'feature', sha: 'head-sha' }

  afterEach(() => {
    request.mockReset()
  })

  function answers(status: number, pull?: unknown) {
    return request.mockResolvedValue(answer(status, pull ?? {}))
  }

  const pull = (
    state: string,
    sha = 'head-sha',
    ref = 'feature',
    repo: unknown = { full_name: 'forker/repo' }
  ) => ({ state, head: { sha, ref, repo } })

  it.each([
    ['closed with this head', pull('closed')],
    ['moved on to newer commits', pull('open', 'newer-sha')]
  ])('believes a pull request %s', async (_, found) => {
    answers(200, found)
    expect(await pullRequestGone(base, head, 8)).toBe(true)
    const [url, init] = request.mock.calls[0]
    expect(url).toBe('https://api.github.com/repos/owner/repo/pulls/8')
    expect(init!.headers).toEqual({
      Accept: 'application/vnd.github+json',
      Authorization: 'Bearer gh-token'
    })
  })

  it.each([
    ['still open at this commit', 200, pull('open')],
    ['from another branch', 200, pull('closed', 'head-sha', 'other')],
    [
      'from another repository',
      200,
      pull('closed', 'head-sha', 'feature', { full_name: 'other/repo' })
    ],
    ['from a deleted fork', 200, pull('closed', 'head-sha', 'feature', null)],
    ['that never existed', 404, undefined]
  ])('rejects a pull request %s', async (_, status, found) => {
    answers(status, found)
    expect(await pullRequestGone(base, head, 8)).toBe(false)
  })

  it('fails when GitHub can not say', async () => {
    answers(502)
    await expect(pullRequestGone(base, head, 8)).rejects.toThrow(
      'GitHub answered 502'
    )
  })
})
