import * as core from '@actions/core'
import { DefaultArtifactClient, GHESNotSupportedError } from '@actions/artifact'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  checkNoLinks,
  formatProperties,
  recreateLinks,
  removeOutwardLinks,
  readManifest,
  removeProjectSettings,
  resolveSettings,
  trustedProperties,
  unpackWorkspace
} from './analyze.js'
import { detectBuildTool, type BuildTool } from './build-tool.js'
import { prepareCheckout, verifyCheckout } from './checkout.js'
import {
  buildFailure,
  sonarBuildArguments,
  missingAnalysis,
  sonarProperties
} from './direct.js'
import { jobEnvironment, toolEnvironment } from './environment.js'
import { readInputs, type Inputs } from './inputs.js'
import {
  definitions,
  scannerServer,
  serverLanguages,
  untestedLanguages
} from './languages.js'
import { resolveMode } from './mode.js'
import {
  choosePullRequest,
  goneHint,
  pullRequestGone,
  resolveOrigin,
  type Context,
  type Origin,
  type PullRequest,
  type PullRequestEvent,
  type WorkflowRunEvent
} from './origin.js'
import {
  ARTIFACT_FORMAT,
  ARTIFACT_PREFIX,
  artifactName,
  directArtifactName,
  missingDump,
  npmSimulationProperties,
  pythonSimulationProperties,
  resolveModuleBases,
  simulationFailure,
  simulationProperties,
  STAND_IN_SCRIPT,
  stageAnalysis,
  typeInformation,
  type TypeInformation
} from './prepare.js'
import { runProgram } from './program.js'
import { parseNpmDump, parseProperties, parsePythonDump } from './properties.js'
import { findNewReport, snapshotReports } from './report.js'
import { installScanner } from './scanner.js'
import { forgetSecrets, secret } from './secrets.js'
import {
  noReporter,
  runStatusTarget,
  trackedReporter,
  type Reporter
} from './status.js'
import { filterSettings, moduleTree } from './settings.js'
import {
  analyzeSummary,
  directSummary,
  failedSummary,
  prepareSummary,
  readReport,
  reason,
  skippedSummary,
  writeSummary
} from './summary.js'
import { ErrorLines, ToolFailure } from './tool-errors.js'
import {
  resetWarnings,
  warn,
  warnLeftOut,
  warnedLeftOut,
  warningCount
} from './warnings.js'

async function direct(inputs: Inputs): Promise<void> {
  if (!inputs.projectKey) throw new Error('Input required: project-key')
  const workingDirectory = resolve(inputs.workingDirectory)
  const tool = detectBuildTool(
    workingDirectory,
    inputs.buildTool,
    resolve(process.env.GITHUB_WORKSPACE ?? process.cwd())
  )
  warnWithoutSettings(tool, workingDirectory, inputs.buildArguments)
  const args = sonarBuildArguments(
    tool,
    inputs.buildGoals,
    sonarProperties(inputs),
    inputs.buildArguments
  )

  core.info(`Analysing the ${tool.name} build in ${workingDirectory}`)
  // The token goes through the environment, which the scanner reads, so it never shows up in a command line.
  const env = { ...jobEnvironment(), SONAR_TOKEN: inputs.token }
  const reportsBefore = snapshotReports(workingDirectory)
  let errorOutput = ''
  const errors = new ErrorLines(tool.name)
  const exitCode = await runProgram(
    await executable(tool, inputs.scannerVersion),
    args,
    {
      cwd: workingDirectory,
      env,
      ignoreReturnCode: true,
      listeners: {
        stdout: errors.stdout,
        stderr: (data) => {
          errorOutput += data.toString()
          errors.stderr(data)
        }
      }
    }
  )
  if (exitCode !== 0)
    throw new ToolFailure(
      buildFailure(tool, exitCode, errorOutput),
      errors.end()
    )
  // Sanity check against misconfiguration, e.g. Gradle running another task matching 'sonar'. Not a
  // guarantee: the build can write any report it likes.
  const report = findNewReport(workingDirectory, reportsBefore)
  if (!report) throw new Error(missingAnalysis(tool))
  await leaveDirectNote(inputs.projectKey)
  writeSummary(() =>
    directSummary({
      projectKey: inputs.projectKey,
      tool: tool.name,
      scannerVersion: inputs.scannerVersion,
      report: readReport(readFileSync(report, 'utf8')),
      warnings: warningCount()
    })
  )
}

