import { beforeEach, afterEach, vi } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as artifact from '../__fixtures__/artifact.js'
import * as core from '../__fixtures__/core.js'
import { exec, getExecOutput } from '../__fixtures__/exec.js'
import { request } from '../__fixtures__/http.js'
import { parseProperties } from '../src/properties.js'

// Runs the whole action with the tools, GitHub and the server faked. Mocks must be declared before
// the module under test is imported, so the tests take run from here.
vi.doMock('@actions/core', () => core)
vi.doMock('@actions/exec', () => ({ getExecOutput }))
vi.doMock('../src/program.js', () => ({ runProgram: exec }))
vi.doMock('../src/http.js', () => ({ request }))
export const installScanner = vi.fn<(version?: string) => Promise<string>>(
  async () => '/opt/sonar-scanner/bin/sonar-scanner'
)
vi.doMock('../src/scanner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/scanner.js')>()),
  installScanner
}))
vi.doMock('@actions/artifact', () => artifact)
export const sandboxReady = vi.fn<
  typeof import('../src/sandbox.js').sandboxReady
>(async (input) => input === 'true')
vi.doMock('../src/sandbox.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/sandbox.js')>()),
  sandboxReady
}))
// The server's languages, which the analysis asks for.
export const serverLanguages = vi.fn(async () => ['java', 'ts', 'php', 'rust'])
// What the scanner says in simulation mode.
export const resolvedSettings = vi.fn<
  typeof import('../src/languages.js').resolvedSettings
>(async (_scanner, [file = '']) => ({
  server: { host: 'https://sonarcloud.io', api: 'https://api.sonarcloud.io' },
  settings: parseProperties(
    readFileSync(file.replace('-Dproject.settings=', ''), 'utf8')
  )
}))
vi.doMock('../src/languages.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/languages.js')>()),
  resolvedSettings,
  serverLanguages
}))

export const { run } = await import('../src/main.js')
export const { NO_FILE } = await import('../src/languages.js')
export const { escaped } = await import('../src/summary.js')
export const { DEFAULT_VERSION } = await import('../src/scanner.js')

export const TOKEN = 'sqa_not_a_real_token'
export let project: string
export let inputs: Record<string, string>

// What the runner gives an action: its inputs, as INPUT_ and the input's name, which a step doesn't
// get, and the runtime's tokens.
export function runAsAction(): void {
  process.env['INPUT_SONAR-TOKEN'] = TOKEN
  process.env['INPUT_GITHUB-TOKEN'] = 'gh-token'
  process.env.ACTIONS_RUNTIME_TOKEN = 'runtime'
  process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = 'oidc'
  process.env.GITHUB_STEP_SUMMARY = join(project, 'summary.md')
}

// What the run wrote to its job summary.
export function summary(): string {
  const path = join(project, 'summary.md')
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

export function inputVariables(env: Record<string, string>): string[] {
  return Object.keys(env).filter((name) => name.startsWith('INPUT_'))
}

let analyses = 0

export function writeReport(directory: string): void {
  mkdirSync(join(directory, 'target', 'sonar'), { recursive: true })
  writeFileSync(
    join(directory, 'target', 'sonar', 'report-task.txt'),
    `ceTaskId=${++analyses}\n`
  )
}

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), 'main-'))
  writeFileSync(join(project, 'pom.xml'), '')
  inputs = {
    mode: 'auto',
    'working-directory': project,
    'project-key': 'key',
    'sonar-token': TOKEN,
    sandbox: 'false'
  }
  core.getInput.mockImplementation((name) => inputs[name] ?? '')
  core.getMultilineInput.mockImplementation((name) =>
    (inputs[name] ?? '').split('\n').filter((line) => line !== '')
  )
  process.env.GITHUB_EVENT_NAME = 'push'
})

afterEach(() => {
  vi.resetAllMocks()
  rmSync(project, { recursive: true, force: true })
})
