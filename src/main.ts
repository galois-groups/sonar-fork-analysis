import * as core from '@actions/core'
import { readFileSync } from 'node:fs'
import { readInputs, type Inputs } from './inputs.js'
import { resolveMode } from './mode.js'
import type { WorkflowRunEvent } from './origin.js'
import { analyze } from './run-analyze.js'
import { direct } from './run-direct.js'
import { prepare } from './run-prepare.js'
import { forgetSecrets, secret } from './secrets.js'
import {
  noReporter,
  runStatusTarget,
  trackedReporter,
  type Reporter
} from './status.js'
import { failedSummary, writeSummary } from './summary.js'
import { ToolFailure } from './tool-errors.js'
import { resetWarnings, warn, warnedLeftOut, warningCount } from './warnings.js'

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