const NOTE_DAYS = 35

// Tells a fork path's analysis, which runs after every build, that this one already analysed.
async function leaveDirectNote(projectKey: string): Promise<void> {
  if (!process.env.ACTIONS_RUNTIME_TOKEN) return
  // GitHub cancels a run after 35 days, approval waits included, so a note kept that long outlives
  // any build that still completes. The repository may keep artifacts for less, and an expired
  // artifact is no longer listed.
  const limit = Number.parseInt(process.env.GITHUB_RETENTION_DAYS ?? '', 10)
  const days = Number.isNaN(limit) ? NOTE_DAYS : Math.min(NOTE_DAYS, limit)
  if (days < NOTE_DAYS) {
    core.notice(
      `This repository keeps artifacts ${days} days: if this build completes more than ${days} days after its analysis, e.g. after a deployment approval, the fork path will report that it left nothing to analyse.`
    )
  }
  const note = join(tempDirectory(), 'analysed-directly.json')
  writeFileSync(note, JSON.stringify({ format: ARTIFACT_FORMAT }))
  try {
    await new DefaultArtifactClient().uploadArtifact(
      directArtifactName(projectKey),
      [note],
      dirname(note),
      { retentionDays: days }
    )
  } catch (error) {
    // No artifacts there, so no fork path to tell either.
    if (error instanceof GHESNotSupportedError) return
    const message = error instanceof Error ? error.message : String(error)
    const clash = /\(409\)/.test(message)
      ? '; analyses in one workflow need distinct project keys'
      : ''
    warn(
      `Could not note the direct analysis for the fork path: ${message}${clash}`
    )
  }
}

async function prepare(inputs: Inputs): Promise<void> {
  if (!inputs.projectKey) throw new Error('Input required: project-key')
  const name = artifactName(inputs.projectKey)
  const workingDirectory = resolve(inputs.workingDirectory)
  const tool = detectBuildTool(
    workingDirectory,
    inputs.buildTool,
    resolve(process.env.GITHUB_WORKSPACE ?? process.cwd())
  )
  warnWithoutSettings(tool, workingDirectory, inputs.buildArguments)
  const temp = tempDirectory()
  const settings = await simulate(tool, workingDirectory, temp, inputs)
  const { kept, dropped, replaced, ignored } = filterSettings(settings)
  core.debug(`Settings the analysis sets itself: ${replaced.join(', ')}`)
  core.info(
    `Ignored ${ignored.length} environment variables and JVM properties`
  )
  // Maven repeats command-line and parent settings in every module.
  const tree = moduleTree(settings)
  const left = new Set(dropped.map((key) => tree.split(key).bareKey))
  if (left.size > 0) {
    warn(
      `The analysis of pull requests leaves out these settings: ${[...left].join(', ')}. Pass them to the analysis job's build-arguments if it needs them.`
    )
  }

  // The analysis takes the organization only from its own input, so one set only in the build would
  // send the fork path's analysis to no organization at all.
  if (settings.get('sonar.organization') && !inputs.organization) {
    warn(
      `The build sets sonar.organization, which the analysis of pull requests takes only from the sonar-organization input: set it in both workflows.`
    )
  }

  const workspace = process.env.GITHUB_WORKSPACE ?? process.cwd()
  const types = nodeTypes(tool, workingDirectory, workspace)
  const staging = join(temp, 'artifact')
  const staged = stageAnalysis(
    kept,
    {
      workspace,
      home: homedir()
    },
    staging,
    tool.name,
    pullRequestNumber(),
    types.files,
    types.links
  )
  warnLeftOut(
    staged.leftOut,
    (counts) =>
      `The artifact leaves out ${counts} outside the workspace. The job summary lists them.`
  )

  if (!process.env.ACTIONS_RUNTIME_TOKEN) {
    warn(
      `Not running in GitHub Actions, so ${name} was not uploaded: ${staging}`
    )
    return
  }
  const upload = await new DefaultArtifactClient().uploadArtifact(
    name,
    staged.files,
    staging,
    {
      retentionDays: 1
    }
  )
  core.info(`Uploaded ${name} with ${staged.files.length} files`)
  writeSummary(() =>
    prepareSummary({
      artifact: name,
      pullRequest: pullRequestNumber() !== undefined,
      settings: Object.keys(staged.settings).length,
      leftOut: [...left],
      outside: staged.leftOut,
      files: staged.files.length,
      bytes: upload.size,
      warnings: warningCount()
    })
  )
}

