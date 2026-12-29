import * as core from '@actions/core'
import { getExecOutput } from '@actions/exec'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  rmSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { toolEnvironment } from './environment.js'
import { runProgram } from './program.js'
import { PROXY_PORT } from './proxy.js'
import { tempDirectory } from './run-common.js'
import { TESTED_VERSIONS } from './scanner.js'
import { warn } from './warnings.js'

// Runs the scanner with Bubblewrap, in a sandbox without a network, the job's environment or any file
// it doesn't need. Whether to use it depends on the runner and the workflow only, and is decided before
// the action reads anything from the pull request.

export type SandboxInput = 'auto' | 'true' | 'false'

const BWRAP = '/usr/bin/bwrap'
const UBUNTU_SOURCES = '/etc/apt/sources.list.d/ubuntu.sources'
// Ubuntu 26.04 has a rule of its own for bwrap. A second one for the same program would clash.
const UBUNTU_RULE = '/etc/apparmor.d/bwrap-userns-restrict'

// Ubuntu lets no program make a sandbox as a normal user, unless a rule like this one names it.
const APPARMOR_RULE = `abi <abi/4.0>,
include <tunables/global>
profile sonar_fork_analysis_bwrap ${BWRAP} flags=(unconfined) {
  userns,
}
`

// Only Ubuntu's own packages: another repository's failure can't matter. The lists of the others stay.
const APT = [
  'timeout',
  '180',
  'apt-get',
  '-o',
  `Dir::Etc::sourcelist=${UBUNTU_SOURCES}`,
  '-o',
  'Dir::Etc::sourceparts=/dev/null',
  '-o',
  'APT::Get::List-Cleanup=0',
  '-o',
  'DPkg::Lock::Timeout=60'
]

export type Confined = {
  // The one directory the command may write to.
  temp: string
  cwd: string
  // Files and directories it may read, by their path in the sandbox.
  readOnly: Record<string, string>
  environment: Record<string, string>
  command: string[]
}

// Where the relay finds the proxy's socket.
const SOCKET_DIRECTORY = '/proxy'
const SOCKET = 'socket'

function systemMounts(): string[] {
  const mounts = ['--ro-bind', '/usr', '/usr']
  // Links into /usr on most systems, directories on the others.
  for (const path of ['/bin', '/sbin', '/lib', '/lib64']) {
    const stats = lstatSync(path, { throwIfNoEntry: false })
    if (stats?.isSymbolicLink())
      mounts.push('--symlink', readlinkSync(path), path)
    else if (stats) mounts.push('--ro-bind', path, path)
  }
  for (const path of ['/etc/alternatives', '/etc/localtime'])
    mounts.push('--ro-bind-try', path, path)
  return [...mounts, '--proc', '/proc', '--dev', '/dev']
}

// The arguments of bwrap. Programs in the sandbox can read them, so they must hold no secret. They can
// also read the environment bwrap itself got, whatever --clearenv says: it must start with none.
export function confined({
  temp,
  cwd,
  readOnly,
  environment,
  command
}: Confined): string[] {
  const own = join(temp, 'tmp')
  mkdirSync(own, { recursive: true })
  return [
    '--unshare-all',
    // --disable-userns needs it named: no sandbox within the sandbox, which would have more rights.
    '--unshare-user',
    '--disable-userns',
    // A cancelled job takes the scanner with it.
    '--die-with-parent',
    '--new-session',
    '--clearenv',
    ...Object.entries({
      ...environment,
      PATH: '/usr/local/bin:/usr/bin:/bin'
    }).flatMap(([name, value]) => ['--setenv', name, value]),
    ...systemMounts(),
    '--bind',
    own,
    '/tmp',
    ...Object.entries(readOnly).flatMap(([path, source]) => [
      '--ro-bind',
      source,
      path
    ]),
    // After the others, which may hold it.
    '--bind',
    temp,
    temp,
    '--chdir',
    cwd,
    ...command
  ]
}

const RELAY = fileURLToPath(new URL('./relay.mjs', import.meta.url))

// The relay and the Node that runs it, which is the runner's own.
function relay(args: string[]): Pick<Confined, 'readOnly' | 'command'> {
  const node = realpathSync(process.execPath)
  return {
    readOnly: { [node]: node, [RELAY]: RELAY },
    command: [node, RELAY, String(PROXY_PORT), ...args]
  }
}

