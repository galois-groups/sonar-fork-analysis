import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import * as artifact from '../__fixtures__/artifact.js'
import * as core from '../__fixtures__/core.js'
import { exec } from '../__fixtures__/exec.js'
import {
  escaped,
  inputVariables,
  inputs,
  installScanner,
  project,
  run,
  runAsAction,
  summary
} from '../__fixtures__/action.js'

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

  it.each(['ANDROID_HOME', 'ANDROID_SDK_ROOT'])(
    'finds the Android SDK through %s',
    async (variable) => {
      delete process.env.ANDROID_HOME
      delete process.env.ANDROID_SDK_ROOT
      const sdk = mkdtempSync(join(tmpdir(), 'sdk-'))
      process.env[variable] = sdk
      writeFileSync(join(sdk, 'android.jar'), '')
      simulate(
        `sonar.projectBaseDir=${project}\nsonar.java.libraries=${sdk.replaceAll('\\', '/')}/android.jar`
      )

      await run()

      rmSync(sdk, { recursive: true })
      const [, files] = artifact.uploadArtifact.mock.calls[0]
      expect(files.map((path) => basename(path))).toContain('android.jar')
    }
  )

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