// Runs the build's Sonar tool in simulation mode, without the token, and reads the settings it wrote.
async function simulate(
  tool: BuildTool,
  workingDirectory: string,
  temp: string,
  inputs: Inputs
): Promise<Map<string, string>> {
  const npm = tool.name === 'npm'
  const python = tool.name === 'python'
  const dump = join(temp, npm || python ? 'dump.json' : 'dump.properties')
  let simulation = simulationProperties(dump)
  if (npm || python) {
    const placeholder = join(temp, 'placeholder.jar')
    writeFileSync(placeholder, '')
    const home = join(temp, 'sonar-home')
    mkdirSync(home)
    if (npm) {
      simulation = npmSimulationProperties(
        dump,
        placeholder,
        home,
        inputs.hostUrl
      )
    } else {
      // Next to the dump, where the script writes it.
      const script = join(temp, 'stand-in.mjs')
      writeFileSync(script, STAND_IN_SCRIPT)
      simulation = pythonSimulationProperties(
        { node: process.execPath, script },
        placeholder,
        home
      )
    }
  }
  // Last, so build-arguments can't override them.
  const args = sonarBuildArguments(
    tool,
    inputs.buildGoals,
    [],
    [...inputs.buildArguments, ...simulation]
  )

  core.info(
    `Preparing the analysis of the ${tool.name} build in ${workingDirectory}`
  )
  const env = jobEnvironment()
  delete env.SONAR_TOKEN
  // The stand-in runs on the action's Node, so nothing should load into it.
  if (python) delete env.NODE_OPTIONS
  let errorOutput = ''
  const collect = (data: Buffer): void => {
    errorOutput += data.toString()
  }
  const errors = new ErrorLines(tool.name)
  const exitCode = await runProgram(
    await executable(tool, inputs.scannerVersion),
    args,
    {
      cwd: workingDirectory,
      env,
      ignoreReturnCode: true,
      listeners: {
        stdout: (data) => {
          // The npm scanner prints its errors to standard output.
          if (npm) collect(data)
          errors.stdout(data)
        },
        stderr: (data) => {
          collect(data)
          errors.stderr(data)
        }
      }
    }
  )
  if (exitCode !== 0)
    throw new ToolFailure(
      python
        ? simulationFailure(exitCode, errorOutput)
        : buildFailure(tool, exitCode, errorOutput),
      errors.end()
    )
  if (!existsSync(dump)) throw new Error(missingDump(tool))

  // The dump holds the build's whole environment, so it never leaves this machine.
  const text = readFileSync(dump, 'utf8')
  rmSync(dump)
  return resolveModuleBases(parseDump(tool, text), workingDirectory)
}

function parseDump(tool: BuildTool, text: string): Map<string, string> {
  if (tool.name === 'npm') return parseNpmDump(text)
  if (tool.name === 'python') return parsePythonDump(text)
  return parseProperties(text)
}

