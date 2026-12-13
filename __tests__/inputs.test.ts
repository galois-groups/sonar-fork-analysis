import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { DEFAULTS, readInputs } from '../src/inputs.js'

function actionYmlDefaults(): Record<string, string> {
  const { inputs } = parse(readFileSync('action.yml', 'utf8')) as {
    inputs: Record<string, { default?: string }>
  }
  return Object.fromEntries(
    Object.entries(inputs).flatMap(([name, { default: value }]) =>
      value === undefined ? [] : [[name, value]]
    )
  )
}

describe('readInputs', () => {
  const saved = { ...process.env }

  afterEach(() => {
    process.env = { ...saved }
  })

  it('falls back to the defaults for inputs passed as empty strings', () => {
    for (const name of Object.keys(DEFAULTS))
      process.env[`INPUT_${name.toUpperCase()}`] = ''
    const inputs = readInputs()
    expect(inputs.mode).toBe('auto')
    expect(inputs.workingDirectory).toBe('.')
    expect(inputs.buildTool).toBe('auto')
  })

  it('reads each input under its name', () => {
    Object.assign(process.env, {
      'INPUT_PROJECT-KEY': 'key',
      'INPUT_SONAR-ORGANIZATION': 'org',
      'INPUT_SONAR-HOST-URL': 'https://sonar.example',
      'INPUT_SONAR-TOKEN': 'sonar-token',
      'INPUT_GITHUB-TOKEN': 'github-token'
    })
    expect(readInputs()).toMatchObject({
      projectKey: 'key',
      organization: 'org',
      hostUrl: 'https://sonar.example',
      token: 'sonar-token',
      githubToken: 'github-token'
    })
  })

  it('reads goals and arguments one per line', () => {
    process.env['INPUT_BUILD-GOALS'] = 'clean\n\n    \n verify \n'
    process.env['INPUT_BUILD-ARGUMENTS'] = '-Pci\n-Dfoo=bar baz'
    const inputs = readInputs()
    expect(inputs.buildGoals).toEqual(['clean', 'verify'])
    expect(inputs.buildArguments).toEqual(['-Pci', '-Dfoo=bar baz'])
  })
})

describe('DEFAULTS', () => {
  it('matches the defaults declared in action.yml, both ways', () => {
    const declared = Object.fromEntries(
      Object.entries(actionYmlDefaults()).filter(
        ([, value]) => value !== '' && !value.startsWith('${{')
      )
    )
    expect(DEFAULTS).toEqual(declared)
  })
})
