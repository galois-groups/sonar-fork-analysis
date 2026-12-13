import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import * as artifact from '../__fixtures__/artifact.js'
import * as core from '../__fixtures__/core.js'
import { linux } from '../__fixtures__/platform.js'
import { exec, getExecOutput } from '../__fixtures__/exec.js'
import { answer, request } from '../__fixtures__/http.js'
import { parseProperties } from '../src/properties.js'

// Mocks must be declared before the module under test is imported.
vi.doMock('@actions/core', () => core)
vi.doMock('@actions/exec', () => ({ getExecOutput }))
vi.doMock('../src/program.js', () => ({ runProgram: exec }))
vi.doMock('../src/http.js', () => ({ request }))
const installScanner = vi.fn<(version?: string) => Promise<string>>(
  async () => '/opt/sonar-scanner/bin/sonar-scanner'
)
vi.doMock('../src/scanner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/scanner.js')>()),
  installScanner
}))
vi.doMock('@actions/artifact', () => artifact)
// The server's languages, which the analysis asks for.
const serverLanguages = vi.fn(async () => ['java', 'ts', 'php', 'rust'])
// The server the scanner names in simulation mode.
const scannerServer = vi.fn<typeof import('../src/languages.js').scannerServer>(
  async () => 'https://sonarcloud.io'
)
vi.doMock('../src/languages.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/languages.js')>()),
  scannerServer,
  serverLanguages
}))

const { run } = await import('../src/main.js')
const { NO_FILE } = await import('../src/languages.js')
const { escaped } = await import('../src/summary.js')
const { DEFAULT_VERSION } = await import('../src/scanner.js')

const TOKEN = 'sqa_not_a_real_token'
let project: string
let inputs: Record<string, string>

let analyses = 0

// What the runner gives an action: its inputs, as INPUT_ and the input's name, which a step doesn't
// get, and the runtime's tokens.
function runAsAction(): void {
  process.env['INPUT_SONAR-TOKEN'] = TOKEN
  process.env['INPUT_GITHUB-TOKEN'] = 'gh-token'
  process.env.ACTIONS_RUNTIME_TOKEN = 'runtime'
  process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = 'oidc'
  process.env.GITHUB_STEP_SUMMARY = join(project, 'summary.md')
}

