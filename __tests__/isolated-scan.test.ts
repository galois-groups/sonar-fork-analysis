import { afterEach, describe, expect, it } from 'vitest'
import type { ScannerServer } from '../src/languages.js'
import {
  analysisTarget,
  sandboxArguments,
  sandboxEnvironment,
  sandboxProperties
} from '../src/isolated-scan.js'

const CLOUD: ScannerServer = {
  host: 'https://sonarcloud.io',
  api: 'https://api.sonarcloud.io'
}
const SERVER: ScannerServer = {
  host: 'https://sonar.example.com',
  api: 'https://sonar.example.com/api/v2'
}
const CLOUD_ADDRESSES = [
  '-Dsonar.scanner.sonarcloudUrl=http://127.0.0.1:9000/web',
  '-Dsonar.scanner.apiBaseUrl=http://127.0.0.1:9000/api',
  '-Dsonar.scanner.cdn.host=http://127.0.0.1:9000/cdn'
]

// Each of them would lead the scanner past the proxy, or stop it.
const CONNECTION = [
  'sonar.host.url',
  'sonar.region',
  'sonar.token',
  'sonar.login',
  'sonar.password',
  'sonar.scanner.sonarcloudUrl',
  'sonar.scanner.apiBaseUrl',
  'sonar.scanner.cdn.host',
  'sonar.scanner.proxyHost',
  'sonar.scanner.proxyPort',
  'sonar.scanner.truststorePath',
  'sonar.scanner.keystorePassword'
]

describe('sandboxArguments', () => {
  it('leads the scanner to the proxy, for each kind of server', () => {
    expect(sandboxArguments(['-Da=b'], CLOUD, 'token')).toEqual([
      '-Da=b',
      ...CLOUD_ADDRESSES
    ])
    expect(sandboxArguments(['-Da=b'], SERVER, 'token')).toEqual([
      '-Da=b',
      '-Dsonar.host.url=http://127.0.0.1:9000/web'
    ])
  })

  it.each(CONNECTION)('drops %s in every way to write it', (name) => {
    const args = [
      `-D${name}=x`,
      '-X',
      '-D',
      `${name}=x`,
      '--define',
      `${name}=x`,
      `-D${name}`,
      '-D',
      'a=b',
      '-Dsonar.projectName=x'
    ]
    expect(sandboxArguments(args, CLOUD, 'token')).toEqual([
      '-X',
      '-D',
      'a=b',
      '-Dsonar.projectName=x',
      ...CLOUD_ADDRESSES
    ])
  })

  it('drops an option without its value, which would take the next one', () => {
    expect(sandboxArguments(['-D'], CLOUD, 'token')).toEqual(CLOUD_ADDRESSES)
  })

  it('hides the token anywhere else', () => {
    expect(sandboxArguments(['-Dsonar.x=a-secret-b'], CLOUD, 'secret')[0]).toBe(
      '-Dsonar.x=a-sonar-fork-analysis-sandbox-b'
    )
  })
})

describe('sandboxProperties', () => {
  it('drops only what leads to a server', () => {
    const kept: [string, string] = ['sonar.sources', 'src']
    expect(
      sandboxProperties(
        new Map([
          ...CONNECTION.map((name): [string, string] => [name, 'x']),
          kept
        ])
      )
    ).toEqual(new Map([kept]))
  })
})

describe('sandboxEnvironment', () => {
  const clean = (environment: Record<string, string>): Record<string, string> =>
    sandboxEnvironment(environment, '/home', 'secret')
  const own = {
    HOME: '/home',
    SONAR_USER_HOME: '/home/.sonar',
    SONAR_TOKEN: 'sonar-fork-analysis-sandbox'
  }

  it('keeps what the scanner reads and nothing else', () => {
    const kept = {
      GITHUB_ACTION: 'a',
      GITHUB_REF: 'refs/heads/main',
      LC_ALL: 'C.UTF-8',
      SONAR_OTHER: 'x'
    }
    expect(
      clean({
        ...kept,
        AWS_SECRET_ACCESS_KEY: 'x',
        GITHUB_TOKEN: 'x',
        HOME: '/root',
        JAVA_TOOL_OPTIONS: 'x',
        LD_PRELOAD: 'x',
        NODE_OPTIONS: 'x',
        PATH: '/x',
        SONAR_HOST_URL: 'x',
        SONAR_REGION: 'us',
        SONAR_TOKEN: 'secret',
        SONAR_USER_HOME: '/x'
      })
    ).toEqual({ ...kept, ...own })
  })

  it('cleans the settings the scanner reads from its variables', () => {
    expect(
      clean({
        SONAR_SCANNER_OPTS: '-Xmx2g  -Dsonar.host.url=x -Dsonar.a=secret',
        SONAR_SCANNER_JSON_PARAMS:
          '{"sonar.region":"us","sonar.a":"1","sonar.token":"x"}'
      })
    ).toEqual({
      ...own,
      SONAR_SCANNER_OPTS: '-Xmx2g -Dsonar.a=sonar-fork-analysis-sandbox',
      SONAR_SCANNER_JSON_PARAMS: '{"sonar.a":"1"}'
    })
    expect(clean({ SONAR_SCANNER_JSON_PARAMS: '{' })).toMatchObject({
      SONAR_SCANNER_JSON_PARAMS: '{'
    })
  })
})

describe('analysisTarget', () => {
  const saved = process.env.GITHUB_REF
  afterEach(() => {
    if (saved === undefined) delete process.env.GITHUB_REF
    else process.env.GITHUB_REF = saved
  })

  it('reads the settings, over which build-arguments win', () => {
    process.env.GITHUB_REF = 'refs/heads/main'
    const properties = new Map([
      ['sonar.projectKey', 'key'],
      ['sonar.organization', 'org'],
      ['sonar.scm.revision', 'head'],
      ['sonar.pullrequest.key', '7']
    ])
    expect(analysisTarget(properties, [], CLOUD)).toEqual({
      projectKey: 'key',
      organization: 'org',
      revision: 'head',
      pullRequest: '7',
      branch: undefined,
      defaultBranch: 'main'
    })
    expect(
      analysisTarget(properties, ['-Dsonar.projectKey=other'], CLOUD).projectKey
    ).toBe('other')
    // SonarQube Server knows no organizations.
    expect(analysisTarget(properties, [], SERVER).organization).toBe('')
  })

  it('knows a branch by its name', () => {
    process.env.GITHUB_REF = 'refs/pull/7/merge'
    expect(
      analysisTarget(new Map([['sonar.branch.name', 'release']]), [], CLOUD)
    ).toMatchObject({
      branch: 'release',
      pullRequest: undefined,
      defaultBranch: undefined
    })
  })
})
