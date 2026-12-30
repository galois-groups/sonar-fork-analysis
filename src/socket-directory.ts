import * as core from '@actions/core'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const SOCKET = 'socket'
const STATE = 'socketDirectory'

// Outside the runner's own temporary directory, as a socket's path may only have some 100 characters.
export function socketDirectory(): { directory: string; socket: string } {
  const directory = mkdtempSync(join(tmpdir(), 'sonar-proxy-'))
  core.saveState(STATE, directory)
  return { directory, socket: join(directory, SOCKET) }
}

// After a cancelled run, which removes nothing itself. The runner doesn't empty this directory.
export function cleanUpSocketDirectory(): void {
  const directory = core.getState(STATE)
  if (directory) rmSync(directory, { recursive: true, force: true })
}
