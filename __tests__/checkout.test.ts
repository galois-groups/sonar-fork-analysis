import { test } from '@fast-check/vitest'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as fc from 'fast-check'
import * as core from '../__fixtures__/core.js'
import { windows } from '../__fixtures__/platform.js'

vi.doMock('@actions/core', () => core)

const {
  checkoutCommit,
  cleanUpCheckout,
  prepareCheckout,
  sameRepository,
  verifyCheckout
} = await import('../src/checkout.js')
const { redacted } = await import('../src/secrets.js')

let root: string
let server: string
let workspace: string
let first: string
let second: string
let forked: string

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
    { cwd, encoding: 'utf8', timeout: 60_000 }
  ).trim()
}

// A served repository and an empty workspace for each test of the calling describe.
function withServedRepository(): void {
  beforeEach(servedRepository)
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
    delete process.env.GITHUB_WORKSPACE
  })
}

function servedRepository(): void {
  vi.resetAllMocks()
  root = mkdtempSync(join(tmpdir(), 'checkout-'))
  // Serves owner/repo from disk, standing in for https://github.com/owner/repo.
  server = join(root, 'server')
  const source = join(root, 'source')
  mkdirSync(source)
  git(source, 'init', '--quiet', '--initial-branch=main')
  writeFileSync(join(source, 'App.java'), 'class App {}')
  git(source, 'add', '.')
  git(source, 'commit', '--quiet', '-m', 'first')
  first = git(source, 'rev-parse', 'HEAD')
  writeFileSync(join(source, 'App.java'), 'class App { int x; }')
  git(source, 'commit', '--quiet', '-am', 'second')
  second = git(source, 'rev-parse', 'HEAD')
  git(root, 'clone', '--quiet', '--bare', source, join(server, 'owner', 'repo'))
  // A fork whose main is the pull request's head, the usual shape of a fork's pull request.
  writeFileSync(join(source, 'App.java'), 'class App { int y; }')
  git(source, 'commit', '--quiet', '-am', 'fork change')
  forked = git(source, 'rev-parse', 'HEAD')
  git(
    root,
    'clone',
    '--quiet',
    '--bare',
    source,
    join(server, 'forker', 'repo')
  )
  workspace = join(root, 'workspace')
  mkdirSync(workspace)
}

// Serves the same repositories over HTTP through git http-backend, and notes the Authorization
// header of every request.
async function httpServer(): Promise<{
  url: string
  authorizations: (string | undefined)[]
  close: () => Promise<void>
}> {
  const authorizations: (string | undefined)[] = []
  const http = createServer((request, response) => {
    authorizations.push(request.headers.authorization)
    const url = new URL(request.url ?? '/', 'http://localhost')
    const backend = spawn('git', ['http-backend'], {
      timeout: 60_000,
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: server,
        GIT_HTTP_EXPORT_ALL: '1',
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: request.method ?? 'GET',
        CONTENT_TYPE: request.headers['content-type'] ?? '',
        HTTP_CONTENT_ENCODING: request.headers['content-encoding'] ?? ''
      }
    })
    request.pipe(backend.stdin)
    const chunks: Buffer[] = []
    backend.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    backend.on('close', () => {
      // CGI output: headers, a blank line, then the body.
      const output = Buffer.concat(chunks)
      const end = output.indexOf('\r\n\r\n')
      const headers: Record<string, string> = {}
      let status = 200
      for (const line of output.subarray(0, end).toString().split('\r\n')) {
        const colon = line.indexOf(': ')
        const [name, value] = [line.slice(0, colon), line.slice(colon + 2)]
        if (name.toLowerCase() === 'status') status = Number.parseInt(value)
        else headers[name] = value
      }
      response.writeHead(status, headers).end(output.subarray(end + 4))
    })
  })
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  const { port } = http.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${String(port)}`,
    authorizations,
    close: () =>
      new Promise((resolve) => {
        http.close(() => {
          resolve()
        })
      })
  }
}

// Built the way the action builds it: the server's URL, then the repository.
function origin(): string {
  return `file://${server}/owner/repo`
}

