import * as core from '@actions/core'
import { DefaultArtifactClient, GHESNotSupportedError } from '@actions/artifact'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { detectBuildTool } from './build-tool.js'
import {
  buildFailure,
  sonarBuildArguments,
  missingAnalysis,
  sonarProperties
} from './direct.js'
import { jobEnvironment } from './environment.js'
import type { Inputs } from './inputs.js'
import { ARTIFACT_FORMAT, directArtifactName } from './prepare.js'
import { runProgram } from './program.js'
import { findNewReport, snapshotReports } from './report.js'
import { executable, tempDirectory, warnWithoutSettings } from './run-common.js'
import { directSummary, readReport, writeSummary } from './summary.js'
import { ErrorLines, ToolFailure } from './tool-errors.js'
import { warn, warningCount } from './warnings.js'

export async function direct(inputs: Inputs): Promise<void> {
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