// The type declarations a Node project's analysis needs from node_modules.
function nodeTypes(
  tool: BuildTool,
  workingDirectory: string,
  workspace: string
): TypeInformation {
  const types = typeInformation(workingDirectory, workspace)
  if (types.files.length > 0 || types.links.length > 0) {
    const bytes = types.files.reduce(
      (sum, path) => sum + statSync(path).size,
      0
    )
    const outside =
      types.outside > 0
        ? `, leaving out ${types.outside} links that lead outside the workspace`
        : ''
    core.info(
      `Shipping ${types.files.length} type declaration files (${Math.ceil(bytes / 1_048_576)} MB) and ${types.links.length} links from node_modules${outside}`
    )
  } else if (
    // A Maven or Gradle build may keep a package.json only for tooling, such as Git hooks.
    (tool.name === 'npm' || tool.name === 'scanner') &&
    existsSync(join(workingDirectory, 'package.json'))
  ) {
    core.info(
      'No type declarations found in node_modules: the analysis of pull requests resolves fewer types'
    )
  }
  return types
}

// Tells the analysis which pull request this build is for, in case several share its head.
function pullRequestNumber(): number | undefined {
  const eventPath = process.env.GITHUB_EVENT_PATH
  if (process.env.GITHUB_EVENT_NAME !== 'pull_request' || !eventPath)
    return undefined
  const event = JSON.parse(readFileSync(eventPath, 'utf8')) as PullRequestEvent
  return event.pull_request.number
}

// Only reached with build-tool: scanner. Without settings the scanner analyses the whole directory,
// which usually means working-directory points at the wrong place.
function warnWithoutSettings(
  tool: BuildTool,
  directory: string,
  buildArguments: string[]
): void {
  if (
    tool.name === 'scanner' &&
    !existsSync(join(directory, 'sonar-project.properties')) &&
    !buildArguments.some((arg) => arg.startsWith('-Dsonar.sources='))
  )
    warn(
      `No sonar-project.properties in ${directory}, so the scanner analyses the whole directory: add one with sonar.sources or point working-directory at the project`
    )
}

// Without a build to run, the action runs the scanner CLI itself.
async function executable(tool: BuildTool, version: string): Promise<string> {
  // Which copy runs depends on the project's environment, so the log says.
  if (tool.name === 'python')
    core.info(`Running ${[tool.executable, ...tool.prefix].join(' ')}`)
  return tool.name === 'scanner' ? installScanner(version) : tool.executable
}

function tempDirectory(): string {
  return mkdtempSync(
    join(process.env.RUNNER_TEMP ?? tmpdir(), 'sonar-fork-analysis-')
  )
}

type FindOptions = {
  findBy?: {
    token: string
    workflowRunId: number
    repositoryOwner: string
    repositoryName: string
  }
}

// An artifact of the build: in its run, or in this one when analysing within the same run.
type Found = { id: number; options: FindOptions } | { local: string }

// What the build left: its artifacts by name, or a local directory outside GitHub Actions.
type Listed =
  { ids: Map<string, number>; options: FindOptions } | { local: string }

async function listArtifacts(
  origin: Origin,
  context: Context
): Promise<Listed> {
  if (!process.env.ACTIONS_RUNTIME_TOKEN) {
    const local = process.env.SONAR_FORK_ANALYSIS_ARTIFACT
    if (!local) return { ids: new Map(), options: {} }
    warn(`Not running in GitHub Actions, analysing ${local}`)
    return { local }
  }
  const [owner = '', repo = ''] = context.repository.split('/')
  const options: FindOptions =
    origin.runId === undefined
      ? {}
      : {
          findBy: {
            token: context.token,
            workflowRunId: origin.runId,
            repositoryOwner: owner,
            repositoryName: repo
          }
        }
  const { artifacts } = await new DefaultArtifactClient().listArtifacts({
    ...options,
    // A re-run build may have uploaded the same name again.
    latest: true
  })
  return {
    ids: new Map(artifacts.map((artifact) => [artifact.name, artifact.id])),
    options
  }
}

async function downloadArtifact(found: Found, temp: string): Promise<string> {
  if ('local' in found) return found.local
  const path = join(temp, 'artifact')
  await new DefaultArtifactClient().downloadArtifact(found.id, {
    ...found.options,
    path
  })
  return path
}