describe('checkoutCommit', () => {
  withServedRepository()

  const checkout = { repository: 'owner/repo', token: 'a-token' }

  it('checks out the exact commit with its history and no stored credentials', async () => {
    await checkoutCommit(workspace, {
      ...checkout,
      serverUrl: `file://${server}`,
      sha: first
    })

    expect(git(workspace, 'rev-parse', 'HEAD')).toBe(first)
    expect(git(workspace, 'rev-parse', '--is-shallow-repository')).toBe('false')
    // The header git sends, which a failure's summary must not show either.
    const header = Buffer.from('x-access-token:a-token').toString('base64')
    expect(core.setSecret).toHaveBeenCalledWith(header)
    expect(redacted(`basic ${header}`)).toBe('basic ***')
    await expect(
      verifyCheckout(workspace, first, origin(), false)
    ).resolves.toBeUndefined()
  })

  it("takes a fork's commit from this repository, along with its branches", async () => {
    // GitHub keeps a copy of every pull request's head in the base repository.
    git(
      root,
      '--git-dir',
      join(server, 'forker', 'repo'),
      'push',
      '--quiet',
      join(server, 'owner', 'repo'),
      `${forked}:refs/pull/1/head`
    )
    rmSync(join(server, 'forker'), { recursive: true })

    await checkoutCommit(workspace, {
      ...checkout,
      serverUrl: `file://${server}`,
      sha: forked
    })

    expect(git(workspace, 'rev-parse', 'HEAD')).toBe(forked)
    expect(git(workspace, 'rev-parse', 'refs/remotes/origin/main')).toBe(second)
  })

  it('runs git without a password prompt or git-lfs downloads', async () => {
    const clone = join(root, 'clone')
    git(root, 'clone', '--quiet', join(server, 'owner', 'repo'), clone)
    writeFileSync(join(clone, '.gitattributes'), 'probe.txt filter=probe\n')
    writeFileSync(join(clone, 'probe.txt'), 'content\n')
    git(clone, 'add', '.')
    git(clone, 'commit', '--quiet', '-m', 'probe')
    git(clone, 'push', '--quiet', 'origin', 'HEAD:main')
    // Stands in for git-lfs, which reads GIT_LFS_SKIP_SMUDGE. It writes down the values git hands it.
    Object.assign(process.env, {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'filter.probe.smudge',
      GIT_CONFIG_VALUE_0:
        'cat >/dev/null; echo "$GIT_LFS_SKIP_SMUDGE $GIT_TERMINAL_PROMPT"'
    })
    try {
      await checkoutCommit(workspace, {
        ...checkout,
        serverUrl: `file://${server}`,
        sha: git(clone, 'rev-parse', 'HEAD')
      })
    } finally {
      for (const name of [
        'GIT_CONFIG_COUNT',
        'GIT_CONFIG_KEY_0',
        'GIT_CONFIG_VALUE_0'
      ])
        Reflect.deleteProperty(process.env, name)
    }

    expect(readFileSync(join(workspace, 'probe.txt'), 'utf8').trim()).toBe(
      '1 0'
    )
  })

  it('never fetches from the fork', async () => {
    await expect(
      checkoutCommit(workspace, {
        ...checkout,
        serverUrl: `file://${server}`,
        sha: forked
      })
    ).rejects.toThrow(/^git fetch failed with exit code \d+: \S.*\S$/s)
  })

  it('sends the token to the server with every request, and nothing without one', async () => {
    const http = await httpServer()
    try {
      await checkoutCommit(workspace, {
        ...checkout,
        serverUrl: http.url,
        sha: first
      })
      const header = Buffer.from('x-access-token:a-token').toString('base64')
      expect(http.authorizations.length).toBeGreaterThan(0)
      expect(new Set(http.authorizations)).toEqual(new Set([`basic ${header}`]))

      rmSync(workspace, { recursive: true })
      mkdirSync(workspace)
      http.authorizations.length = 0
      vi.resetAllMocks()
      await checkoutCommit(workspace, {
        ...checkout,
        token: '',
        serverUrl: http.url,
        sha: first
      })
      expect(http.authorizations.length).toBeGreaterThan(0)
      expect(new Set(http.authorizations)).toEqual(new Set([undefined]))
      expect(core.setSecret).not.toHaveBeenCalled()
    } finally {
      await http.close()
    }
  })
})

