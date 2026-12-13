import * as core from '@actions/core'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BuildTool } from './build-tool.js'
import { installScanner } from './scanner.js'
import { warn } from './warnings.js'

// Only reached with build-tool: scanner. Without settings the scanner analyses the whole directory,
// which usually means working-directory points at the wrong place.
export function warnWithoutSettings(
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
export async function executable(
  tool: BuildTool,
  version: string
): Promise<string> {
  // Which copy runs depends on the project's environment, so the log says.
  if (tool.name === 'python')
    core.info(`Running ${[tool.executable, ...tool.prefix].join(' ')}`)
  return tool.name === 'scanner' ? installScanner(version) : tool.executable
}

export function tempDirectory(): string {
  return mkdtempSync(
    join(process.env.RUNNER_TEMP ?? tmpdir(), 'sonar-fork-analysis-')
  )
}
