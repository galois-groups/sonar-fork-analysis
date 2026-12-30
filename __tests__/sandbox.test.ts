import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, realpathSync } from 'node:fs'
import type * as fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import * as core from '../__fixtures__/core.js'
import { exec, getExecOutput } from '../__fixtures__/exec.js'

const BWRAP = '/usr/bin/bwrap'
const SOURCES = '/etc/apt/sources.list.d/ubuntu.sources'
const RULE = '/etc/apparmor.d/bwrap-userns-restrict'
let present: Set<string>
// What stands at the system's paths, instead of this machine's: a link's target, or a directory.
let system: Record<string, string | undefined> | undefined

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
        : real.existsSync(path),
    lstatSync: ((path: string, options?: fs.StatSyncOptions) => {
      if (!system) return real.lstatSync(path, options)
      if (path in system)
        return Object.assign(real.lstatSync('/usr'), {
          isSymbolicLink: () => system?.[path] !== undefined
        })
      if (options?.throwIfNoEntry === false) return undefined
      throw new Error('ENOENT')
    }) as typeof fs.lstatSync,
    readlinkSync: ((path: string) =>
      system ? system[path] : real.readlinkSync(path)) as typeof fs.readlinkSync
  }
})
const { confined, sandboxReady, SANDBOX, scannerCommand } =
  await import('../src/sandbox.js')
const { socketDirectory } = await import('../src/socket-directory.js')
const { TESTED_VERSIONS } = await import('../src/scanner.js')

const VERSION = '99.0.0.1'
const saved = { ...process.env }

const APT = [
  'timeout',
  '180',
  'apt-get',
  '-o',
  `Dir::Etc::sourcelist=${SOURCES}`,
  '-o',
  'Dir::Etc::sourceparts=/dev/null',
  '-o',
  'APT::Get::List-Cleanup=0',
  '-o',
  'DPkg::Lock::Timeout=60'
]

// Whether the sandbox works at each try.
const works = (...results: boolean[]): void => {
  for (const result of results)
    getExecOutput.mockResolvedValueOnce({
      exitCode: result ? 0 : 1,
      stdout: '',
      stderr: result ? '' : 'first line\nsecond line\nbwrap: not permitted\n'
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
    const [tool, args, options] = getExecOutput.mock.calls[0]
    expect(tool).toBe(BWRAP)
    expect(args!.at(-1)).toBe('9000')
    // Programs in the sandbox can read this environment.
    expect(options).toEqual({ env: {}, ignoreReturnCode: true, silent: true })
    const temp = args![args!.indexOf('--chdir') + 1]
    expect(temp).not.toBe('')
    expect(existsSync(temp)).toBe(false)
  })

  it("installs Bubblewrap from Ubuntu's own packages", async () => {
    present.delete(BWRAP)
    exec.mockImplementation(async (_, args) => {
      if (args!.includes('install')) present.add(BWRAP)
      return 0
    })
    works(true)

    expect(await sandboxReady('auto', VERSION)).toBe(true)
    expect(rootCommands()).toEqual(['update', 'install'])
    expect(exec.mock.calls.map(([, args]) => args)).toEqual([
      ['-n', ...APT, 'update'],
      [
        '-n',
        'env',
        'DEBIAN_FRONTEND=noninteractive',
        'NEEDRESTART_SUSPEND=1',
        ...APT,
        'install',
        '-y',
        '--no-install-recommends',
        'bubblewrap'
      ]
    ])
    expect(core.info.mock.calls).toEqual([
      ['Installing Bubblewrap from Ubuntu']
    ])
  })

  it('allows Bubblewrap to work where Ubuntu has no rule for it', async () => {
    works(false, true)

    expect(await sandboxReady('true', VERSION)).toBe(true)
    expect(rootCommands()).toEqual(['apparmor_parser'])
    expect(core.info.mock.calls).toEqual([
      ['Allowing Bubblewrap to make a sandbox']
    ])
    const [, args, options] = exec.mock.calls[0]
    expect(args).toEqual(['-n', 'apparmor_parser', '--replace'])
    expect(options!.ignoreReturnCode).toBe(true)
    expect(options!.input!.toString()).toContain(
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

  it('says how it ended when it says nothing else', async () => {
    present.add(RULE)
    getExecOutput.mockResolvedValueOnce({ exitCode: 3, stdout: '', stderr: '' })
    await expect(sandboxReady('true', VERSION)).rejects.toThrow(
      'it ended with 3'
    )
  })

  it.each([TESTED_VERSIONS[0], '10.0.0.1'])(
    'works with the scanner CLI %s',
    async (version) => {
      works(true)
      expect(await sandboxReady('true', version)).toBe(true)
    }
  )

  it('needs Linux', async () => {
    const platform = vi
      .spyOn(process, 'platform', 'get')
      .mockReturnValue('darwin')
    await expect(sandboxReady('true', VERSION)).rejects.toThrow(
      'it needs Linux'
    )
    platform.mockRestore()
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
  afterEach(() => {
    system = undefined
  })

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

  it.each<[string, Record<string, string | undefined>, string[]]>([
    [
      'links',
      {
        '/bin': 'usr/bin',
        '/sbin': 'usr/sbin',
        '/lib': 'usr/lib',
        '/lib64': 'usr/lib64'
      },
      [
        ...['--symlink', 'usr/bin', '/bin'],
        ...['--symlink', 'usr/sbin', '/sbin'],
        ...['--symlink', 'usr/lib', '/lib'],
        ...['--symlink', 'usr/lib64', '/lib64']
      ]
    ],
    [
      'directories, or not there',
      { '/bin': undefined, '/lib': undefined },
      [...['--ro-bind', '/bin', '/bin'], ...['--ro-bind', '/lib', '/lib']]
    ]
  ])('shows the system where its paths are %s', (_, paths, mounts) => {
    system = paths
    const args = confined({
      temp,
      cwd: temp,
      readOnly: {},
      environment: {},
      command: []
    })
    expect(
      args.slice(args.indexOf('/usr') - 1, args.indexOf('--bind'))
    ).toEqual([
      ...['--ro-bind', '/usr', '/usr'],
      ...mounts,
      ...['--ro-bind-try', '/etc/alternatives', '/etc/alternatives'],
      ...['--ro-bind-try', '/etc/localtime', '/etc/localtime'],
      ...['--proc', '/proc'],
      ...['--dev', '/dev']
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

    const node = realpathSync(process.execPath)
    const relay = fileURLToPath(new URL('../src/relay.mjs', import.meta.url))
    for (const mount of [
      ['/outside', '/proxy'],
      [node, node],
      [relay, relay]
    ])
      expect(values(args, '--ro-bind')).toContainEqual(mount)
    expect(args.slice(-6)).toEqual([
      node,
      relay,
      '9000',
      '/proxy/socket',
      'scanner',
      '-Da=b'
    ])
    expect(SANDBOX).toEqual({ program: BWRAP, env: {} })
  })
})
