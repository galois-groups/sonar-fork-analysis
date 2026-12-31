import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { exec } from '../__fixtures__/exec.js'
import type { ScannerServer } from '../src/languages.js'
import type * as proxy from '../src/proxy.js'

vi.doMock('../src/program.js', () => ({ runProgram: exec }))
const created = vi.fn<(...args: unknown[]) => void>()
const listen = vi.fn<(socket: string) => Promise<void>>()
const close = vi.fn<() => Promise<void>>()
vi.doMock('../src/proxy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof proxy>()),
  Proxy: class {
    listen = listen
    close = close
    constructor(...args: unknown[]) {
      created(...args)
    }
  }
}))
const {
  analysisTarget,
  isolatedScan,
  sandboxArguments,
  sandboxEnvironment,
  sandboxProperties
} = await import('../src/isolated-scan.js')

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
  'sonar.scanner.httpExtraHeaders',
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

  it('keeps names that only look like them', () => {
    const args = [
      '-Dxsonar.host.url=x',
      '-Dsonar.host.urls=x',
      '--sonar.host.url=x'
    ]
    expect(sandboxArguments(args, SERVER, 'token').slice(0, -1)).toEqual(args)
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
      GITHUB_API_URL: 'b',
      GITHUB_EVENT_NAME: 'c',
      GITHUB_EVENT_PATH: 'd',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_REPOSITORY: 'e',
      GITHUB_SHA: 'f',
      LC_ALL: 'C.UTF-8',
      SONAR_FORK_ANALYSIS_TRAP: '/trap',
      SONAR_SCANNER_ARCH: 'x64',
      SONAR_SCANNER_CONNECT_TIMEOUT: '1',
      SONAR_SCANNER_DEBUG_OPTS: '-Xdebug',
      SONAR_SCANNER_ENGINE_JAR_PATH: '/usr/engine.jar',
      SONAR_SCANNER_JAVA_EXE_PATH: '/usr/bin/java',
      SONAR_SCANNER_JAVA_OPTS: '-Xmx1g',
      SONAR_SCANNER_OS: 'linux',
      SONAR_SCANNER_RESPONSE_TIMEOUT: '1',
      SONAR_SCANNER_SCM_NB_THREADS: '1',
      SONAR_SCANNER_SKIP_JRE_PROVISIONING: 'true',
      SONAR_SCANNER_SOCKET_TIMEOUT: '1'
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
        SONAR_SCANNER_API_BASE_URL: 'x',
        SONAR_SCANNER_PROXY_HOST: 'x',
        SONAR_SCANNER_TRUSTSTORE_PASSWORD: 'x',
        SONAR_TOKEN: 'secret',
        SONAR_TOKEN_OTHER: 'x',
        SONAR_USER_HOME: '/x'
      })
    ).toEqual({ ...kept, ...own })
  })

  it('cleans the settings the scanner reads from its variables', () => {
    expect(
      clean({
        SONAR_SCANNER_OPTS: '-Xmx2g  -Dsonar.host.url=x -Dsonar.a=secret',
        SONAR_SCANNER_JSON_PARAMS:
          '{"sonar.region":"us","sonar.a":"1","sonar.token":"x"}',
        SONARQUBE_SCANNER_PARAMS: '{"sonar.host.url":"x","sonar.b":"1"}'
      })
    ).toEqual({
      ...own,
      SONAR_SCANNER_OPTS: '-Xmx2g -Dsonar.a=sonar-fork-analysis-sandbox',
      SONAR_SCANNER_JSON_PARAMS: '{"sonar.a":"1"}',
      SONARQUBE_SCANNER_PARAMS: '{"sonar.b":"1"}'
    })
    expect(clean({ SONAR_SCANNER_JSON_PARAMS: '{' })).toMatchObject({
      SONAR_SCANNER_JSON_PARAMS: '{'
    })
  })
})

describe('analysisTarget', () => {
  const saved = { ...process.env }
  afterEach(() => {
    process.env = { ...saved }
  })

  it("reads the scanner's settings and GitHub's variables", () => {
    process.env.GITHUB_REF = 'refs/heads/main'
    process.env.GITHUB_API_URL = 'https://api.github.com'
    process.env.GITHUB_REPOSITORY = 'owner/repo'
    const settings = new Map([
      ['sonar.projectKey', 'key'],
      ['sonar.organization', 'org'],
      ['sonar.scm.revision', 'head'],
      ['sonar.pullrequest.key', '7']
    ])
    expect(analysisTarget(settings, CLOUD)).toEqual({
      cloud: true,
      projectKey: 'key',
      organization: 'org',
      revision: 'head',
      pullRequest: '7',
      branch: undefined,
      defaultBranch: 'main',
      platformUrl: 'https://api.github.com',
      repository: 'owner/repo'
    })
    // SonarQube Server knows no organizations.
    expect(analysisTarget(settings, SERVER)).toMatchObject({
      cloud: false,
      organization: ''
    })
  })

  it('knows a branch by its name', () => {
    process.env.GITHUB_REF = 'refs/pull/7/merge'
    expect(
      analysisTarget(new Map([['sonar.branch.name', 'release']]), CLOUD)
    ).toMatchObject({
      branch: 'release',
      pullRequest: undefined,
      defaultBranch: undefined
    })
  })
})

describe.runIf(process.platform === 'linux')('isolatedScan', () => {
  afterEach(() => {
    vi.resetAllMocks()
  })

  const scan = (server: ScannerServer): Parameters<typeof isolatedScan>[2] => ({
    server,
    target: {
      cloud: true,
      projectKey: 'key',
      organization: 'org',
      revision: 'head'
    },
    token: 'secret',
    temp: '/tmp',
    cwd: '/tmp',
    readOnly: { '/inside': '/outside' },
    environment: { NAME: 'value' }
  })

  it.each([
    [CLOUD, 'https://scanner.sonarcloud.io'],
    [SERVER, undefined]
  ])('runs the scanner next to a proxy for %o', async (server, cdn) => {
    const listeners = {}
    let directory = ''
    exec.mockImplementation(async (_, args) => {
      expect(listen).toHaveBeenCalledTimes(1)
      expect(close).not.toHaveBeenCalled()
      directory = args![args!.indexOf('/proxy') - 1]!
      expect(existsSync(directory)).toBe(true)
      expect(listen).toHaveBeenCalledWith(`${directory}/socket`)
      return 5
    })

    expect(
      await isolatedScan('/scanner', ['-Da=b'], scan(server), listeners)
    ).toBe(5)

    expect(created).toHaveBeenCalledWith(
      { ...server, cdn },
      scan(server).target,
      'secret'
    )
    const [tool, args, options] = exec.mock.calls[0]
    expect(tool).toBe('/usr/bin/bwrap')
    expect(args!.join(' ')).toContain('--ro-bind /outside /inside')
    expect(args!.join(' ')).toContain('--setenv NAME value')
    expect(args!.join(' ')).toContain('/proxy/socket /scanner -Da=b -Dsonar.')
    expect(args!.join(' ')).not.toContain('secret')
    expect(options).toEqual({ env: {}, ignoreReturnCode: true, listeners })
    expect(options!.listeners).toBe(listeners)
    expect(close).toHaveBeenCalledTimes(1)
    expect(existsSync(directory)).toBe(false)
  })

  it('leaves nothing behind when the scanner cannot start', async () => {
    exec.mockRejectedValue(new Error('EACCES'))
    await expect(isolatedScan('/scanner', [], scan(CLOUD), {})).rejects.toThrow(
      'EACCES'
    )
    expect(close).toHaveBeenCalledTimes(1)
  })
})