async function analyze(inputs: Inputs, report: Reporter): Promise<void> {
  const workspace = resolve(process.env.GITHUB_WORKSPACE ?? process.cwd())
  const eventPath = process.env.GITHUB_EVENT_PATH
  const context: Context = {
    eventName: process.env.GITHUB_EVENT_NAME ?? '',
    event: eventPath
      ? (JSON.parse(readFileSync(eventPath, 'utf8')) as unknown)
      : {},
    repository: process.env.GITHUB_REPOSITORY ?? '',
    sha: process.env.GITHUB_SHA ?? '',
    refName: process.env.GITHUB_REF_NAME ?? '',
    apiUrl: process.env.GITHUB_API_URL ?? 'https://api.github.com',
    token: inputs.githubToken
  }
  await analyzeRun(inputs, context, workspace, report)
}

// Posts pending only once there is something to analyse, so a build that analysed directly, or did
// not concern this project, stays quiet.
async function analyzeRun(
  inputs: Inputs,
  context: Context,
  workspace: string,
  report: Reporter
): Promise<void> {
  if (!inputs.projectKey) throw new Error('Input required: project-key')
  const origin = await resolveOrigin(context)
  if ('skip' in origin) {
    core.notice(origin.skip.text)
    writeSummary(() => skippedSummary(origin.skip))
    return
  }

  // Listed before checking out, so a run with nothing to do takes seconds.
  const name = artifactName(inputs.projectKey)
  const listed = await listArtifacts(origin, context)
  let found: Found
  if ('local' in listed) {
    found = listed
  } else if (listed.ids.has(name)) {
    found = { id: listed.ids.get(name) as number, options: listed.options }
  } else if (listed.ids.has(directArtifactName(inputs.projectKey))) {
    const why = reason`The build already analysed this commit directly.`
    core.info(why.text)
    writeSummary(() => skippedSummary(why))
    return
  } else if (
    [...listed.ids.keys()].some((n) => n.startsWith(ARTIFACT_PREFIX))
  ) {
    // E.g. a monorepo build that skipped this project because none of its files changed.
    const why = reason`The build prepared other projects, not ${inputs.projectKey}.`
    core.info(why.text)
    writeSummary(() => skippedSummary(why))
    return
  } else {
    // Without the artifact the Sonar check never comes; this status says why.
    const why = reason`No ${name} artifact: the build left nothing to analyse.`
    core.notice(why.text)
    writeSummary(() => skippedSummary(why))
    await report('failure', 'The build left nothing to analyse')
    return
  }
  // Only needed from here: a missing token does not matter when there is nothing to analyse.
  if (!inputs.token) {
    throw new Error('No Sonar token available, set the sonar-token input.')
  }

  await report('pending', 'Analysing')
  const result = await analyzeCommit(inputs, context, origin, workspace, found)
  if ('gone' in result) {
    const why = reason`The build's pull request #${result.gone} is closed or has newer commits: nothing to analyse.`
    core.notice(why.text)
    writeSummary(() => skippedSummary(why))
    await report(
      'success',
      `Skipped: the build was for #${String(result.gone)}`
    )
    return
  }
  await report('success', 'Analysed')
}