// The scanner's command line inside the sandbox, with the proxy's socket as its only way out.
export function scannerCommand(
  scan: Confined & { socketDirectory: string }
): string[] {
  const { readOnly, command } = relay([
    `${SOCKET_DIRECTORY}/${SOCKET}`,
    ...scan.command
  ])
  return confined({
    ...scan,
    readOnly: {
      ...scan.readOnly,
      ...readOnly,
      [SOCKET_DIRECTORY]: scan.socketDirectory
    },
    command
  })
}

// Of its own, as a socket's path may only have some 100 characters.
export function socketDirectory(): { directory: string; socket: string } {
  const directory = mkdtempSync(join(tmpdir(), 'sonar-proxy-'))
  return { directory, socket: join(directory, SOCKET) }
}

// Runs bwrap itself without any environment: see confined().
export const SANDBOX = { program: BWRAP, env: {} }

// Why the sandbox doesn't work here, if it doesn't.
async function problem(): Promise<string | undefined> {
  if (!existsSync(BWRAP)) return `${BWRAP} doesn't exist`
  const temp = tempDirectory()
  try {
    const { exitCode, stdout, stderr } = await getExecOutput(
      SANDBOX.program,
      confined({ temp, cwd: temp, environment: {}, ...relay([]) }),
      { env: SANDBOX.env, ignoreReturnCode: true, silent: true }
    )
    if (exitCode === 0) return undefined
    return (
      `${stdout}\n${stderr}`.trim().split('\n').at(-1) ||
      `it ended with ${String(exitCode)}`
    )
  } catch (error) {
    return (error as Error).message
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

// Fails instead of asking for a password.
async function asRoot(command: string[], input?: string): Promise<boolean> {
  try {
    const exitCode = await runProgram('sudo', ['-n', ...command], {
      env: toolEnvironment(),
      ignoreReturnCode: true,
      ...(input === undefined ? {} : { input: Buffer.from(input) })
    })
    return exitCode === 0
  } catch {
    // No sudo here, such as in a container.
    return false
  }
}

async function install(): Promise<void> {
  if (!existsSync(UBUNTU_SOURCES)) return
  if (await asRoot([...APT, 'update']))
    await asRoot([
      'env',
      'DEBIAN_FRONTEND=noninteractive',
      // It would look for services to restart, the runner's own among them.
      'NEEDRESTART_SUSPEND=1',
      ...APT,
      'install',
      '-y',
      '--no-install-recommends',
      'bubblewrap'
    ])
}

// GitHub throws its own runners away after the job. Nobody else's machine gets changed.
async function setUp(first: string): Promise<string | undefined> {
  if (process.env.RUNNER_ENVIRONMENT !== 'github-hosted') return first
  let why: string | undefined = first
  if (!existsSync(BWRAP)) {
    core.info('Installing Bubblewrap from Ubuntu')
    await install()
    why = await problem()
  }
  if (why !== undefined && existsSync(BWRAP) && !existsSync(UBUNTU_RULE)) {
    core.info('Allowing Bubblewrap to make a sandbox')
    if (await asRoot(['apparmor_parser', '--replace'], APPARMOR_RULE))
      why = await problem()
  }
  return why
}

function tooOld(version: string): boolean {
  const [oldest = ''] = TESTED_VERSIONS
  return version.localeCompare(oldest, 'en', { numeric: true }) < 0
}

async function unavailable(
  scannerVersion: string
): Promise<string | undefined> {
  if (process.platform !== 'linux') return 'it needs Linux'
  if (tooOld(scannerVersion))
    return `the scanner CLI ${scannerVersion} is too old for it`
  const why = await problem()
  return why === undefined ? undefined : setUp(why)
}

export async function sandboxReady(
  input: SandboxInput,
  scannerVersion: string
): Promise<boolean> {
  if (input === 'false') return false
  const why = await unavailable(scannerVersion)
  if (why === undefined) return true
  if (input === 'true')
    throw new Error(`The sandbox doesn't work on this runner: ${why}`)
  warn(
    `The scanner runs without the sandbox, which doesn't work on this runner: ${why}. Set sandbox to false to hide this warning.`
  )
  return false
}