describe('prepareCheckout', () => {
  withServedRepository()

  const checkout = { repository: 'owner/repo', token: 'a-token' }

  it('checks out an empty workspace itself, and notes it for the clean-up', async () => {
    await expect(
      prepareCheckout(workspace, {
        ...checkout,
        serverUrl: `file://${server}`,
        sha: first
      })
    ).resolves.toBe(false)

    expect(git(workspace, 'rev-parse', 'HEAD')).toBe(first)
    expect(core.saveState).toHaveBeenCalledWith('own-checkout', 'true')
  })

  it('takes the checkout already in the workspace as it is', async () => {
    git(root, 'clone', '--quiet', origin(), workspace)

    await expect(
      prepareCheckout(workspace, {
        ...checkout,
        serverUrl: `file://${server}`,
        sha: first
      })
    ).resolves.toBe(true)

    expect(git(workspace, 'rev-parse', 'HEAD')).toBe(second)
    expect(core.saveState).not.toHaveBeenCalled()
  })

  it('refuses files without a checkout', async () => {
    writeFileSync(join(workspace, 'pom.xml'), '')

    await expect(
      prepareCheckout(workspace, {
        ...checkout,
        serverUrl: `file://${server}`,
        sha: first
      })
    ).rejects.toThrow(
      /holds files but no checkout: .* On a self-hosted runner, another job may have left its files in the workspace: empty it before the action$/
    )
  })

  it('refuses a workspace that is only a directory in a repository further up', async () => {
    git(root, 'init', '--quiet')
    writeFileSync(join(workspace, 'pom.xml'), '')

    await expect(
      prepareCheckout(workspace, {
        ...checkout,
        serverUrl: `file://${server}`,
        sha: first
      })
    ).rejects.toThrow(/holds files but no checkout/)
  })

  it("refuses a .git that git doesn't take for a repository, with one further up", async () => {
    git(root, 'init', '--quiet')
    mkdirSync(join(workspace, '.git'))

    await expect(
      prepareCheckout(workspace, {
        ...checkout,
        serverUrl: `file://${server}`,
        sha: first
      })
    ).rejects.toThrow(/holds files but no checkout/)
  })

  it("says why it can't tell whether the workspace holds a checkout", async () => {
    writeFileSync(join(workspace, '.git'), 'not a gitfile')

    // git's own words follow, in the runner's language.
    await expect(
      prepareCheckout(workspace, {
        ...checkout,
        serverUrl: `file://${server}`,
        sha: first
      })
    ).rejects.toThrow(
      /Could not tell whether the workspace holds a checkout: \S.*\S$/s
    )
  })
})

describe('cleanUpCheckout', () => {
  withServedRepository()

  beforeEach(() => {
    process.env.GITHUB_WORKSPACE = workspace
    git(root, 'clone', '--quiet', origin(), workspace)
    mkdirSync(join(workspace, 'target', 'classes'), { recursive: true })
    writeFileSync(join(workspace, 'target', 'classes', 'App.class'), '')
  })

  it('empties the workspace after its own checkout', () => {
    core.getState.mockReturnValue('true')

    cleanUpCheckout()

    expect(existsSync(workspace)).toBe(true)
    expect(readdirSync(workspace)).toEqual([])
  })

  it.skipIf(windows)('removes what it can when an entry resists', () => {
    core.getState.mockReturnValue('true')
    const locked = join(workspace, 'locked')
    mkdirSync(locked)
    writeFileSync(join(locked, 'file'), '')
    chmodSync(locked, 0o555)
    try {
      cleanUpCheckout()
    } finally {
      chmodSync(locked, 0o755)
    }

    expect(readdirSync(workspace)).toEqual(['locked'])
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('Could not clean up the workspace')
    )
  })

  it("warns when it can't read the workspace", () => {
    core.getState.mockReturnValue('true')
    process.env.GITHUB_WORKSPACE = join(root, 'missing')

    cleanUpCheckout()

    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('Could not clean up the workspace')
    )
  })

  it("leaves a checkout that isn't its own", () => {
    core.getState.mockReturnValue('')

    cleanUpCheckout()

    expect(readdirSync(workspace).sort()).toEqual([
      '.git',
      'App.java',
      'target'
    ])
  })
})