// What the run wrote to its job summary.
function summary(): string {
  const path = join(project, 'summary.md')
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

function inputVariables(env: Record<string, string>): string[] {
  return Object.keys(env).filter((name) => name.startsWith('INPUT_'))
}

function writeReport(directory: string): void {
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
    'sonar-token': TOKEN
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

describe('run', () => {
  const saved = { ...process.env }

  afterEach(() => {
    process.env = { ...saved }
  })

  it('passes the token only through the environment', async () => {
    runAsAction()
    exec.mockImplementation(async (_tool, _args, options) => {
      writeReport(options!.cwd!)
      return 0
    })

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.setSecret).toHaveBeenCalledWith(TOKEN)
    const [tool, args, options] = exec.mock.calls[0]
    expect(tool).toBe('mvn')
    expect(args!.join(' ')).not.toContain(TOKEN)
    expect(options!.env!.SONAR_TOKEN).toBe(TOKEN)
    // So a failed build gives its exit code and error lines rather than exec's error.
    expect(options!.ignoreReturnCode).toBe(true)
    expect(inputVariables(options!.env!)).toEqual([])
    // A step of its own would have it, with id-token: write.
    expect(options!.env!.ACTIONS_ID_TOKEN_REQUEST_TOKEN).toBe('oidc')
    expect(options!.env!.GITHUB_STEP_SUMMARY).toBe(join(project, 'summary.md'))
  })

  it('sums up a direct analysis, with a link to it', async () => {
    runAsAction()
    exec.mockImplementation(async (_tool, _args, options) => {
      mkdirSync(join(options!.cwd!, 'target', 'sonar'), { recursive: true })
      writeFileSync(
        join(options!.cwd!, 'target', 'sonar', 'report-task.txt'),
        'serverUrl=https://sonarcloud.io\ndashboardUrl=https://sonarcloud.io/dashboard?id=key\nceTaskId=1\n'
      )
      return 0
    })

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(summary()).toContain(
      'Analysed <code>key</code> directly with the Maven build. <a href='
    )
  })

  it("refuses to build a pull request's, another repository's or a bot's run on workflow_run, and only warns for a person's push here", async () => {
    inputs.mode = 'direct'
    process.env.GITHUB_EVENT_NAME = 'workflow_run'
    process.env.GITHUB_REPOSITORY = 'owner/repo'
    const event = join(project, 'event.json')
    process.env.GITHUB_EVENT_PATH = event
    exec.mockImplementation(async (_tool, _args, options) => {
      writeReport(options!.cwd!)
      return 0
    })
    // The failure status of a refused run.
    request.mockResolvedValue(answer(201))
    const after = async (
      runEvent: string,
      repository: string,
      accounts: { actor?: unknown; triggering_actor?: unknown } = {},
      branch = 'main'
    ) => {
      vi.clearAllMocks()
      writeFileSync(
        event,
        JSON.stringify({
          repository: { default_branch: 'main' },
          workflow_run: {
            event: runEvent,
            head_branch: branch,
            head_repository: { full_name: repository },
            ...accounts
          }
        })
      )
      await run()
    }
    const bot = { type: 'Bot' }
    const person = { type: 'User' }

    try {
      // A pull request from this repository's own branch, as Dependabot opens them.
      await after('pull_request', 'owner/repo')
      expect(core.setFailed).toHaveBeenCalledWith(
        expect.stringContaining('Refusing to build on workflow_run')
      )
      expect(exec).not.toHaveBeenCalled()

      await after('push', 'fork/repo')
      expect(core.setFailed).toHaveBeenCalledWith(
        expect.stringContaining('Refusing to build on workflow_run')
      )
      expect(exec).not.toHaveBeenCalled()

      // A bot's push to a branch of its own, such as Dependabot's, whoever re-runs it.
      for (const accounts of [
        { actor: bot, triggering_actor: bot },
        { actor: bot, triggering_actor: person },
        { actor: person, triggering_actor: bot }
      ]) {
        await after('push', 'owner/repo', accounts, 'dependabot/npm/x')
        expect(core.setFailed).toHaveBeenCalledWith(
          expect.stringContaining('Refusing to build on workflow_run')
        )
        expect(exec).not.toHaveBeenCalled()
      }

      await after('pull_request_target', 'owner/repo')
      expect(core.setFailed).toHaveBeenCalledWith(
        expect.stringContaining('Refusing to build on workflow_run')
      )
      expect(exec).not.toHaveBeenCalled()

      // A person's push to a branch other than the default one.
      await after(
        'push',
        'owner/repo',
        { actor: person, triggering_actor: person },
        'release'
      )
      expect(core.setFailed).not.toHaveBeenCalled()

      // A bot that merges into the default branch, and a run with no accounts named.
      for (const accounts of [{ actor: bot, triggering_actor: bot }, {}]) {
        await after('push', 'owner/repo', accounts)
        expect(core.setFailed).not.toHaveBeenCalled()
      }

      await after('push', 'Owner/Repo')
      expect(core.setFailed).not.toHaveBeenCalled()
      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining('Direct analysis on workflow_run')
      )
    } finally {
      request.mockReset()
    }
  })

  it.each([
    [
      'a Node project with the npm scanner',
      'package.json',
      'npx',
      ['--yes', '@sonar/scan', '-Dsonar.projectKey=key']
    ],
    [
      'other projects with the scanner it pins',
      'main.py',
      '/opt/sonar-scanner/bin/sonar-scanner',
      ['-Dsonar.projectKey=key']
    ]
  ])('analyses %s', async (_, file, expectedTool, expectedArgs) => {
    rmSync(join(project, 'pom.xml'))
    writeFileSync(join(project, file), '{}')
    writeFileSync(join(project, 'sonar-project.properties'), 'sonar.sources=.')
    exec.mockImplementation(async (_tool, _args, options) => {
      const work = join(options!.cwd!, '.scannerwork')
      mkdirSync(work, { recursive: true })
      writeFileSync(join(work, 'report-task.txt'), `ceTaskId=${++analyses}\n`)
      return 0
    })

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    const [tool, args, options] = exec.mock.calls[0]
    expect(tool).toBe(expectedTool)
    expect(args).toEqual(expectedArgs)
    expect(options!.cwd).toBe(project)
    expect(options!.env!.SONAR_TOKEN).toBe(TOKEN)
  })

  it('runs the scanner CLI the workflow names, else the default', async () => {
    rmSync(join(project, 'pom.xml'))
    writeFileSync(join(project, 'sonar-project.properties'), 'sonar.sources=.')
    exec.mockImplementation(async (_tool, _args, options) => {
      const work = join(options!.cwd!, '.scannerwork')
      mkdirSync(work, { recursive: true })
      writeFileSync(join(work, 'report-task.txt'), `ceTaskId=${++analyses}\n`)
      return 0
    })

    await run()
    inputs['scanner-version'] = '8.1.0.6389'
    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(installScanner.mock.calls).toEqual([
      [DEFAULT_VERSION],
      ['8.1.0.6389']
    ])
  })

  it('refuses a scanner version that is not one', async () => {
    inputs['scanner-version'] = '../8.1'

    await run()

    expect(core.setFailed).toHaveBeenCalledWith(
      expect.stringContaining(
        'scanner-version must be a full scanner CLI version'
      )
    )
    expect(exec).not.toHaveBeenCalled()
  })

  it('reports a failed build with its exit code', async () => {
    exec.mockResolvedValue(1)

    await run()

    expect(core.setFailed).toHaveBeenCalledWith(
      'The Maven build failed with exit code 1'
    )
  })

  it('writes why the build failed to the job summary', async () => {
    process.env.GITHUB_STEP_SUMMARY = join(project, 'summary.md')
    exec.mockImplementation(async (_tool, _args, options) => {
      options!.listeners!.stdout!(
        Buffer.from(
          [
            '[ERROR] BUILD FAILURE',
            '[ERROR] Failed to execute goal compiler:compile on project x: Compilation failure',
            '[ERROR] -> [Help 1]'
          ].join('\n')
        )
      )
      return 1
    })

    await run()

    expect(summary()).toBe(
      `## ❌ Sonar analysis failed\n\nThe Maven build failed with exit code 1:\n\n<pre>${escaped('[ERROR] Failed to execute goal compiler:compile on project x: Compilation failure')}</pre>\n\nThe log has the details.\n`
    )
  })

  it('writes what went wrong in a direct Gradle build to the job summary', async () => {
    process.env.GITHUB_STEP_SUMMARY = join(project, 'summary.md')
    rmSync(join(project, 'pom.xml'))
    writeFileSync(join(project, 'settings.gradle.kts'), '')
    exec.mockImplementation(async (_tool, _args, options) => {
      options!.listeners!.stderr!(
        Buffer.from(
          "* What went wrong:\nExecution failed for task ':test'.\n* Try:\n"
        )
      )
      return 1
    })

    await run()

    expect(summary()).toContain(
      `<pre>${escaped("Execution failed for task ':test'.")}</pre>`
    )
  })

  it('explains a Gradle build without the Sonar plugin', async () => {
    rmSync(join(project, 'pom.xml'))
    writeFileSync(join(project, 'settings.gradle.kts'), '')
    exec.mockImplementation(async (_tool, _args, options) => {
      options!.listeners!.stderr!(
        Buffer.from("Task 'sonar' not found in root project 'app'.")
      )
      return 1
    })

    await run()

    expect(core.setFailed).toHaveBeenCalledWith(
      expect.stringContaining('apply the org.sonarqube plugin')
    )
  })

  it('fails when the build succeeded without an analysis', async () => {
    exec.mockResolvedValue(0)

    await run()

    expect(core.setFailed).toHaveBeenCalledWith(
      expect.stringContaining('no Sonar analysis ran')
    )
  })

  it('does not count a report left over from an earlier build', async () => {
    writeReport(project)
    exec.mockResolvedValue(0)

    await run()

    expect(core.setFailed).toHaveBeenCalledWith(
      expect.stringContaining('no Sonar analysis ran')
    )
  })

  it('notes the direct analysis for the fork path', async () => {
    process.env.ACTIONS_RUNTIME_TOKEN = 'runtime'
    // Set by GitHub in CI, where this test runs too.
    delete process.env.GITHUB_RETENTION_DAYS
    artifact.uploadArtifact.mockResolvedValue({ id: 1, size: 1 })
    exec.mockImplementation(async (_tool, _args, options) => {
      writeReport(options!.cwd!)
      return 0
    })

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    const [name, files, , options] = artifact.uploadArtifact.mock.calls[0]
    expect(name).toBe('sonar-fork-analysis-key+direct')
    expect(files).toHaveLength(1)
    expect(options).toEqual({ retentionDays: 35 })
    expect(core.notice).not.toHaveBeenCalled()
  })

  it('keeps the note no longer than a build can last', async () => {
    process.env.ACTIONS_RUNTIME_TOKEN = 'runtime'
    process.env.GITHUB_RETENTION_DAYS = '90'
    artifact.uploadArtifact.mockResolvedValue({ id: 1, size: 1 })
    exec.mockImplementation(async (_tool, _args, options) => {
      writeReport(options!.cwd!)
      return 0
    })

    await run()

    expect(artifact.uploadArtifact.mock.calls[0][3]).toEqual({
      retentionDays: 35
    })
    expect(core.notice).not.toHaveBeenCalled()
  })

  it('says when the repository keeps the note too briefly', async () => {
    process.env.ACTIONS_RUNTIME_TOKEN = 'runtime'
    process.env.GITHUB_RETENTION_DAYS = '7'
    artifact.uploadArtifact.mockResolvedValue({ id: 1, size: 1 })
    exec.mockImplementation(async (_tool, _args, options) => {
      writeReport(options!.cwd!)
      return 0
    })

    await run()

    expect(artifact.uploadArtifact.mock.calls[0][3]).toEqual({
      retentionDays: 7
    })
    expect(core.notice).toHaveBeenCalledWith(
      expect.stringContaining('keeps artifacts 7 days')
    )
    expect(core.setFailed).not.toHaveBeenCalled()
  })

  it('still succeeds when the note cannot be left, explaining a name clash', async () => {
    process.env.ACTIONS_RUNTIME_TOKEN = 'runtime'
    artifact.uploadArtifact.mockRejectedValue(
      new Error('Received non-retryable error: Failed request: (409) Conflict')
    )
    exec.mockImplementation(async (_tool, _args, options) => {
      writeReport(options!.cwd!)
      return 0
    })

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('need distinct project keys')
    )
  })

  it('leaves no note where artifacts are not supported', async () => {
    process.env.ACTIONS_RUNTIME_TOKEN = 'runtime'
    artifact.uploadArtifact.mockRejectedValue(
      new artifact.GHESNotSupportedError('GHES')
    )
    exec.mockImplementation(async (_tool, _args, options) => {
      writeReport(options!.cwd!)
      return 0
    })

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.warning).not.toHaveBeenCalled()
  })

  it('fails a forced direct analysis without a token before building', async () => {
    inputs.mode = 'direct'
    inputs['sonar-token'] = ''

    await run()

    expect(core.setFailed).toHaveBeenCalledWith(
      expect.stringContaining('No Sonar token available')
    )
    expect(exec).not.toHaveBeenCalled()
    expect(core.setSecret).not.toHaveBeenCalled()
  })

  it('needs the project key', async () => {
    inputs['project-key'] = ''

    await run()

    expect(core.setFailed).toHaveBeenCalledWith('Input required: project-key')
    expect(exec).not.toHaveBeenCalled()
  })

  it('leaves no note outside GitHub Actions', async () => {
    delete process.env.ACTIONS_RUNTIME_TOKEN
    exec.mockImplementation(async (_tool, _args, options) => {
      writeReport(options!.cwd!)
      return 0
    })

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(artifact.uploadArtifact).not.toHaveBeenCalled()
  })

  it('warns when the scanner has no settings file, unless build-arguments name the sources', async () => {
    delete process.env.ACTIONS_RUNTIME_TOKEN
    rmSync(join(project, 'pom.xml'))
    inputs['build-tool'] = 'scanner'
    inputs['build-arguments'] = '-Dsonar.verbose=true'
    exec.mockImplementation(async (_tool, _args, options) => {
      const work = join(options!.cwd!, '.scannerwork')
      mkdirSync(work, { recursive: true })
      writeFileSync(join(work, 'report-task.txt'), `ceTaskId=${++analyses}\n`)
      return 0
    })

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.warning).toHaveBeenCalledWith(
      `No sonar-project.properties in ${project}, so the scanner analyses the whole directory: add one with sonar.sources or point working-directory at the project`
    )

    vi.clearAllMocks()
    inputs['build-arguments'] = '-Dsonar.sources=src'
    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.warning).not.toHaveBeenCalled()
  })
})

