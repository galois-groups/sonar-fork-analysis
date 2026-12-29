import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as fs from 'node:fs'
import * as core from '../__fixtures__/core.js'
import { exec, getExecOutput } from '../__fixtures__/exec.js'

const BWRAP = '/usr/bin/bwrap'
const SOURCES = '/etc/apt/sources.list.d/ubuntu.sources'
const RULE = '/etc/apparmor.d/bwrap-userns-restrict'
let present: Set<string>

vi.doMock('@actions/core', () => core)
vi.doMock('@actions/exec', () => ({ getExecOutput }))
vi.doMock('../src/program.js', () => ({ runProgram: exec }))
vi.doMock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof fs>()
  return {
    ...real,
    existsSync: (path: string) =>
      [BWRAP, SOURCES, RULE].includes(path)
        ? present.has(path)
        : real.existsSync(path)
  }
})
const { confined, sandboxReady, SANDBOX, scannerCommand, socketDirectory } =
  await import('../src/sandbox.js')

const VERSION = '99.0.0.1'
const saved = { ...process.env }

// Whether the sandbox works at each try.
const works = (...results: boolean[]): void => {
  for (const result of results)
    getExecOutput.mockResolvedValueOnce({
      exitCode: result ? 0 : 1,
      stdout: '',
      stderr: result ? '' : 'first line\nbwrap: not permitted\n'
    })
}
const rootCommands = (): string[] =>
  exec.mock.calls.map(([tool, args]) => {
    expect(tool).toBe('sudo')
    expect(args![0]).toBe('-n')
    return ['update', 'install', 'apparmor_parser'].find((word) =>
      args!.includes(word)
    )!
  })

describe.runIf(process.platform === 'linux')('sandboxReady', () => {
  beforeEach(() => {
    process.env.RUNNER_ENVIRONMENT = 'github-hosted'
    present = new Set([BWRAP, SOURCES])
    exec.mockResolvedValue(0)
  })
  afterEach(() => {
    process.env = { ...saved }
    vi.resetAllMocks()
  })

  it('is never used when the workflow turns it off', async () => {
    expect(await sandboxReady('false', VERSION)).toBe(false)
    expect(getExecOutput).not.toHaveBeenCalled()
    expect(core.warning).not.toHaveBeenCalled()
  })

  it('changes nothing where it works already', async () => {
    works(true)
    expect(await sandboxReady('auto', VERSION)).toBe(true)
    expect(exec).not.toHaveBeenCalled()
    const [tool, , options] = getExecOutput.mock.calls[0]
    expect(tool).toBe(BWRAP)
    // Programs in the sandbox can read this environment.
    expect(options!.env).toEqual({})
  })

  it("installs Bubblewrap from Ubuntu's own packages", async () => {
    present.delete(BWRAP)
    present.add(RULE)
    exec.mockImplementation(async (_, args) => {
      if (args!.includes('install')) present.add(BWRAP)
      return 0
    })
    works(true)

    expect(await sandboxReady('auto', VERSION)).toBe(true)
    expect(rootCommands()).toEqual(['update', 'install'])
    for (const [, args] of exec.mock.calls)
      expect(args).toEqual(
        expect.arrayContaining([
          `Dir::Etc::sourcelist=${SOURCES}`,
          'Dir::Etc::sourceparts=/dev/null'
        ])
      )
  })

  it('allows Bubblewrap to work where Ubuntu has no rule for it', async () => {
    works(false, true)

    expect(await sandboxReady('true', VERSION)).toBe(true)
    expect(rootCommands()).toEqual(['apparmor_parser'])
    expect(exec.mock.calls[0][2]!.input!.toString()).toContain(
      'profile sonar_fork_analysis_bwrap /usr/bin/bwrap flags=(unconfined)'
    )
  })

  it("leaves Ubuntu's own rule alone", async () => {
    present.add(RULE)
    works(false)

    expect(await sandboxReady('auto', VERSION)).toBe(false)
    expect(exec).not.toHaveBeenCalled()
  })

  it.each([undefined, 'self-hosted'])(
    "changes nothing on a runner that is not GitHub's (%s)",
    async (environment) => {
      if (environment === undefined) delete process.env.RUNNER_ENVIRONMENT
      else process.env.RUNNER_ENVIRONMENT = environment
      present.delete(BWRAP)

      expect(await sandboxReady('auto', VERSION)).toBe(false)
      expect(exec).not.toHaveBeenCalled()
      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining("/usr/bin/bwrap doesn't exist")
      )
    }
  )

  it('runs no apt where there are no packages of Ubuntu', async () => {
    present = new Set()
    expect(await sandboxReady('auto', VERSION)).toBe(false)
    expect(exec).not.toHaveBeenCalled()
  })

  it.each([
    ['fails', () => exec.mockResolvedValue(1)],
    ['is missing', () => exec.mockRejectedValue(new Error('no sudo'))]
  ])('goes on without it when sudo %s', async (_, break_) => {
    break_()
    present.delete(BWRAP)

    expect(await sandboxReady('auto', VERSION)).toBe(false)
    expect(rootCommands()).toEqual(['update'])
  })

  it('says why it does not work, or fails if the workflow needs it', async () => {
    works(false, false)
    expect(await sandboxReady('auto', VERSION)).toBe(false)
    expect(core.warning).toHaveBeenCalledWith(
      "The scanner runs without the sandbox, which doesn't work on this runner: bwrap: not permitted. Set sandbox to false to hide this warning."
    )

    works(false, false)
    await expect(sandboxReady('true', VERSION)).rejects.toThrow(
      "The sandbox doesn't work on this runner: bwrap: not permitted"
    )
  })

  it('takes a program that cannot start for one that does not work', async () => {
    present.add(RULE)
    getExecOutput.mockRejectedValueOnce(new Error('EACCES'))
    await expect(sandboxReady('true', VERSION)).rejects.toThrow('EACCES')
  })

  it('needs a scanner that reads its settings', async () => {
    await expect(sandboxReady('true', '1.0.0.1')).rejects.toThrow(
      'the scanner CLI 1.0.0.1 is too old for it'
    )
    expect(getExecOutput).not.toHaveBeenCalled()
  })
})