async function analyzeCommit(
  inputs: Inputs,
  context: Context,
  origin: Origin,
  workspace: string,
  found: Found
): Promise<{ analysed: true } | { gone: number }> {
  const name = artifactName(inputs.projectKey)
  const serverUrl = process.env.GITHUB_SERVER_URL ?? 'https://github.com'
  const adopted = await prepareCheckout(workspace, {
    serverUrl,
    repository: context.repository,
    sha: origin.headSha,
    token: inputs.githubToken
  })
  await verifyCheckout(
    workspace,
    origin.headSha,
    `${serverUrl}/${context.repository}`,
    adopted
  )
  const temp = tempDirectory()
  // /proc/self/cwd leads to the working directory of whichever process reads it: the checkout for the
  // action, where the runner starts it, so the sweep would keep a link to it. From here it leads out
  // of the checkout, as it does for the scanner.
  process.chdir(temp)
  const removedLinks = removeOutwardLinks(workspace)

  const artifact = await downloadArtifact(found, temp)
  checkNoLinks(artifact)
  const manifest = readManifest(
    readFileSync(join(artifact, 'settings.json'), 'utf8'),
    name
  )
  let pullRequest: PullRequest | undefined
  let choiceWarning: string | undefined
  if (origin.pullRequests) {
    const candidates = origin.pullRequests
    const gone = goneHint(candidates, manifest.pullRequest)
    const head = {
      repository: origin.repository,
      branch: candidates[0]?.branch ?? '',
      sha: origin.headSha
    }
    if (gone !== undefined && (await pullRequestGone(context, head, gone)))
      return { gone }
    // A hint naming none of the candidates leaves the choice to them.
    const choice = choosePullRequest(candidates, manifest.pullRequest)
    pullRequest = choice.pullRequest
    choiceWarning = choice.warning
  }

  // Sources are checked against the checkout before anything is unpacked into it.
  const home = join(temp, 'home')
  const resolved = resolveSettings(manifest.settings, workspace, home)
  removeProjectSettings(workspace)
  const leftOut = [
    ...removedLinks,
    ...resolved.leftOut,
    ...unpackWorkspace(
      join(artifact, 'workspace'),
      workspace,
      resolved.sourceRoots,
      resolved.reports
    ),
    ...recreateLinks(workspace, manifest.links)
  ]
  if (existsSync(join(artifact, 'home')))
    cpSync(join(artifact, 'home'), home, { recursive: true })
  warnLeftOut(
    leftOut,
    (counts) =>
      `The analysis left out ${counts}. The job summary lists them and the log says why.`
  )
  if (choiceWarning) warn(choiceWarning)

  const properties = resolved.properties
  if (!properties.has('sonar.projectBaseDir'))
    properties.set('sonar.projectBaseDir', workspace)
  const scanner = await installScanner(inputs.scannerVersion)
  const env = toolEnvironment()
  // Java names files in the locale's encoding; without a UTF-8 one, e.g. in a bare container, it reads
  // a non-ASCII name as '?', which is not the path checked here.
  if (process.platform === 'linux') env.LC_ALL = 'C.UTF-8'
  // Not the checkout: the engine starts tools in its working directory, e.g. dotnet build -version for
  // its analytics, and they read their configuration there. The settings name every path in full.
  const cwd = join(temp, 'run')
  mkdirSync(cwd)
  const settingsFile = join(temp, 'sonar-project.properties')
  const args = [`-Dproject.settings=${settingsFile}`, ...inputs.buildArguments]
  const settings = (languages: string[]): void => {
    const trusted = trustedProperties(
      inputs,
      { headSha: origin.headSha, pullRequest, branch: origin.branch },
      join(temp, 'scannerwork'),
      languages
    )
    for (const [key, value] of trusted) properties.set(key, value)
    writeFileSync(settingsFile, formatProperties(properties))
  }
  // The same settings and environment as the analysis, without the languages it doesn't know yet.
  settings([])
  const host = await withoutCommands(() =>
    scannerServer(
      scanner,
      args,
      { cwd, env: { ...env } },
      join(temp, 'server.properties')
    )
  )
  const languages = await serverLanguages(host, inputs.token)
  settings(languages)

  const { off, turnedOn } = logUntestedLanguages(
    untestedLanguages(languages),
    inputs.buildArguments
  )
  core.info(`Analysing ${name}`)
  env.SONAR_TOKEN = inputs.token
  const errors = new ErrorLines('scanner')
  const exitCode = await withoutCommands(() =>
    runProgram(scanner, args, {
      cwd,
      env,
      ignoreReturnCode: true,
      listeners: { stdout: errors.stdout, stderr: errors.stderr }
    })
  )
  if (exitCode !== 0)
    throw new ToolFailure(
      `The Sonar scanner failed with exit code ${exitCode}`,
      errors.end()
    )
  const reportTask = join(temp, 'scannerwork', 'report-task.txt')
  writeSummary(() =>
    analyzeSummary({
      pullRequest: pullRequest?.key,
      branch: pullRequest?.branch ?? origin.branch,
      repository: origin.repository,
      commit: origin.headSha,
      scannerVersion: inputs.scannerVersion,
      untested: off,
      turnedOn,
      leftOut,
      report: existsSync(reportTask)
        ? readReport(readFileSync(reportTask, 'utf8'))
        : undefined,
      warnings: warningCount()
    })
  )
  return { analysed: true }
}