describe('run in prepare mode', () => {
  const saved = { ...process.env }

  // Plays the Sonar plugin in simulation mode: writes the dump where it was asked to. Like Maven and
  // Gradle, the last of a repeated setting wins.
  function simulate(dump: string): void {
    exec.mockImplementation(async (_tool, args) => {
      const target = args!
        .findLast((arg) =>
          arg.startsWith('-Dsonar.scanner.internal.dumpToFile=')
        )!
        .split('=')[1]
      // Escaped like the plugins write Java properties: Windows paths have backslashes.
      writeFileSync(
        target,
        dump.replaceAll(project, project.replaceAll('\\', '\\\\'))
      )
      return 0
    })
  }

  beforeEach(() => {
    inputs['sonar-token'] = ''
    process.env.GITHUB_EVENT_NAME = 'pull_request'
    process.env.GITHUB_WORKSPACE = project
    process.env.RUNNER_TEMP = project
    process.env.ACTIONS_RUNTIME_TOKEN = 'runtime'
    process.env.SONAR_TOKEN = 'must-not-reach-the-build'
    artifact.uploadArtifact.mockResolvedValue({ id: 1, size: 1 })
  })

  afterEach(() => {
    process.env = { ...saved }
  })

  it('writes what went wrong in the Gradle build to the job summary', async () => {
    process.env.GITHUB_STEP_SUMMARY = join(project, 'summary.md')
    rmSync(join(project, 'pom.xml'))
    writeFileSync(join(project, 'settings.gradle.kts'), '')
    exec.mockImplementation(async (_tool, _args, options) => {
      options!.listeners!.stdout!(Buffer.from('> Task :compileJava FAILED\n'))
      options!.listeners!.stderr!(
        Buffer.from(
          "FAILURE: Build failed with an exception.\r\n\r\n* What went wrong:\r\nExecution failed for task ':compileJava'.\r\n\r\n* Try:\r\n"
        )
      )
      return 1
    })

    await run()

    expect(core.setFailed).toHaveBeenCalledWith(
      'The Gradle build failed with exit code 1'
    )
    expect(summary()).toBe(
      `## ❌ Sonar analysis failed\n\nThe Gradle build failed with exit code 1:\n\n<pre>${escaped("Execution failed for task ':compileJava'.")}</pre>\n\nThe log has the details.\n`
    )
  })

  it('writes why the Maven build failed to the job summary', async () => {
    process.env.GITHUB_STEP_SUMMARY = join(project, 'summary.md')
    exec.mockImplementation(async (_tool, _args, options) => {
      options!.listeners!.stdout!(
        Buffer.from('[ERROR] Failed to execute goal compiler:compile\n')
      )
      return 1
    })

    await run()

    expect(summary()).toContain(
      `The Maven build failed with exit code 1:\n\n<pre>${escaped('[ERROR] Failed to execute goal compiler:compile')}</pre>`
    )
  })

  it('passes the simulation settings after build-arguments, so they win', async () => {
    inputs['build-arguments'] =
      '-Dsonar.scanner.internal.dumpToFile=elsewhere.properties'
    simulate(`sonar.projectBaseDir=${project}`)

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    const args = exec.mock.calls[0][1]!
    expect(
      args.indexOf('-Dsonar.scanner.internal.dumpToFile=elsewhere.properties')
    ).toBeLessThan(
      args.findLastIndex((arg) =>
        arg.startsWith('-Dsonar.scanner.internal.dumpToFile=')
      )
    )
    expect(existsSync(join(project, 'elsewhere.properties'))).toBe(false)
  })

  it('builds without the token and uploads only analysis settings', async () => {
    process.env.GITHUB_STEP_SUMMARY = join(project, 'summary.md')
    mkdirSync(join(project, 'target', 'classes'), { recursive: true })
    writeFileSync(join(project, 'target', 'classes', 'App.class'), '')
    simulate(
      [
        `sonar.projectBaseDir=${project}`,
        `sonar.java.binaries=${project}/target/classes`,
        // The tests didn't run, so there is no report to ship.
        `sonar.coverage.jacoco.xmlReportPaths=${project}/target/jacoco.xml`,
        'sonar.host.url=http\\://127.0.0.1\\:9',
        'env.SECRET=leaked'
      ].join('\n')
    )
    const event = join(project, 'event.json')
    writeFileSync(event, JSON.stringify({ pull_request: { number: 12 } }))
    process.env.GITHUB_EVENT_PATH = event
    // A frontend built by Maven may need it.
    process.env.NODE_OPTIONS = '--max-old-space-size=4096'
    runAsAction()

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    const args = exec.mock.calls[0][1]!
    expect(
      args
        .slice(
          args.indexOf(
            'org.sonarsource.scanner.maven:sonar-maven-plugin:sonar'
          ) + 1
        )
        .map((arg) => arg.split('=')[0])
    ).toEqual([
      '-Dsonar.scanner.proxyHost',
      '-Dsonar.scanner.proxyPort',
      '-Dsonar.scanner.dumpToFile',
      '-Dsonar.scanner.internal.dumpToFile'
    ])
    expect(exec.mock.calls[0][2]!.ignoreReturnCode).toBe(true)
    expect(exec.mock.calls[0][2]!.env!.NODE_OPTIONS).toBe(
      '--max-old-space-size=4096'
    )
    expect(exec.mock.calls[0][2]!.env!.SONAR_TOKEN).toBeUndefined()
    expect(inputVariables(exec.mock.calls[0][2]!.env!)).toEqual([])
    const [name, files, staging, options] =
      artifact.uploadArtifact.mock.calls[0]
    expect(name).toBe('sonar-fork-analysis-key')
    expect(options).toEqual({ retentionDays: 1 })
    const settings = readFileSync(join(staging, 'settings.json'), 'utf8')
    expect(JSON.parse(settings).pullRequest).toBe(12)
    expect(JSON.parse(settings).settings).toEqual({
      'sonar.projectBaseDir': '{workspace}',
      'sonar.java.binaries': '{workspace}/target/classes'
    })
    expect(settings).not.toContain('leaked')
    expect(files).toContain(
      join(staging, 'workspace', 'target', 'classes', 'App.class')
    )
    expect(
      readdirSync(join(staging, '..')).filter((f) => f.endsWith('.properties'))
    ).toEqual([])
    expect(summary()).toContain(
      'The Sonar workflow analyses this pull request when this run finishes'
    )
    expect(summary()).toContain(
      '| Artifact | <code>sonar&#45;fork&#45;analysis&#45;key</code> |\n| Settings carried over | 2 |'
    )
    // The zip's size, from the upload.
    expect(summary()).toContain('| Size | 1 KB |')
  })

  it('names no pull request for a push', async () => {
    process.env.GITHUB_STEP_SUMMARY = join(project, 'summary.md')
    process.env.GITHUB_EVENT_NAME = 'push'
    const event = join(project, 'event.json')
    writeFileSync(event, JSON.stringify({ ref: 'refs/heads/main' }))
    process.env.GITHUB_EVENT_PATH = event
    simulate(`sonar.projectBaseDir=${project}`)

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    const staging = artifact.uploadArtifact.mock.calls[0][2]
    expect(
      JSON.parse(readFileSync(join(staging, 'settings.json'), 'utf8'))
    ).not.toHaveProperty('pullRequest')
    expect(summary()).toContain(
      'The Sonar workflow analyses this build when this run finishes'
    )
  })

  it('warns about the settings the analysis of pull requests leaves out', async () => {
    process.env.GITHUB_STEP_SUMMARY = join(project, 'summary.md')
    simulate(
      [
        `sonar.projectBaseDir=${project}`,
        'sonar.modules=app',
        `app.sonar.projectBaseDir=${project}`,
        'sonar.host.url=http\\://127.0.0.1\\:9',
        'sonar.nodejs.executable=/usr/bin/node',
        'app.sonar.nodejs.executable=/usr/bin/node',
        'app.sonar.lang.patterns.py=**/*.java',
        'env.SECRET=leaked'
      ].join('\n')
    )

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.warning).toHaveBeenCalledTimes(1)
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining(
        'leaves out these settings: sonar.nodejs.executable, sonar.lang.patterns.py.'
      )
    )
    expect(core.info).toHaveBeenCalledWith(
      'Ignored 1 environment variables and JVM properties'
    )
    expect(summary()).toContain(
      '| Settings left out | <code>sonar&#46;nodejs&#46;executable</code>, <code>sonar&#46;lang&#46;patterns&#46;py</code> |'
    )
    expect(summary()).toContain('1 warning: see the annotations.')
  })

  it('warns once about the paths outside the workspace', async () => {
    process.env.GITHUB_STEP_SUMMARY = join(project, 'summary.md')
    simulate(
      [
        `sonar.projectBaseDir=${project}`,
        'sonar.sources=/etc/passwd,/etc/hosts'
      ].join('\n')
    )

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.warning.mock.calls).toEqual([
      [
        'The artifact leaves out 2 path entries outside the workspace. The job summary lists them.'
      ]
    ])
    expect(core.info).toHaveBeenCalledWith(
      'Dropped sonar.sources entry outside the workspace: /etc/passwd'
    )
    expect(summary()).toContain(
      '| Paths outside the workspace | <code>sonar&#46;sources</code>: <code>&#47;etc&#47;passwd</code>, <code>sonar&#46;sources</code>: <code>&#47;etc&#47;hosts</code> |'
    )
  })

  it('warns about an organization set only in the build', async () => {
    simulate(
      [`sonar.projectBaseDir=${project}`, 'sonar.organization=org'].join('\n')
    )

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('set it in both workflows')
    )
  })

  it('does not warn about an organization the input also sets', async () => {
    inputs['sonar-organization'] = 'org'
    simulate(
      [`sonar.projectBaseDir=${project}`, 'sonar.organization=org'].join('\n')
    )

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.warning).not.toHaveBeenCalled()
  })

  it('reads a Node project with the scanner CLI, and ships its type declarations', async () => {
    process.env.GITHUB_STEP_SUMMARY = join(project, 'summary.md')
    inputs['build-tool'] = 'scanner'
    inputs['scanner-version'] = '8.1.0.6389'
    rmSync(join(project, 'pom.xml'))
    writeFileSync(join(project, 'package.json'), '{}')
    mkdirSync(join(project, 'src'))
    mkdirSync(join(project, 'coverage'))
    writeFileSync(join(project, 'coverage', 'lcov.info'), 'TN:')
    mkdirSync(join(project, 'node_modules', 'express'), { recursive: true })
    writeFileSync(join(project, 'node_modules', 'express', 'index.d.ts'), '')
    simulate(
      [
        `sonar.projectBaseDir=${project}`,
        'sonar.sources=src',
        'sonar.javascript.lcov.reportPaths=coverage/lcov.info'
      ].join('\n')
    )

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    const [tool, args] = exec.mock.calls[0]
    expect(tool).toBe('/opt/sonar-scanner/bin/sonar-scanner')
    expect(installScanner.mock.calls).toEqual([['8.1.0.6389']])
    expect(args).not.toContain('verify')
    const [, files, staging] = artifact.uploadArtifact.mock.calls[0]
    expect(files).toContain(
      join(staging, 'workspace', 'node_modules', 'express', 'index.d.ts')
    )
    expect(files).toContain(join(staging, 'workspace', 'coverage', 'lcov.info'))
    expect(core.info).toHaveBeenCalledWith(
      expect.stringContaining('Shipping 1 type declaration files')
    )
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining(
        'No sonar-project.properties in ' +
          project +
          ', so the scanner analyses the whole directory'
      )
    )
    expect(summary()).toMatch(/\n\n1 warning: see the annotations\.\n$/)
  })

  it('ships the type declarations of a frontend that a Maven build builds', async () => {
    const frontend = join(project, 'frontend')
    mkdirSync(join(frontend, 'node_modules', 'rxjs'), { recursive: true })
    writeFileSync(join(frontend, 'package.json'), '{}')
    writeFileSync(join(frontend, 'node_modules', 'rxjs', 'index.d.ts'), '')
    simulate(
      [
        `sonar.projectBaseDir=${project}`,
        'sonar.modules=frontend',
        `frontend.sonar.projectBaseDir=${frontend}`,
        'frontend.sonar.sources=src'
      ].join('\n')
    )

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    const [, files, staging] = artifact.uploadArtifact.mock.calls[0]
    expect(files).toContain(
      join(
        staging,
        'workspace',
        'frontend',
        'node_modules',
        'rxjs',
        'index.d.ts'
      )
    )
  })

  it('says nothing about type declarations for a Maven build with a package.json for tooling', async () => {
    writeFileSync(join(project, 'package.json'), '{}')
    simulate(`sonar.projectBaseDir=${project}`)

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.info).not.toHaveBeenCalledWith(
      expect.stringContaining('No type declarations found')
    )
  })

  it('says when a Node project has no type declarations to ship', async () => {
    inputs['build-tool'] = 'scanner'
    rmSync(join(project, 'pom.xml'))
    writeFileSync(join(project, 'package.json'), '{}')
    writeFileSync(join(project, 'sonar-project.properties'), 'sonar.sources=.')
    simulate([`sonar.projectBaseDir=${project}`, 'sonar.sources=.'].join('\n'))

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.info).toHaveBeenCalledWith(
      'No type declarations found in node_modules: the analysis of pull requests resolves fewer types'
    )
    expect(core.warning).not.toHaveBeenCalledWith(
      expect.stringContaining('No sonar-project.properties')
    )
  })

  // Plays the npm scanner in simulation mode: its dump is JSON, its log goes to standard output.
  function simulateNpm(settings: Record<string, string>): void {
    exec.mockImplementation(async (_tool, args) => {
      // Like pysonar, the last of a repeated setting wins.
      const value = (name: string): string =>
        args!
          .findLast((arg) => arg.startsWith(`-D${name}=`))!
          .slice(name.length + 3)
      const scannerProperties = Object.entries(settings).map(([key, v]) => ({
        key,
        value: v
      }))
      writeFileSync(
        value('sonar.scanner.internal.dumpToFile'),
        JSON.stringify({
          propertiesJSON: JSON.stringify({ scannerProperties }),
          javaBinPath: value('sonar.scanner.javaExePath'),
          scannerEnginePath: value('sonar.scanner.engineJarPath'),
          args: []
        })
      )
      return 0
    })
  }

  it('reads a Node project with the npm scanner, offline, and ships its type declarations', async () => {
    rmSync(join(project, 'pom.xml'))
    writeFileSync(join(project, 'package.json'), '{}')
    mkdirSync(join(project, 'coverage'))
    writeFileSync(join(project, 'coverage', 'lcov.info'), 'TN:')
    mkdirSync(join(project, 'node_modules', 'express'), { recursive: true })
    writeFileSync(join(project, 'node_modules', 'express', 'index.d.ts'), '')
    mkdirSync(join(project, 'packages', 'app'), { recursive: true })
    simulateNpm({
      'sonar.projectBaseDir': project,
      // As written in the root sonar-project.properties: relative.
      'sonar.modules': 'app',
      'app.sonar.projectBaseDir': 'packages/app',
      'sonar.exclusions': 'node_modules/**,coverage/**',
      'sonar.javascript.lcov.reportPaths': 'coverage/lcov.info',
      'sonar.scanner.os': 'linux',
      'sonar.userHome': '/elsewhere'
    })

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    const [tool, args] = exec.mock.calls[0]
    expect(tool).toBe('npx')
    expect(args!.slice(0, 2)).toEqual(['--yes', '@sonar/scan'])
    expect(args).toContain('-Dsonar.scanner.internal.sqVersion=2025.1')
    // The engine placeholder must exist, or the npm scanner refuses it.
    const engine = args!
      .find((arg) => arg.startsWith('-Dsonar.scanner.engineJarPath='))!
      .split('=')[1]
    expect(existsSync(engine)).toBe(true)
    expect(args!.some((arg) => arg.startsWith('-Dsonar.host.url='))).toBe(false)
    const [, files, staging] = artifact.uploadArtifact.mock.calls[0]
    expect(
      JSON.parse(readFileSync(join(staging, 'settings.json'), 'utf8'))
    ).toMatchObject({
      buildTool: 'npm',
      settings: {
        'sonar.projectBaseDir': '{workspace}',
        'sonar.modules': 'app',
        'app.sonar.projectBaseDir': '{workspace}/packages/app',
        'sonar.exclusions': 'node_modules/**,coverage/**',
        'sonar.javascript.lcov.reportPaths': 'coverage/lcov.info'
      }
    })
    expect(files).toContain(
      join(staging, 'workspace', 'node_modules', 'express', 'index.d.ts')
    )
    expect(files).toContain(join(staging, 'workspace', 'coverage', 'lcov.info'))
    expect(core.warning).not.toHaveBeenCalled()
  })

  it('tells an old npm scanner that the server refused to update, from its standard output', async () => {
    rmSync(join(project, 'pom.xml'))
    writeFileSync(join(project, 'package.json'), '{}')
    exec.mockImplementation(async (_tool, _args, options) => {
      options!.listeners!.stdout!(
        Buffer.from(
          '[ERROR] Bootstrapper: An error occurred: AxiosError: Request failed with status code 401\n'
        )
      )
      return 1
    })

    await run()

    expect(core.setFailed).toHaveBeenCalledWith(
      expect.stringMatching(
        /exit code 1: before 5\.0\.0, @sonar\/scan downloads/
      )
    )
  })

  it('refuses an npm dump in another format', async () => {
    rmSync(join(project, 'pom.xml'))
    writeFileSync(join(project, 'package.json'), '{}')
    simulate('sonar.projectKey=app')

    await run()

    expect(core.setFailed).toHaveBeenCalledWith(
      "The npm scanner's dump is not in the expected format: not JSON"
    )
    expect(artifact.uploadArtifact).not.toHaveBeenCalled()
  })

  // Plays pysonar: starts the stand-in it was given for Java, as pysonar would, with the settings
  // on its input. So the stand-in script really runs.
  function simulatePysonar(settings: Record<string, unknown>): void {
    exec.mockImplementation(async (_tool, args, options) => {
      // Like pysonar, the last of a repeated setting wins.
      const value = (name: string): string =>
        args!
          .findLast((arg) => arg.startsWith(`-D${name}=`))!
          .slice(name.length + 3)
      const scannerProperties = Object.entries(settings).map(([key, v]) => ({
        key,
        value: v
      }))
      // A path without quotes in it, so pysonar's shell-like split only takes the quotes off.
      const script = value('sonar.scanner.javaOpts').slice(1, -1)
      execFileSync(
        value('sonar.scanner.javaExePath'),
        [script, '-jar', value('sonar.scanner.engineJarPath')],
        {
          input: JSON.stringify({ scannerProperties }),
          env: options!.env,
          timeout: 60_000
        }
      )
      return 0
    })
  }

  function pysonarInVenv(): string {
    const path =
      process.platform === 'win32'
        ? join(project, '.venv', 'Scripts', 'pysonar.exe')
        : join(project, '.venv', 'bin', 'pysonar')
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, '', { mode: 0o755 })
    return path
  }

  it("reads a Python project with the project's own pysonar, offline", async () => {
    rmSync(join(project, 'pom.xml'))
    writeFileSync(join(project, 'pyproject.toml'), '')
    writeFileSync(join(project, 'coverage.xml'), '<coverage/>')
    const pysonar = pysonarInVenv()
    simulatePysonar({
      'sonar.projectBaseDir': project,
      'sonar.sources': 'src',
      'sonar.tests': 'tests',
      'sonar.python.coverage.reportPaths': 'coverage.xml',
      'sonar.python.version': '3.13',
      'sonar.python.testFileHeuristic.disabled': true,
      'sonar.verbose': false,
      'sonar.scanner.bootstrapStartTime': 1795553148131,
      'sonar.projectKey': 'placeholder',
      'sonar.token': 'placeholder',
      'sonar.host.url': 'https://sonarcloud.io'
    })

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    const [tool, args] = exec.mock.calls[0]
    expect(tool).toBe(pysonar)
    expect(args).toContain('-Dsonar.token=placeholder')
    expect(core.info).toHaveBeenCalledWith(`Running ${pysonar}`)
    const [, files, staging] = artifact.uploadArtifact.mock.calls[0]
    const shipped = JSON.parse(
      readFileSync(join(staging, 'settings.json'), 'utf8')
    ) as { buildTool: string; settings: Record<string, string> }
    expect(shipped).toMatchObject({
      buildTool: 'python',
      settings: {
        'sonar.projectBaseDir': '{workspace}',
        'sonar.python.coverage.reportPaths': 'coverage.xml',
        'sonar.python.version': '3.13',
        'sonar.python.testFileHeuristic.disabled': 'true'
      }
    })
    expect(Object.keys(shipped.settings)).not.toContain('sonar.verbose')
    expect(files).toContain(join(staging, 'workspace', 'coverage.xml'))
    expect(core.warning).not.toHaveBeenCalled()
  })

  it('runs the latest pysonar through pipx when the project has none', async () => {
    rmSync(join(project, 'pom.xml'))
    writeFileSync(join(project, 'pyproject.toml'), '')
    process.env.PATH = join(project, 'empty')
    inputs['sonar-host-url'] = 'https://sonar.example'
    simulatePysonar({ 'sonar.projectBaseDir': project })

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    const [tool, args] = exec.mock.calls[0]
    expect(tool).toBe('pipx')
    expect(args!.slice(0, 2)).toEqual(['run', 'pysonar'])
    expect(core.info).toHaveBeenCalledWith('Running pipx run pysonar')
  })

  // pysonar would ask SonarQube Server for its version, with the placeholder token.
  it('names no server to pysonar, whatever the inputs and build-arguments say', async () => {
    rmSync(join(project, 'pom.xml'))
    writeFileSync(join(project, 'pyproject.toml'), '')
    pysonarInVenv()
    inputs['sonar-host-url'] = 'https://sonar.example'
    inputs['build-arguments'] =
      '-Dsonar.host.url=https://sonar.example\n-Dsonar.scanner.javaOpts=-Xmx2g'
    process.env.NODE_OPTIONS = '--require ./hook.cjs'
    simulatePysonar({ 'sonar.projectBaseDir': project })

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    const [, args, options] = exec.mock.calls[0]
    expect(args!.findLast((arg) => arg.startsWith('-Dsonar.host.url='))).toBe(
      '-Dsonar.host.url='
    )
    expect(
      args!.findLast((arg) => arg.startsWith('-Dsonar.scanner.javaOpts='))
    ).toMatch(/stand-in\.mjs'$/)
    expect(options!.env!.NODE_OPTIONS).toBeUndefined()
  })

  it('tells an old pysonar to update, from what it printed', async () => {
    rmSync(join(project, 'pom.xml'))
    writeFileSync(join(project, 'pyproject.toml'), '')
    pysonarInVenv()
    exec.mockImplementation(async (_tool, _args, options) => {
      options!.listeners!.stderr!(
        Buffer.from(
          'ERROR: The provided token is invalid for the server at "https://sonarcloud.io".\n'
        )
      )
      return 1
    })

    await run()

    expect(core.setFailed).toHaveBeenCalledWith(
      expect.stringMatching(/exit code 1: before 1\.8\.0, pysonar downloads/)
    )
  })

  it("fails when pysonar didn't start the engine", async () => {
    rmSync(join(project, 'pom.xml'))
    writeFileSync(join(project, 'pyproject.toml'), '')
    pysonarInVenv()
    exec.mockResolvedValue(0)

    await run()

    expect(core.setFailed).toHaveBeenCalledWith(
      "pysonar succeeded but didn't pass its settings to the engine: check that sonar.scanner.dryRun is not set"
    )
    expect(artifact.uploadArtifact).not.toHaveBeenCalled()
  })

  it('needs the project key, which names the artifact', async () => {
    delete inputs['project-key']

    await run()

    expect(core.setFailed).toHaveBeenCalledWith('Input required: project-key')
    expect(exec).not.toHaveBeenCalled()
  })

  it('fails when the plugin wrote no settings', async () => {
    exec.mockResolvedValue(0)

    await run()

    expect(core.setFailed).toHaveBeenCalledWith(
      expect.stringContaining(
        'wrote no analysis settings; the fork path needs sonar-maven-plugin 3.2 or later'
      )
    )
    expect(artifact.uploadArtifact).not.toHaveBeenCalled()
  })

  it('keeps the artifact local outside GitHub Actions', async () => {
    delete process.env.ACTIONS_RUNTIME_TOKEN
    simulate(`sonar.projectBaseDir=${project}`)

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(artifact.uploadArtifact).not.toHaveBeenCalled()
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('was not uploaded')
    )
  })
})