describe('verifyCheckout', () => {
  withServedRepository()

  function clone(...args: string[]): void {
    git(root, 'clone', '--quiet', ...args, origin(), workspace)
  }

  it('rejects a checkout of another commit', async () => {
    clone()
    await expect(
      verifyCheckout(workspace, first, origin(), true)
    ).rejects.toThrow(/check out that commit/)
  })

  it('rejects a shallow checkout', async () => {
    clone('--depth=1')
    const head = git(workspace, 'rev-parse', 'HEAD')
    await expect(
      verifyCheckout(workspace, head, origin(), true)
    ).rejects.toThrow(/fetch-depth 0/)
  })

  it('rejects persisted credentials', async () => {
    clone()
    git(
      workspace,
      'config',
      'http.https://github.com/.extraheader',
      'AUTHORIZATION: basic secret'
    )
    const head = git(workspace, 'rev-parse', 'HEAD')
    await expect(
      verifyCheckout(workspace, head, origin(), true)
    ).rejects.toThrow(/persist-credentials false/)
  })

  it('rejects credentials in an included config file', async () => {
    clone()
    const included = join(root, 'credentials.config')
    writeFileSync(
      included,
      '[http "https://github.com/"]\n\textraheader = AUTHORIZATION: basic secret\n'
    )
    git(workspace, 'config', 'include.path', included)
    const head = git(workspace, 'rev-parse', 'HEAD')
    await expect(
      verifyCheckout(workspace, head, origin(), true)
    ).rejects.toThrow(/persist-credentials false/)
  })

  it('accepts the origin with .git or in another case', async () => {
    clone()
    git(
      workspace,
      'remote',
      'set-url',
      'origin',
      `${origin().toUpperCase()}.git`
    )
    const head = git(workspace, 'rev-parse', 'HEAD')
    await expect(
      verifyCheckout(workspace, head, origin(), true)
    ).resolves.toBeUndefined()
  })

  it('rejects a checkout whose origin is another repository', async () => {
    clone()
    git(
      workspace,
      'remote',
      'set-url',
      'origin',
      `file://${join(server, 'forker', 'repo')}`
    )
    const head = git(workspace, 'rev-parse', 'HEAD')
    await expect(
      verifyCheckout(workspace, head, origin(), true)
    ).rejects.toThrow(/origin is not/)
  })

  it.each([
    [
      'an added file',
      () => {
        writeFileSync(join(workspace, 'extra.txt'), '')
      },
      'extra.txt'
    ],
    [
      'an ignored file',
      () => {
        writeFileSync(
          join(workspace, '.git', 'info', 'exclude'),
          'ignored.txt\n'
        )
        writeFileSync(join(workspace, 'ignored.txt'), '')
      },
      'ignored.txt'
    ],
    [
      'a changed file',
      () => {
        writeFileSync(join(workspace, 'App.java'), 'class Changed {}')
      },
      'App.java'
    ]
  ])('rejects %s', async (_name, change, file) => {
    clone()
    change()
    const head = git(workspace, 'rev-parse', 'HEAD')
    await expect(
      verifyCheckout(workspace, head, origin(), true)
    ).rejects.toThrow(`such as ${file}`)
  })

  // Failing, it would print no changed files, and the check would pass.
  it('fails when git status fails', async () => {
    clone()
    writeFileSync(join(workspace, '.git', 'index'), 'corrupt')
    const head = git(workspace, 'rev-parse', 'HEAD')
    await expect(
      verifyCheckout(workspace, head, origin(), true)
    ).rejects.toThrow(/^git status failed with exit code \d+: \S.*\S$/s)
  })

  it('trusts its own checkout to hold the commit alone', async () => {
    clone()
    writeFileSync(join(workspace, 'extra.txt'), '')
    const head = git(workspace, 'rev-parse', 'HEAD')
    await expect(
      verifyCheckout(workspace, head, origin(), false)
    ).resolves.toBeUndefined()
  })

  it.each([
    'https://github.com/owner/repo.git',
    'git@github.com:owner/repo.git',
    'ssh://git@github.com/owner/repo',
    'ssh://git@github.com:22/Owner/Repo.git/'
  ])('takes %s for the repository', async (url) => {
    clone()
    git(workspace, 'remote', 'set-url', 'origin', url)
    const head = git(workspace, 'rev-parse', 'HEAD')
    await expect(
      verifyCheckout(workspace, head, 'https://github.com/owner/repo', true)
    ).resolves.toBeUndefined()
  })

  it.each([
    'git@github.com:forker/repo.git',
    'https://github.example.com/owner/repo'
  ])("doesn't take %s for the repository", async (url) => {
    clone()
    git(workspace, 'remote', 'set-url', 'origin', url)
    const head = git(workspace, 'rev-parse', 'HEAD')
    await expect(
      verifyCheckout(workspace, head, 'https://github.com/owner/repo', true)
    ).rejects.toThrow(/origin is not/)
  })

  it.each([
    'https://x-access-token:secret@github.com/owner/repo',
    'http://user:secret@github.com/owner/repo'
  ])('rejects credentials in the origin URL, such as %s', async (url) => {
    clone()
    git(workspace, 'remote', 'set-url', 'origin', url)
    const head = git(workspace, 'rev-parse', 'HEAD')
    await expect(
      verifyCheckout(workspace, head, 'https://github.com/owner/repo', true)
    ).rejects.toThrow(/origin holds credentials/)
  })
})

