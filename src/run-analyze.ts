import * as core from '@actions/core'
import { DefaultArtifactClient } from '@actions/artifact'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import {
  formatProperties,
  readManifest,
  resolveSettings,
  trustedProperties
} from './analyze.js'
import { prepareCheckout, verifyCheckout } from './checkout.js'
import { toolEnvironment } from './environment.js'
import type { Inputs } from './inputs.js'
import {
  analysisTarget,
  isolatedScan,
  sandboxEnvironment,
  sandboxProperties
} from './isolated-scan.js'
import {
  definitions,
  scannerServer,
  serverLanguages,
  untestedLanguages
} from './languages.js'
import {
  choosePullRequest,
  goneHint,
  pullRequestGone,
  resolveOrigin,
  type Context,
  type Origin,
  type PullRequest
} from './origin.js'
import { ARTIFACT_PREFIX, artifactName, directArtifactName } from './prepare.js'
import { runProgram } from './program.js'
import { realPath } from './real-path.js'
import { tempDirectory } from './run-common.js'
import { sandboxReady } from './sandbox.js'
import { installScanner } from './scanner.js'
import {
  checkNoLinks,
  recreateLinks,
  removeOutwardLinks,
  removeProjectSettings,
  unpackWorkspace
} from './unpack.js'
import type { Reporter } from './status.js'
import {
  analyzeSummary,
  dashboard,
  reason,
  skippedSummary,
  writeSummary
} from './summary.js'
import { ErrorLines, ToolFailure } from './tool-errors.js'
import { warn, warnLeftOut, warningCount } from './warnings.js'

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

export async function analyze(inputs: Inputs, report: Reporter): Promise<void> {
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
  // Before anything of the pull request is here, which must have no say in it. From then on, nothing
  // goes back to running without the sandbox.
  const sandboxed = await sandboxReady(inputs.sandbox, inputs.scannerVersion)
  const result = await analyzeCommit(
    inputs,
    context,
    origin,
    workspace,
    found,
    sandboxed
  )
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
  found: Found,
  sandboxed: boolean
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
  const shipped = join(artifact, 'workspace')
  const resolved = resolveSettings(manifest.settings, workspace, home, shipped)
  removeProjectSettings(workspace)
  const leftOut = [
    ...removedLinks,
    ...resolved.leftOut,
    ...unpackWorkspace(
      shipped,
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
  const server = await withoutCommands(() =>
    scannerServer(
      scanner,
      args,
      { cwd, env: { ...env } },
      join(temp, 'server.properties')
    )
  )
  const languages = await serverLanguages(server.host, inputs.token)
  settings(languages)

  const { off, turnedOn } = logUntestedLanguages(
    untestedLanguages(languages),
    inputs.buildArguments
  )
  core.info(`Analysing ${name}`)
  const errors = new ErrorLines('scanner')
  const listeners = { stdout: errors.stdout, stderr: errors.stderr }
  const target = analysisTarget(properties, inputs.buildArguments, server)
  const exitCode = await withoutCommands(() => {
    if (!sandboxed)
      return runProgram(scanner, args, {
        cwd,
        env: { ...env, SONAR_TOKEN: inputs.token },
        ignoreReturnCode: true,
        listeners
      })
    const unpacked = dirname(dirname(scanner))
    writeFileSync(settingsFile, formatProperties(sandboxProperties(properties)))
    const user = join(temp, 'user')
    mkdirSync(user)
    return isolatedScan(
      scanner,
      args,
      {
        server,
        target,
        token: inputs.token,
        temp,
        cwd,
        // The settings name the checkout by either path.
        readOnly: {
          [unpacked]: unpacked,
          [workspace]: workspace,
          [realPath(workspace)]: workspace
        },
        environment: sandboxEnvironment(env, user, inputs.token)
      },
      listeners
    )
  })
  if (exitCode !== 0)
    throw new ToolFailure(
      `The Sonar scanner failed with exit code ${exitCode}`,
      errors.end()
    )
  // Not from the scanner's report-task.txt, which code in the sandbox could write.
  const page = dashboard(server.host, target)
  core.info(`See the analysis: ${page}`)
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
      report: { serverUrl: server.host, dashboardUrl: page },
      sandboxed,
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