describe.runIf(process.platform === 'linux')('confined', () => {
  const { directory: temp } = socketDirectory()
  const values = (args: string[], option: string): string[][] =>
    args.flatMap((arg, at) =>
      arg === option ? [args.slice(at + 1, at + 3)] : []
    )

  it('gives a program only what it names', () => {
    const args = confined({
      temp,
      cwd: `${temp}/run`,
      readOnly: { '/inside': '/outside' },
      environment: { NAME: 'value', PATH: '/hostile' },
      command: ['program', 'argument']
    })

    for (const option of [
      '--unshare-all',
      '--disable-userns',
      '--die-with-parent',
      '--new-session',
      '--clearenv'
    ])
      expect(args).toContain(option)
    expect(values(args, '--setenv')).toEqual([
      ['NAME', 'value'],
      ['PATH', '/usr/local/bin:/usr/bin:/bin']
    ])
    expect(values(args, '--bind')).toEqual([
      [`${temp}/tmp`, '/tmp'],
      [temp, temp]
    ])
    expect(values(args, '--ro-bind')).toContainEqual(['/outside', '/inside'])
    expect(args.slice(-4)).toEqual([
      '--chdir',
      `${temp}/run`,
      'program',
      'argument'
    ])
  })

  it('starts the scanner through the relay', () => {
    const args = scannerCommand({
      temp,
      cwd: temp,
      readOnly: {},
      environment: {},
      socketDirectory: '/outside',
      command: ['scanner', '-Da=b']
    })

    expect(values(args, '--ro-bind')).toContainEqual(['/outside', '/proxy'])
    expect(args.slice(-4)).toEqual([
      '9000',
      '/proxy/socket',
      'scanner',
      '-Da=b'
    ])
    expect(SANDBOX).toEqual({ program: BWRAP, env: {} })
  })
})