describe('sameRepository', () => {
  type Repository = { host: string; owner: string; name: string }

  const repository: fc.Arbitrary<Repository> = fc.record({
    host: fc.domain(),
    owner: fc.stringMatching(/^[a-z\d][a-z\d-]{0,15}$/),
    name: fc
      .stringMatching(/^[\w.-]{1,15}$/)
      .filter((name) => !/^\.{1,2}$/.test(name) && !/\.git$/i.test(name))
  })

  // How git may hold a repository's URL: any of these forms, case, port, .git and trailing slashes.
  function written({ host, owner, name }: Repository): fc.Arbitrary<string> {
    const path = `${owner}/${name}`
    return fc
      .record({
        form: fc.constantFrom(
          `https://${host}/${path}`,
          `git@${host}:${path}`,
          `ssh://git@${host}/${path}`
        ),
        port: fc.option(fc.integer({ min: 1, max: 65_535 }), {
          nil: undefined
        }),
        dotGit: fc.boolean(),
        slashes: fc.integer({ min: 0, max: 2 }),
        upper: fc.array(fc.boolean(), { minLength: 64, maxLength: 64 })
      })
      .map(({ form, port, dotGit, slashes, upper }) => {
        let url =
          port === undefined || form.startsWith('git@')
            ? form
            : form.replace(host, `${host}:${port}`)
        url += (dotGit ? '.git' : '') + '/'.repeat(slashes)
        return url.replace(/./g, (char, offset: number) =>
          upper[offset % upper.length] ? char.toUpperCase() : char
        )
      })
  }

  const expected = ({ host, owner, name }: Repository) =>
    `https://${host}/${owner}/${name}`

  test.prop(
    [repository.chain((repo) => written(repo).map((url) => ({ repo, url })))],
    { numRuns: 1000 }
  )('takes every form of the repository for it', ({ repo, url }) => {
    expect(sameRepository(url, expected(repo))).toBe(true)
  })

  // Another repository differs in one part only: random pairs differ in all three, and would pass
  // even with a comparison that ignored one of them.
  const neighbour = fc
    .tuple(
      repository,
      repository,
      fc.constantFrom('host', 'owner', 'name') as fc.Arbitrary<keyof Repository>
    )
    .filter(([a, b, part]) => a[part].toLowerCase() !== b[part].toLowerCase())
    .map(([a, b, part]) => ({ a, other: { ...a, [part]: b[part] } }))

  test.prop(
    [
      neighbour.chain(({ a, other }) =>
        written(other).map((url) => ({ a, url }))
      )
    ],
    { numRuns: 1000 }
  )('never takes another repository for it, in any form', ({ a, url }) => {
    expect(sameRepository(url, expected(a))).toBe(false)
  })
})
