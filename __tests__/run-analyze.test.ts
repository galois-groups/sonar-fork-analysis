import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import * as artifact from '../__fixtures__/artifact.js'
import * as core from '../__fixtures__/core.js'
import { linux } from '../__fixtures__/platform.js'
import { exec, getExecOutput } from '../__fixtures__/exec.js'
import { answer, request } from '../__fixtures__/http.js'
import {
  NO_FILE,
  TOKEN,
  escaped,
  inputs,
  installScanner,
  project,
  resolvedSettings,
  run,
  sandboxReady,
  serverLanguages,
  summary
} from '../__fixtures__/action.js'
import { parseProperties } from '../src/properties.js'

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

  it("puts the reports Python's pattern names among the sources, and no other file", async () => {
    const pattern = 'reports/*.xml'
    prepared({
      'sonar.projectBaseDir': '{workspace}',
      'sonar.sources': '.',
      'sonar.python.xunit.reportPath': pattern
    })
    mkdirSync(join(artifactDir, 'workspace', 'reports'))
    for (const name of ['1.xml', '2.xml', 'evil.py'])
      writeFileSync(join(artifactDir, 'workspace', 'reports', name), '')

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    const settings = parseProperties(
      readFileSync(
        exec.mock.calls[0][1]![0].replace('-Dproject.settings=', ''),
        'utf8'
      )
    )
    expect(settings.get('sonar.python.xunit.reportPath')).toBe(pattern)
    expect(readdirSync(join(project, 'reports')).toSorted()).toEqual([
      '1.xml',
      '2.xml'
    ])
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

  it('links the summary to the analysis, whatever the scanner reported', async () => {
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
        'serverUrl=https://sonarcloud.io\ndashboardUrl=https://sonarcloud.io/dashboard?id=other\n'
      )
      return 0
    })

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.info).toHaveBeenCalledWith(
      'See the analysis: https://sonarcloud.io/dashboard?id=key'
    )
    expect(summary()).toContain(
      '<a href="https&#58;&#47;&#47;sonarcloud&#46;io&#47;dashboard&#63;id&#61;key">See the analysis</a>'
    )
  })

  it.runIf(linux)('keeps the token out of the sandbox', async () => {
    inputs.sandbox = 'true'
    inputs['sonar-host-url'] = 'https://sonarcloud.io'
    inputs['build-arguments'] = `-Dsonar.token=${TOKEN}\n-Dsonar.projectName=x`
    process.env.GITHUB_STEP_SUMMARY = join(project, 'summary.md')
    prepared({ 'sonar.sources': 'src' })
    let settings = new Map<string, string>()
    let home = ''
    exec.mockImplementation(async (_tool, args) => {
      const file = args!.find((arg) => arg.startsWith('-Dproject.settings='))!
      settings = parseProperties(readFileSync(file.split('=')[1], 'utf8'))
      home = args![args!.indexOf('HOME') + 1]!
      expect(existsSync(home)).toBe(true)
      return 0
    })

    await run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(exec).toHaveBeenCalledTimes(1)
    const [tool, args, options] = exec.mock.calls[0]
    expect(tool).toBe('/usr/bin/bwrap')
    expect(options!.env).toEqual({})
    expect(JSON.stringify(args)).not.toContain(TOKEN)
    expect(args).toContain('/opt/sonar-scanner/bin/sonar-scanner')
    for (const path of ['/opt/sonar-scanner', realpathSync(project)])
      expect(args!.join(' ')).toContain(`--ro-bind ${path} ${path}`)
    expect(args).toContain('-Dsonar.projectName=x')
    expect(args!.at(-1)).toMatch(/^-Dsonar\.scanner\.cdn\.host=http:\/\/127/)
    // This one would make the scanner ignore the proxy's address.
    expect(settings.has('sonar.host.url')).toBe(false)
    expect(settings.get('sonar.projectKey')).toBe('key')
    expect(summary()).toContain(' in a sandbox.')
  })

  it('takes no other word for the sandbox', async () => {
    inputs.sandbox = 'yes'
    prepared({})

    await run()

    expect(core.setFailed).toHaveBeenCalledWith(
      'sandbox must be auto, true or false'
    )
    expect(exec).not.toHaveBeenCalled()
  })

  it('reads nothing of the pull request before the sandbox works', async () => {
    prepared({})
    sandboxReady.mockRejectedValueOnce(new Error("The sandbox doesn't work"))

    await run()

    expect(core.setFailed).toHaveBeenCalledWith("The sandbox doesn't work")
    expect(installScanner).not.toHaveBeenCalled()
    expect(exec).not.toHaveBeenCalled()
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
      "build-arguments set sonar.lang.patterns.php: that language's analyzer runs."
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
    resolvedSettings.mockImplementationOnce(async (_scanner, args) => {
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
      return {
        server: {
          host: 'https://sonarqube.us',
          api: 'https://api.sonarqube.us'
        },
        settings: new Map([['sonar.projectKey', 'resolved']])
      }
    })

    await run()

    const [scanner, args, options] = resolvedSettings.mock.calls[0]
    const analysis = exec.mock.calls[0]
    expect(scanner).toBe(analysis[0])
    expect(args).toEqual(analysis[1])
    expect(options.cwd).toBe(analysis[2]!.cwd)
    expect(options.env.SONAR_TOKEN).toBeUndefined()
    expect({ ...options.env, SONAR_TOKEN: TOKEN }).toEqual(analysis[2]!.env)
    expect(resolvedSettings.mock.calls[0][3]).toBe(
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
    expect(core.info).toHaveBeenCalledWith(
      'See the analysis: https://sonarqube.us/dashboard?id=resolved'
    )
  })

  it('analyses nothing when the scanner names no server', async () => {
    prepared({})
    resolvedSettings.mockRejectedValueOnce(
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
