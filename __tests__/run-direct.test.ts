import { describe, it, expect, afterEach, vi } from 'vitest'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as artifact from '../__fixtures__/artifact.js'
import * as core from '../__fixtures__/core.js'
import { exec } from '../__fixtures__/exec.js'
import {
  writeReport,
  DEFAULT_VERSION,
  TOKEN,
  escaped,
  inputVariables,
  inputs,
  installScanner,
  project,
  run,
  runAsAction,
  summary
} from '../__fixtures__/action.js'

let analyses = 0
describe('run in direct mode', () => {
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