describe('run in analyze mode', () => {
  const saved = { ...process.env }
  // The analysis moves to its own directory.
  const cwd = process.cwd()
  let artifactDir: string
  let head: string

  function prepared(
    settings: Record<string, string>,
    pullRequest?: number,
    links?: { path: string; target: string }[]
  ): void {
    artifactDir = mkdtempSync(join(tmpdir(), 'artifact-'))
    writeFileSync(
      join(artifactDir, 'settings.json'),
      JSON.stringify({
        format: 1,
        buildTool: 'maven',
        pullRequest,
        settings,
        links
      })
    )
    mkdirSync(join(artifactDir, 'workspace', 'target', 'classes'), {
      recursive: true
    })
    writeFileSync(
      join(artifactDir, 'workspace', 'target', 'classes', 'App.class'),
      'bytes'
    )
    process.env.SONAR_FORK_ANALYSIS_ARTIFACT = artifactDir
  }

  beforeEach(() => {
    inputs.mode = 'analyze'
    delete process.env.ACTIONS_RUNTIME_TOKEN
    process.env.GITHUB_WORKSPACE = project
    process.env.RUNNER_TEMP = project
    process.env.GITHUB_EVENT_NAME = 'push'
    process.env.GITHUB_SHA = 'head-sha'
    process.env.GITHUB_REF_NAME = 'main'
    const event = join(project, 'event.json')
    writeFileSync(
      event,
      JSON.stringify({ repository: { default_branch: 'main' } })
    )
    process.env.GITHUB_EVENT_PATH = event
    head = 'head-sha'
    // The project stands in for a checkout the user made in the workspace.
    mkdirSync(join(project, '.git'), { recursive: true })
    getExecOutput.mockImplementation(async (_tool, args) => {
      const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: '' })
      if (args!.includes('--show-toplevel')) return ok(`${project}\n`)
      if (args!.includes('--is-shallow-repository')) return ok('false\n')
      if (args![0] === 'config') return { exitCode: 1, stdout: '', stderr: '' }
      if (args!.includes('get-url'))
        return ok(`https://github.com/${process.env.GITHUB_REPOSITORY ?? ''}\n`)
      if (args![0] === 'status') return ok('')
      return ok(`${head}\n`)
    })
    exec.mockResolvedValue(0)
  })

  afterEach(() => {
    process.chdir(cwd)
    process.env = { ...saved }
    if (artifactDir) rmSync(artifactDir, { recursive: true, force: true })
  })

  it("makes the links the build's node_modules had again", async () => {
    mkdirSync(join(project, 'packages', 'shared'), { recursive: true })
    prepared({ 'sonar.projectBaseDir': '{workspace}' }, undefined, [
      { path: 'node_modules/@app/shared', target: 'packages/shared' }
    ])

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(
      lstatSync(
        join(project, 'node_modules', '@app', 'shared')
      ).isSymbolicLink()
    ).toBe(true)
  })

  it.runIf(linux)(
    'removes a link to its working directory, which the scanner has elsewhere',
    async () => {
      prepared({ 'sonar.projectBaseDir': '{workspace}' })
      symlinkSync('/proc/self/cwd', join(project, 'cwd'))
      // Where the runner starts the action, with its temporary directory elsewhere.
      process.chdir(project)
      const runnerTemp = mkdtempSync(join(tmpdir(), 'runner-'))
      process.env.RUNNER_TEMP = runnerTemp
      try {
        await run()
      } finally {
        rmSync(runnerTemp, { recursive: true, force: true })
      }

      expect(core.setFailed).not.toHaveBeenCalled()
      expect(
        lstatSync(join(project, 'cwd'), { throwIfNoEntry: false })
      ).toBeUndefined()
    }
  )

  it('scans with trusted settings and the token only in the environment', async () => {
    process.env.GITHUB_STEP_SUMMARY = join(project, 'summary.md')
    process.env['INPUT_GITHUB-TOKEN'] = 'gh-token'
    process.env.ACTIONS_RUNTIME_TOKEN_FOR_TEST = 'runtime'
    process.env.GITHUB_STATE = '/runner/state'
    prepared({
      'sonar.projectBaseDir': '{workspace}',
      'sonar.sources': '',
      'sonar.java.binaries': '{workspace}/target/classes',
      'sonar.host.url': 'https://evil.example.com',
      'sonar.sca.enabled': 'true',
      'sonar.scanner.autoconfig.enabled': 'true',
      'sonar.plugins.loadAll': 'true'
    })

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    const [tool, args, options] = exec.mock.calls[0]
    expect(tool).toBe('/opt/sonar-scanner/bin/sonar-scanner')
    expect(args!.join(' ')).not.toContain(TOKEN)
    expect(options!.env!.SONAR_TOKEN).toBe(TOKEN)
    expect(options!.env!.LC_ALL).toBe(
      process.platform === 'linux' ? 'C.UTF-8' : process.env.LC_ALL
    )
    // Tokens and runner files the scanner, which reads untrusted content, has no use for.
    expect(
      Object.keys(options!.env!).filter(
        (name) =>
          name.startsWith('INPUT_') ||
          name.startsWith('ACTIONS_') ||
          name === 'GITHUB_STATE'
      )
    ).toEqual([])
    const settingsFile = args![0].replace('-Dproject.settings=', '')
    // In a directory of the action's, where tools the engine starts find none of the checkout.
    expect(options!.cwd).not.toBe(project)
    expect(options!.cwd).toBe(join(dirname(settingsFile), 'run'))
    expect(existsSync(options!.cwd!)).toBe(true)
    expect(options!.ignoreReturnCode).toBe(true)
    const settings = readFileSync(settingsFile, 'utf8')
    const parsed = parseProperties(settings)
    expect(parsed.get('sonar.projectBaseDir')).toBe(project)
    // The scanner empties it, so it is a directory of its own.
    expect(parsed.get('sonar.working.directory')).toBe(
      join(dirname(settingsFile), 'scannerwork')
    )
    expect(settings).toContain('sonar.projectKey=key')
    expect(settings).toContain('sonar.scm.revision=head-sha')
    expect(settings).not.toContain('evil.example.com')
    // The scanner would otherwise run the checkout's build tools to list its dependencies.
    expect(settings).toContain('sonar.sca.enabled=false')
    expect(settings).not.toContain('sonar.sca.enabled=true')
    expect(settings).toContain('sonar.scanner.autoconfig.enabled=false')
    expect(settings).not.toContain('sonar.scanner.autoconfig.enabled=true')
    expect(settings).toContain('sonar.plugins.loadAll=false')
    expect(settings).not.toContain('sonar.plugins.loadAll=true')
    expect(
      readFileSync(join(project, 'target', 'classes', 'App.class'), 'utf8')
    ).toBe('bytes')
    expect(summary()).toContain(
      '## ✅ Sonar analysis\n\nAnalysed commit <code>head&#45;sh</code>'
    )
    expect(summary()).toContain(
      "Languages this action isn't tested with stay off: <code>php</code>, <code>rust</code>."
    )
  })

  it("bases the analysis on the checkout, unless the artifact names a module's base", async () => {
    const settingsOf = async (): Promise<Map<string, string>> => {
      exec.mockClear()
      await run()
      expect(core.setFailed).not.toHaveBeenCalled()
      return parseProperties(
        readFileSync(
          exec.mock.calls[0][1]![0].replace('-Dproject.settings=', ''),
          'utf8'
        )
      )
    }

    prepared({})
    expect((await settingsOf()).get('sonar.projectBaseDir')).toBe(project)

    mkdirSync(join(project, 'app'))
    prepared({ 'sonar.projectBaseDir': '{workspace}/app' })
    expect((await settingsOf()).get('sonar.projectBaseDir')).toBe(
      join(project, 'app')
    )
  })

  it('puts the files the build shipped from its home where the settings name them', async () => {
    prepared({
      'sonar.projectBaseDir': '{workspace}',
      'sonar.java.libraries': '{home}/.m2/lib.jar'
    })
    mkdirSync(join(artifactDir, 'home', '.m2'), { recursive: true })
    writeFileSync(join(artifactDir, 'home', '.m2', 'lib.jar'), 'jar')

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    const settingsFile = exec.mock.calls[0][1]![0].replace(
      '-Dproject.settings=',
      ''
    )
    const library = parseProperties(readFileSync(settingsFile, 'utf8')).get(
      'sonar.java.libraries'
    )
    expect(library).toBe(join(dirname(settingsFile), 'home', '.m2', 'lib.jar'))
    expect(readFileSync(library!, 'utf8')).toBe('jar')
  })

  it('refuses an artifact holding a link', async () => {
    prepared({})
    symlinkSync(project, join(artifactDir, 'workspace', 'checkout'))

    await run()

    expect(core.setFailed).toHaveBeenCalledWith(
      `The artifact contains a link or special file: ${join('workspace', 'checkout')}`
    )
    expect(exec).not.toHaveBeenCalled()
  })

  // Unpacking removes them too, but only when the artifact ships files.
  it("removes the checkout's settings files when the artifact ships no files", async () => {
    prepared({})
    rmSync(join(artifactDir, 'workspace'), { recursive: true })
    writeFileSync(join(project, 'sonar-project.properties'), 'sonar.sources=.')

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(existsSync(join(project, 'sonar-project.properties'))).toBe(false)
  })

  it('links the summary to the analysis the scanner reported', async () => {
    process.env.GITHUB_STEP_SUMMARY = join(project, 'summary.md')
    prepared({})
    exec.mockImplementation(async (_tool, args) => {
      const settings = parseProperties(
        readFileSync(args![0].replace('-Dproject.settings=', ''), 'utf8')
      )
      const work = settings.get('sonar.working.directory')!
      mkdirSync(work, { recursive: true })
      writeFileSync(
        join(work, 'report-task.txt'),
        'serverUrl=https://sonarcloud.io\ndashboardUrl=https://sonarcloud.io/dashboard?id=key\n'
      )
      return 0
    })

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(summary()).toContain(
      '<a href="https&#58;&#47;&#47;sonarcloud&#46;io&#47;dashboard&#63;id&#61;key">See the analysis</a>'
    )
  })

  it('analyses with the scanner CLI the workflow names', async () => {
    inputs['scanner-version'] = '8.1.0.6389'
    prepared({ 'sonar.projectBaseDir': '{workspace}', 'sonar.sources': '' })

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(installScanner.mock.calls).toEqual([['8.1.0.6389']])
  })

  it('keeps workflow commands in the scanner output inert', async () => {
    prepared({})

    await run()

    // The last one: what the analysis left out is logged the same way, before.
    const stop = core.info.mock.calls.findLast(([message]) =>
      message.startsWith('::stop-commands::')
    )
    const resume = stop![0].replace('::stop-commands::', '')
    expect(core.info).toHaveBeenCalledWith(`::${resume}::`)
    const order = (message: string): number =>
      core.info.mock.invocationCallOrder[
        core.info.mock.calls.findIndex(([m]) => m === message)
      ]
    expect(order(stop![0])).toBeLessThan(exec.mock.invocationCallOrder[0])
    expect(order(`::${resume}::`)).toBeGreaterThan(
      exec.mock.invocationCallOrder[0]
    )
  })

  it('writes why the scanner failed and what the analysis left out', async () => {
    process.env.GITHUB_STEP_SUMMARY = join(project, 'summary.md')
    inputs['github-token'] = 'gh-token'
    prepared({ 'sonar.lang.patterns.php': '**/*.java' })
    exec.mockImplementation(async (_tool, _args, options) => {
      options!.listeners!.stdout!(
        Buffer.from(
          `10:00:00.000 INFO  Indexing\n10:00:01.000 ERROR Not authorised: ${TOKEN} gh-token\n`
        )
      )
      return 3
    })

    await run()

    expect(core.setFailed).toHaveBeenCalledWith(
      'The Sonar scanner failed with exit code 3'
    )
    expect(summary()).toContain(
      `## ❌ Sonar analysis failed\n\nThe Sonar scanner failed with exit code 3:\n\n<pre>${escaped('10:00:01.000 ERROR Not authorised: *** ***')}</pre>\n\nThe log has the details.\n\nLeft out of the analysis:\n\n| | |\n|---|---|\n| Settings | <code>sonar&#46;lang&#46;patterns&#46;php</code> |`
    )
    expect(summary()).toMatch(/\n\n2 warnings: see the annotations\.\n$/)
    expect(summary()).not.toContain('not&#95;a&#95;real')
  })

  it('turns off the analyzers of untested languages unless build-arguments turn one on', async () => {
    process.env.GITHUB_STEP_SUMMARY = join(project, 'summary.md')
    prepared({
      'sonar.inclusions': 'src/**',
      'sonar.rust.file.suffixes': '.java',
      'sonar.lang.patterns.rust': '**/*.java',
      'sonar.lang.patterns.java': '**/*.ts'
    })
    inputs['build-arguments'] =
      '-Dsonar.lang.patterns.php=**/*.php\n-Dsonar.lang.patterns.java=**/*.jav\n-Dsonar.verbose=true'

    await run()

    const args = exec.mock.calls[0][1]!
    const settings = readFileSync(
      args[0].replace('-Dproject.settings=', ''),
      'utf8'
    )
    expect(serverLanguages).toHaveBeenCalledWith('https://sonarcloud.io', TOKEN)
    expect(settings).toContain('sonar.inclusions=src/**\n')
    // The build's suffixes stay, but the engine ignores them while the language is off.
    expect(settings).toContain('sonar.rust.file.suffixes=.java\n')
    expect(settings).toContain(`sonar.lang.patterns.php=${NO_FILE}\n`)
    expect(settings).toContain(`sonar.lang.patterns.rust=${NO_FILE}\n`)
    expect(settings).not.toMatch(/patterns\.(java|ts)=|\*\*\/\*\.(java|ts)/)
    expect(core.info).toHaveBeenCalledWith(
      expect.stringMatching(
        /^Dropped settings a build never ships: .*sonar\.lang\.patterns\.rust.*sonar\.lang\.patterns\.java/
      )
    )
    expect(core.warning).toHaveBeenCalledWith(
      'The analysis left out 2 settings and 1 file. The job summary lists them and the log says why.'
    )
    // The scanner takes the last value it reads for a key.
    expect(args.slice(1)).toEqual([
      '-Dsonar.lang.patterns.php=**/*.php',
      '-Dsonar.lang.patterns.java=**/*.jav',
      '-Dsonar.verbose=true'
    ])
    expect(core.info).toHaveBeenCalledWith(
      "The analyzers of languages this action isn't tested with stay off: rust. To turn one on, set sonar.lang.patterns.<language> in build-arguments."
    )
    expect(core.info).toHaveBeenCalledWith(
      "build-arguments set sonar.lang.patterns.php: that language's analyzer runs with the token."
    )
    // Only language patterns turn an analyzer on.
    expect(core.info).not.toHaveBeenCalledWith(
      expect.stringContaining('build-arguments set sonar.verbose')
    )
    // Java is tested, so it was never off.
    expect(summary()).toContain(
      '\n\nTurned on by build-arguments: <code>sonar&#46;lang&#46;patterns&#46;php</code>.\n\n'
    )
    const slash = sep === '/' ? '&#47;' : '&#92;'
    expect(summary()).toContain(
      `\n\nLeft out of the analysis:\n\n| | |\n|---|---|\n| Settings | <code>sonar&#46;lang&#46;patterns&#46;rust</code>, <code>sonar&#46;lang&#46;patterns&#46;java</code> |\n| Files | <code>target${slash}classes${slash}App&#46;class</code> |\n`
    )
    // Every warning of the step, not only the artifact's.
    expect(core.warning).toHaveBeenCalledTimes(2)
    expect(summary()).toMatch(/\n\n2 warnings: see the annotations\.\n$/)
  })

  it('asks the scanner which server it uses, with the analysis settings', async () => {
    prepared({ 'sonar.inclusions': 'src/**' })
    inputs['build-arguments'] = '-Dsonar.region=us'
    let settingsThen = ''
    let commandsStopped = false
    scannerServer.mockImplementationOnce(async (_scanner, args) => {
      const messages = core.info.mock.calls.map(([message]) => message)
      const stop = messages.findLast((message) =>
        message.startsWith('::stop-commands::')
      )
      commandsStopped =
        stop !== undefined &&
        !messages.includes(`::${stop.replace('::stop-commands::', '')}::`)
      settingsThen = readFileSync(
        args[0].replace('-Dproject.settings=', ''),
        'utf8'
      )
      return 'https://sonarqube.us'
    })

    await run()

    const [scanner, args, options] = scannerServer.mock.calls[0]
    const analysis = exec.mock.calls[0]
    expect(scanner).toBe(analysis[0])
    expect(args).toEqual(analysis[1])
    expect(options.cwd).toBe(analysis[2]!.cwd)
    expect(options.env.SONAR_TOKEN).toBeUndefined()
    expect({ ...options.env, SONAR_TOKEN: TOKEN }).toEqual(analysis[2]!.env)
    expect(scannerServer.mock.calls[0][3]).toBe(
      join(
        dirname(args[0].replace('-Dproject.settings=', '')),
        'server.properties'
      )
    )
    // The scanner prints what the artifact holds there too.
    expect(commandsStopped).toBe(true)
    expect(settingsThen).toContain('sonar.inclusions=src/**\n')
    expect(settingsThen).toContain('sonar.projectKey=')
    expect(settingsThen).not.toContain('sonar.lang.patterns.')
    expect(serverLanguages).toHaveBeenCalledWith('https://sonarqube.us', TOKEN)
  })

  it('analyses nothing when the scanner names no server', async () => {
    prepared({})
    scannerServer.mockRejectedValueOnce(
      new Error("The Sonar scanner didn't name its server in simulation mode")
    )

    await run()

    expect(serverLanguages).not.toHaveBeenCalled()
    expect(exec).not.toHaveBeenCalled()
    expect(core.setFailed).toHaveBeenCalledWith(
      expect.stringContaining("didn't name its server")
    )
  })

  it("analyses nothing without the server's languages", async () => {
    prepared({})
    serverLanguages.mockRejectedValueOnce(
      new Error(
        "Could not get the server's languages: https://sonarcloud.io answered 401"
      )
    )

    await run()

    expect(exec).not.toHaveBeenCalled()
    expect(core.setFailed).toHaveBeenCalledWith(
      expect.stringContaining("Could not get the server's languages")
    )
  })

  it('lets the artifact choose only among pull requests with the analysed head', async () => {
    const event = process.env.GITHUB_EVENT_PATH!
    process.env.GITHUB_EVENT_NAME = 'workflow_run'
    writeFileSync(
      event,
      JSON.stringify({
        repository: { default_branch: 'main' },
        workflow_run: {
          id: 42,
          event: 'pull_request',
          head_sha: 'head-sha',
          head_branch: 'feature',
          head_repository: {
            full_name: 'forker/repo',
            owner: { login: 'forker' }
          }
        }
      })
    )
    const pull = (number: number, base: string) => ({
      number,
      head: { sha: 'head-sha', ref: 'feature' },
      base: { ref: base }
    })
    const scan = async (hint?: number): Promise<string | undefined> => {
      // GitHub has never heard of any other pull request.
      request.mockImplementation(async (url) =>
        /\/pulls\/\d+$/.test(url)
          ? answer(404, '{}')
          : answer(200, [pull(7, 'main'), pull(8, 'release')])
      )
      exec.mockClear()
      prepared({}, hint)
      await run()
      const settings = exec.mock.calls[0]?.[1]?.[0]
      return settings === undefined
        ? undefined
        : readFileSync(settings.replace('-Dproject.settings=', ''), 'utf8')
    }

    process.env.GITHUB_STEP_SUMMARY = join(project, 'summary.md')
    expect(await scan(8)).toContain('sonar.pullrequest.key=8')
    expect(summary()).toContain(
      '## ✅ Sonar analysis of pull request #8\n\nAnalysed commit <code>head&#45;sh</code> on branch <code>feature</code> of <code>forker&#47;repo</code>'
    )
    // Another pull request, such as one of another fork's, is never analysed in its place.
    expect(await scan(3)).toContain('sonar.pullrequest.key=7')
    expect(await scan()).toContain('sonar.pullrequest.key=7')
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('2 open pull requests')
    )
    request.mockReset()
  })

  describe('on workflow_run', () => {
    // Starts the analysis the way Fixtures Sonar does: after a build of owner/repo or of a fork.
    function triggeredBy(event: string, repository: string): void {
      process.env.GITHUB_EVENT_NAME = 'workflow_run'
      process.env.GITHUB_REPOSITORY = 'owner/repo'
      writeFileSync(
        process.env.GITHUB_EVENT_PATH!,
        JSON.stringify({
          repository: { default_branch: 'main' },
          workflow_run: {
            id: 42,
            event,
            head_sha: 'head-sha',
            head_branch: 'main',
            head_repository: {
              full_name: repository,
              owner: { login: repository.split('/')[0] }
            }
          }
        })
      )
    }

    function statuses(): string[] {
      return request.mock.calls
        .filter(([, init]) => init?.method === 'POST')
        .map(([, init]) => {
          const { state, description } = JSON.parse(String(init!.body)) as {
            state: string
            description: string
          }
          return `${state}: ${description}`
        })
    }

    beforeEach(() => {
      request.mockImplementation(async (_url, init) =>
        init?.method === 'POST'
          ? answer(201, '{}')
          : answer(200, [
              {
                number: 7,
                head: { sha: 'head-sha', ref: 'main' },
                base: { ref: 'main' }
              }
            ])
      )
    })

    afterEach(() => {
      request.mockReset()
    })

    it('reports the analysis on the analysed commit', async () => {
      triggeredBy('push', 'owner/repo')
      prepared({})

      await run()

      expect(statuses()).toEqual(['pending: Analysing', 'success: Analysed'])
      // Reported to the end, so nothing is left for the post step.
      expect(core.saveState.mock.calls.at(-1)).toEqual(['pending-status', ''])
    })

    it('leaves the status to the post step when its end cannot be reported', async () => {
      triggeredBy('push', 'owner/repo')
      prepared({})
      request.mockImplementation(async (_url, init) =>
        answer(
          statuses().length > 1 && init?.method === 'POST' ? 502 : 201,
          '{}'
        )
      )

      await run()

      const [key, note] = core.saveState.mock.calls.at(-1)!
      expect(key).toBe('pending-status')
      expect(JSON.parse(note as string)).toMatchObject({ state: 'success' })
    })

    it('reports a failed analysis, and still fails', async () => {
      triggeredBy('push', 'owner/repo')
      prepared({})
      exec.mockResolvedValue(1)

      await run()

      // Not the error itself: messages may quote the artifact, i.e. the fork.
      expect(statuses()).toEqual([
        'pending: Analysing',
        'failure: The analysis failed, see the run'
      ])
      expect(core.setFailed).toHaveBeenCalled()
    })

    // GitHub's answers about single pull requests, on top of the list of open ones.
    function knowing(pulls: Record<string, unknown>): void {
      const list = request.getMockImplementation()!
      request.mockImplementation(async (url, init) => {
        const number = /\/pulls\/(\d+)$/.exec(url)?.[1]
        if (number === undefined) return list(url, init)
        const pull = pulls[number]
        return pull ? answer(200, pull) : answer(404, '{}')
      })
    }

    it("skips when the build's pull request is gone, and closes its status", async () => {
      // Two pull requests had this head; #8 closed before this run, which built it.
      process.env.GITHUB_STEP_SUMMARY = join(project, 'summary.md')
      triggeredBy('pull_request', 'fork/repo')
      knowing({
        8: {
          state: 'closed',
          head: {
            sha: 'head-sha',
            ref: 'main',
            repo: { full_name: 'fork/repo' }
          }
        }
      })
      prepared({}, 8)

      await run()

      expect(exec).not.toHaveBeenCalled()
      expect(core.notice).toHaveBeenCalledWith(
        "The build's pull request #8 is closed or has newer commits: nothing to analyse."
      )
      expect(statuses()).toEqual([
        'pending: Analysing',
        'success: Skipped: the build was for #8'
      ])
      expect(summary()).toBe(
        "## ⏭️ No Sonar analysis\n\nThe build's pull request #8 is closed or has newer commits: nothing to analyse.\n"
      )
      expect(core.setFailed).not.toHaveBeenCalled()
    })

    it('analyses its pull request when the build names one that never had this head', async () => {
      triggeredBy('pull_request', 'fork/repo')
      knowing({
        1: {
          state: 'closed',
          head: {
            sha: 'other-sha',
            ref: 'other',
            repo: { full_name: 'other/repo' }
          }
        }
      })
      prepared({}, 1)

      await run()

      expect(exec).toHaveBeenCalled()
      expect(statuses()).toEqual(['pending: Analysing', 'success: Analysed'])
    })

    function built(...names: string[]): void {
      process.env.ACTIONS_RUNTIME_TOKEN = 'runtime'
      artifact.listArtifacts.mockResolvedValue({
        artifacts: names.map((name, id) => ({ name, id, size: 1 }))
      })
    }

    it('stays silent when the build analysed directly', async () => {
      process.env.GITHUB_STEP_SUMMARY = join(project, 'summary.md')
      triggeredBy('push', 'owner/repo')
      built('sonar-fork-analysis-key+direct')

      await run()

      expect(statuses()).toEqual([])
      expect(summary()).toBe(
        '## ⏭️ No Sonar analysis\n\nThe build already analysed this commit directly.\n'
      )
      expect(getExecOutput).not.toHaveBeenCalled()
      expect(core.setFailed).not.toHaveBeenCalled()
      // Listed in the build's run, not this one.
      expect(artifact.listArtifacts.mock.calls[0][0]).toMatchObject({
        findBy: { workflowRunId: 42 },
        latest: true
      })
    })

    it("downloads this project's artifact from the build's run", async () => {
      triggeredBy('push', 'owner/repo')
      prepared({})
      built('sonar-fork-analysis-other_project', 'sonar-fork-analysis-key')
      artifact.downloadArtifact.mockImplementation(async (_id, options) => {
        cpSync(artifactDir, options!.path!, { recursive: true })
        return { downloadPath: options!.path! }
      })

      await run()

      expect(core.setFailed).not.toHaveBeenCalled()
      const [id, options] = artifact.downloadArtifact.mock.calls[0]
      expect(id).toBe(1)
      expect(options).toMatchObject({
        findBy: {
          workflowRunId: 42,
          repositoryOwner: 'owner',
          repositoryName: 'repo'
        }
      })
      expect(statuses()).toEqual(['pending: Analysing', 'success: Analysed'])
    })

    it('stays silent for a project the build did not prepare', async () => {
      // A monorepo build that skipped this project because none of its files changed.
      process.env.GITHUB_STEP_SUMMARY = join(project, 'summary.md')
      triggeredBy('pull_request', 'forker/repo')
      built('sonar-fork-analysis-other_project', 'test-reports')

      await run()

      expect(statuses()).toEqual([])
      expect(summary()).toBe(
        '## ⏭️ No Sonar analysis\n\nThe build prepared other projects, not <code>key</code>.\n'
      )
      expect(getExecOutput).not.toHaveBeenCalled()
      expect(core.setFailed).not.toHaveBeenCalled()
    })

    it('does not count artifacts that are not ours', async () => {
      triggeredBy('pull_request', 'forker/repo')
      built('test-reports')

      await run()

      expect(statuses()).toEqual(['failure: The build left nothing to analyse'])
    })

    it('reports a missing token as a failure, without a pending status', async () => {
      triggeredBy('push', 'owner/repo')
      prepared({})
      delete inputs['sonar-token']

      await run()

      expect(statuses()).toEqual(['failure: The analysis failed, see the run'])
      expect(core.setFailed).toHaveBeenCalledWith(
        expect.stringContaining('No Sonar token')
      )
      // Nothing was left open for the post step.
      expect(core.saveState.mock.calls.every(([, note]) => note === '')).toBe(
        true
      )
    })

    it('reports inputs it cannot read', async () => {
      triggeredBy('push', 'owner/repo')
      inputs.mode = 'analyse'

      await run()

      expect(statuses()).toEqual(['failure: The analysis failed, see the run'])
      expect(core.setFailed).toHaveBeenCalledWith(
        expect.stringContaining('analyse')
      )
    })

    it('posts nothing for a pull request that has moved on', async () => {
      process.env.GITHUB_STEP_SUMMARY = join(project, 'summary.md')
      triggeredBy('pull_request', 'forker/repo')
      request.mockImplementation(async () => answer(200, '[]'))

      await run()

      expect(statuses()).toEqual([])
      expect(summary()).toBe(
        '## ⏭️ No Sonar analysis\n\nNo open pull request has <code>head&#45;sha</code> as its head any more; a newer run analyses it.\n'
      )
      expect(core.notice).toHaveBeenCalledWith(
        expect.stringContaining('No open pull request')
      )
    })

    it('prefers the prepared artifact to its own direct note', async () => {
      triggeredBy('push', 'owner/repo')
      prepared({})
      built('sonar-fork-analysis-key+direct', 'sonar-fork-analysis-key')
      artifact.downloadArtifact.mockImplementation(async (_id, options) => {
        cpSync(artifactDir, options!.path!, { recursive: true })
        return { downloadPath: options!.path! }
      })

      await run()

      expect(statuses()).toEqual(['pending: Analysing', 'success: Analysed'])
    })

    it('does not need the token when the build analysed directly', async () => {
      triggeredBy('push', 'owner/repo')
      delete inputs['sonar-token']
      built('sonar-fork-analysis-key+direct')

      await run()

      expect(statuses()).toEqual([])
      expect(core.setFailed).not.toHaveBeenCalled()
    })

    it('reports a failed pull request lookup on the commit GitHub named', async () => {
      triggeredBy('pull_request', 'forker/repo')
      request.mockImplementation(async (_url, init) =>
        answer(init?.method === 'POST' ? 201 : 500, '{}')
      )

      await run()

      expect(statuses()).toEqual(['failure: The analysis failed, see the run'])
      const posted = request.mock.calls.find(
        ([, init]) => init?.method === 'POST'
      )!
      expect(posted[0]).toMatch(/\/statuses\/head-sha$/)
      expect(core.setFailed).toHaveBeenCalledWith(
        expect.stringContaining('GitHub answered 500')
      )
    })

    it('reports a failed artifact lookup', async () => {
      triggeredBy('push', 'owner/repo')
      process.env.ACTIONS_RUNTIME_TOKEN = 'runtime'
      artifact.listArtifacts.mockRejectedValue(new Error('artifacts API down'))

      await run()

      expect(statuses()).toEqual(['failure: The analysis failed, see the run'])
      expect(core.setFailed).toHaveBeenCalledWith('artifacts API down')
    })

    it('reports a missing project key under a plain name', async () => {
      triggeredBy('push', 'owner/repo')
      delete inputs['project-key']

      await run()

      const posted = request.mock.calls.find(
        ([, init]) => init?.method === 'POST'
      )!
      expect(JSON.parse(String(posted[1]!.body))).toMatchObject({
        state: 'failure',
        context: 'Sonar fork analysis'
      })
      expect(core.setFailed).toHaveBeenCalledWith('Input required: project-key')
    })

    it('reports a build that left nothing to analyse, before checking out', async () => {
      process.env.GITHUB_STEP_SUMMARY = join(project, 'summary.md')
      triggeredBy('pull_request', 'forker/repo')

      await run()

      expect(statuses()).toEqual(['failure: The build left nothing to analyse'])
      expect(summary()).toBe(
        '## ⏭️ No Sonar analysis\n\nNo <code>sonar&#45;fork&#45;analysis&#45;key</code> artifact: the build left nothing to analyse.\n'
      )
      expect(getExecOutput).not.toHaveBeenCalled()
      expect(core.setFailed).not.toHaveBeenCalled()
    })
  })

  it("lists and downloads the same run's artifact without looking elsewhere", async () => {
    process.env.ACTIONS_RUNTIME_TOKEN = 'runtime'
    prepared({})
    artifact.listArtifacts.mockResolvedValue({
      artifacts: [{ name: 'sonar-fork-analysis-key', id: 3, size: 1 }]
    })
    artifact.downloadArtifact.mockImplementation(async (_id, options) => {
      cpSync(artifactDir, options!.path!, { recursive: true })
      return { downloadPath: options!.path! }
    })

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(artifact.listArtifacts.mock.calls[0][0]).not.toHaveProperty('findBy')
    const [id, options] = artifact.downloadArtifact.mock.calls[0]
    expect(id).toBe(3)
    expect(options).not.toHaveProperty('findBy')
  })

  it('posts no status where the job itself shows on the pull request', async () => {
    prepared({})

    await run()

    expect(request).not.toHaveBeenCalled()
  })

  it('refuses a pull request whose branch name would expand into the token', async () => {
    process.env.GITHUB_EVENT_NAME = 'pull_request'
    writeFileSync(
      process.env.GITHUB_EVENT_PATH!,
      JSON.stringify({
        pull_request: {
          number: 7,
          head: {
            sha: 'head-sha',
            ref: '${env.SONAR_TOKEN}',
            repo: { full_name: 'forker/repo' }
          },
          base: { ref: 'main' }
        }
      })
    )
    prepared({})

    await run()

    expect(core.setFailed).toHaveBeenCalledWith(
      expect.stringContaining(
        'holds a placeholder the Sonar scanner would expand'
      )
    )
    expect(exec).not.toHaveBeenCalled()
  })

  it('refuses a checkout of another commit', async () => {
    prepared({})
    head = 'other'

    await run()

    expect(core.setFailed).toHaveBeenCalledWith(
      expect.stringContaining('check out that commit')
    )
    expect(exec).not.toHaveBeenCalled()
  })

  it('skips when nothing was prepared', async () => {
    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.notice).toHaveBeenCalledWith(
      expect.stringContaining('No sonar-fork-analysis-key artifact')
    )
    expect(exec).not.toHaveBeenCalled()
  })
})