// The scanner prints module names and paths from the artifact and the checkout; none of it may pass
// for a workflow command.
async function withoutCommands<T>(run: () => Promise<T>): Promise<T> {
  const resume = randomUUID()
  core.info(`::stop-commands::${resume}`)
  try {
    return await run()
  } finally {
    core.info(`::${resume}::`)
  }
}

function logUntestedLanguages(
  languages: string[],
  buildArguments: string[]
): { off: string[]; turnedOn: string[] } {
  const turnedOn = definitions(buildArguments)
    .map(([key]) => key)
    .filter((key) => key.startsWith('sonar.lang.patterns.'))
  const off = languages.filter(
    (language) => !turnedOn.includes(`sonar.lang.patterns.${language}`)
  )
  if (off.length > 0)
    core.info(
      `The analyzers of languages this action isn't tested with stay off: ${off.join(', ')}. To turn one on, set sonar.lang.patterns.<language> in build-arguments.`
    )
  for (const key of new Set(turnedOn))
    core.info(
      `build-arguments set ${key}: that language's analyzer runs with the token.`
    )
  // Patterns for a tested language only change its files: it was never off.
  const untested = [...new Set(turnedOn)].filter((key) =>
    languages.includes(key.slice('sonar.lang.patterns.'.length))
  )
  return { off, turnedOn: untested }
}

// Whether the run a workflow_run follows built code that no one with write access put here: a pull
// request's, another repository's, or a bot's own branch, such as Dependabot's.
function followsUntrustedRun(eventName: string): boolean {
  const eventPath = process.env.GITHUB_EVENT_PATH
  if (eventName !== 'workflow_run' || !eventPath) return false
  const { workflow_run: run, repository } = JSON.parse(
    readFileSync(eventPath, 'utf8')
  ) as WorkflowRunEvent
  return (
    run.event.startsWith('pull_request') ||
    run.head_repository.full_name.toLowerCase() !==
      (process.env.GITHUB_REPOSITORY ?? '').toLowerCase() ||
    // A bot that pushes to the default branch merges what people approved. A maintainer who re-runs
    // a bot's run becomes only its triggering actor.
    (run.head_branch !== repository.default_branch &&
      [run.actor, run.triggering_actor].some(
        (account) => account?.type === 'Bot'
      ))
  )
}

async function dispatch(inputs: Inputs, report: Reporter): Promise<void> {
  const eventName = process.env.GITHUB_EVENT_NAME ?? ''
  const resolution = resolveMode(
    inputs.mode,
    eventName,
    inputs.token,
    followsUntrustedRun(eventName)
  )
  if (resolution.warning) warn(resolution.warning)
  core.info(`Mode: ${resolution.mode}`)

  switch (resolution.mode) {
    case 'direct':
      return direct(inputs)
    case 'prepare':
      return prepare(inputs)
    case 'analyze':
      return analyze(inputs, report)
  }
}

// Under workflow_run the job does not show on the pull request, so a status reports its failures.
// GitHub names the commit the triggering run built, so the status has somewhere to go before anything
// can fail, the reading of the inputs included.
function workflowRunReporter(): Reporter {
  const target = runStatusTarget()
  return target ? trackedReporter(target) : noReporter
}

export async function run(): Promise<void> {
  let report: Reporter = noReporter
  resetWarnings()
  forgetSecrets()
  try {
    report = workflowRunReporter()
    const inputs = readInputs()
    secret(inputs.token)
    secret(inputs.githubToken)
    await dispatch(inputs, report)
  } catch (error) {
    // Not the message: it may quote the artifact, i.e. words of the fork's choosing. The run has it.
    await report('failure', 'The analysis failed, see the run')
    const message = error instanceof Error ? error.message : String(error)
    core.setFailed(message)
    writeSummary(() =>
      failedSummary({
        message,
        output: error instanceof ToolFailure ? error.lines : undefined,
        leftOut: warnedLeftOut(),
        warnings: warningCount()
      })
    )
  }
}
