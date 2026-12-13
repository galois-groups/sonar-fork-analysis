import { describe, it, expect, afterEach, vi } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as core from '../__fixtures__/core.js'
import { exec } from '../__fixtures__/exec.js'
import { answer, request } from '../__fixtures__/http.js'
import { writeReport, inputs, project, run } from '../__fixtures__/action.js'

describe('run', () => {
  const saved = { ...process.env }

  afterEach(() => {
    process.env = { ...saved }
  })

  it("refuses to build a pull request's, another repository's or a bot's run on workflow_run, and only warns for a person's push here", async () => {
    inputs.mode = 'direct'
    process.env.GITHUB_EVENT_NAME = 'workflow_run'
    process.env.GITHUB_REPOSITORY = 'owner/repo'
    const event = join(project, 'event.json')
    process.env.GITHUB_EVENT_PATH = event
    exec.mockImplementation(async (_tool, _args, options) => {
      writeReport(options!.cwd!)
      return 0
    })
    // The failure status of a refused run.
    request.mockResolvedValue(answer(201))
    const after = async (
      runEvent: string,
      repository: string,
      accounts: { actor?: unknown; triggering_actor?: unknown } = {},
      branch = 'main'
    ) => {
      vi.clearAllMocks()
      writeFileSync(
        event,
        JSON.stringify({
          repository: { default_branch: 'main' },
          workflow_run: {
            event: runEvent,
            head_branch: branch,
            head_repository: { full_name: repository },
            ...accounts
          }
        })
      )
      await run()
    }
    const bot = { type: 'Bot' }
    const person = { type: 'User' }

    try {
      // A pull request from this repository's own branch, as Dependabot opens them.
      await after('pull_request', 'owner/repo')
      expect(core.setFailed).toHaveBeenCalledWith(
        expect.stringContaining('Refusing to build on workflow_run')
      )
      expect(exec).not.toHaveBeenCalled()

      await after('push', 'fork/repo')
      expect(core.setFailed).toHaveBeenCalledWith(
        expect.stringContaining('Refusing to build on workflow_run')
      )
      expect(exec).not.toHaveBeenCalled()

      // A bot's push to a branch of its own, such as Dependabot's, whoever re-runs it.
      for (const accounts of [
        { actor: bot, triggering_actor: bot },
        { actor: bot, triggering_actor: person },
        { actor: person, triggering_actor: bot }
      ]) {
        await after('push', 'owner/repo', accounts, 'dependabot/npm/x')
        expect(core.setFailed).toHaveBeenCalledWith(
          expect.stringContaining('Refusing to build on workflow_run')
        )
        expect(exec).not.toHaveBeenCalled()
      }

      await after('pull_request_target', 'owner/repo')
      expect(core.setFailed).toHaveBeenCalledWith(
        expect.stringContaining('Refusing to build on workflow_run')
      )
      expect(exec).not.toHaveBeenCalled()

      // A person's push to a branch other than the default one.
      await after(
        'push',
        'owner/repo',
        { actor: person, triggering_actor: person },
        'release'
      )
      expect(core.setFailed).not.toHaveBeenCalled()

      // A bot that merges into the default branch, and a run with no accounts named.
      for (const accounts of [{ actor: bot, triggering_actor: bot }, {}]) {
        await after('push', 'owner/repo', accounts)
        expect(core.setFailed).not.toHaveBeenCalled()
      }

      await after('push', 'Owner/Repo')
      expect(core.setFailed).not.toHaveBeenCalled()
      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining('Direct analysis on workflow_run')
      )
    } finally {
      request.mockReset()
    }
  })

  it('fails a forced direct analysis without a token before building', async () => {
    inputs.mode = 'direct'
    inputs['sonar-token'] = ''

    await run()

    expect(core.setFailed).toHaveBeenCalledWith(
      expect.stringContaining('No Sonar token available')
    )
    expect(exec).not.toHaveBeenCalled()
    expect(core.setSecret).not.toHaveBeenCalled()
  })
})
