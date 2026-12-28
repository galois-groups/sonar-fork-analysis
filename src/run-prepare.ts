import * as core from '@actions/core'
import { DefaultArtifactClient } from '@actions/artifact'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { detectBuildTool, type BuildTool } from './build-tool.js'
import { buildFailure, sonarBuildArguments } from './direct.js'
import { jobEnvironment } from './environment.js'
import type { Inputs } from './inputs.js'
import { typeInformation, type TypeInformation } from './node-types.js'
import type { PullRequestEvent } from './origin.js'
import {
  artifactName,
  missingDump,
  npmSimulationProperties,
  pythonSimulationProperties,
  resolveModuleBases,
  simulationFailure,
  simulationProperties,
  STAND_IN_SCRIPT,
  stageAnalysis
} from './prepare.js'
import { runProgram } from './program.js'
import { parseNpmDump, parseProperties, parsePythonDump } from './properties.js'
import { executable, tempDirectory, warnWithoutSettings } from './run-common.js'
import { filterSettings, moduleTree } from './settings.js'
import { prepareSummary, writeSummary } from './summary.js'
import { ErrorLines, ToolFailure } from './tool-errors.js'
import { warn, warnLeftOut, warningCount } from './warnings.js'

export async function prepare(inputs: Inputs): Promise<void> {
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
      home: homedir(),
      androidSdk: process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT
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
