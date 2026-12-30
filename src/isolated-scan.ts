import { rmSync } from 'node:fs'
import type { ExecOptions } from '@actions/exec'
import type { Target } from './api-rules.js'
import { definitions, type ScannerServer } from './languages.js'
import { runProgram } from './program.js'
import { PROXY, Proxy } from './proxy.js'
import { SANDBOX, scannerCommand } from './sandbox.js'
import { socketDirectory } from './socket-directory.js'

// The scanner's settings that lead it to a server, and the credentials for one. In the sandbox it gets
// the proxy's address and no credentials, so none of these may reach it from anywhere: sonar.host.url
// alone makes it take SonarQube Cloud for a SonarQube Server.
const CONNECTION =
  /^sonar\.(?:host\.url|region|token|login|password|scanner\.(?:sonarcloudUrl|apiBaseUrl|cdn\.host|httpExtraHeaders|(?:proxy|truststore|keystore)\w*))$/

const PLACEHOLDER_TOKEN = 'sonar-fork-analysis-sandbox'

// The settings file for a sandboxed scan.
export function sandboxProperties(
  properties: Map<string, string>
): Map<string, string> {
  return new Map([...properties].filter(([name]) => !CONNECTION.test(name)))
}

const connects = (definition: string): boolean =>
  CONNECTION.test(definition.split('=')[0] as string)

function withoutConnection(args: string[]): string[] {
  const kept: string[] = []
  for (let at = 0; at < args.length; at++) {
    const arg = args[at] as string
    if (arg === '-D' || arg === '--define') {
      const definition = args[++at]
      // Left alone at the end, it would take the action's own first setting for its value.
      if (definition !== undefined && !connects(definition))
        kept.push(arg, definition)
    } else if (!arg.startsWith('-D') || !connects(arg.slice(2))) kept.push(arg)
  }
  return kept
}

function jsonWithoutConnection(text: string): string {
  try {
    const parameters = JSON.parse(text) as Record<string, unknown>
    return JSON.stringify(
      Object.fromEntries(
        Object.entries(parameters).filter(([name]) => !CONNECTION.test(name))
      )
    )
  } catch {
    // The scanner says what is wrong with it.
    return text
  }
}

// What the engine reads to find out that it runs in GitHub Actions, and for which commit.
const RUN = new Set([
  'GITHUB_ACTION',
  'GITHUB_API_URL',
  'GITHUB_EVENT_NAME',
  'GITHUB_EVENT_PATH',
  'GITHUB_REF',
  'GITHUB_REPOSITORY',
  'GITHUB_SHA'
])
// The scanner's own variables that don't lead it to a server. A workflow can hold others, such as a
// token for another project.
const SCANNER = new Set([
  'SONARQUBE_SCANNER_PARAMS',
  'SONAR_SCANNER_ARCH',
  'SONAR_SCANNER_CONNECT_TIMEOUT',
  'SONAR_SCANNER_DEBUG_OPTS',
  'SONAR_SCANNER_ENGINE_JAR_PATH',
  'SONAR_SCANNER_JAVA_EXE_PATH',
  'SONAR_SCANNER_JAVA_OPTS',
  'SONAR_SCANNER_JSON_PARAMS',
  'SONAR_SCANNER_OPTS',
  'SONAR_SCANNER_OS',
  'SONAR_SCANNER_RESPONSE_TIMEOUT',
  'SONAR_SCANNER_SCM_NB_THREADS',
  'SONAR_SCANNER_SKIP_JRE_PROVISIONING',
  'SONAR_SCANNER_SOCKET_TIMEOUT',
  // Where the traps in this project's fixtures report that they ran.
  'SONAR_FORK_ANALYSIS_TRAP'
])
const JSON_SETTINGS = new Set([
  'SONARQUBE_SCANNER_PARAMS',
  'SONAR_SCANNER_JSON_PARAMS'
])

// Only what the scanner may need, not whatever else the job's environment holds.
export function sandboxEnvironment(
  environment: Record<string, string>,
  home: string,
  token: string
): Record<string, string> {
  const kept: Record<string, string> = {}
  for (const [name, value] of Object.entries(environment)) {
    if (!SCANNER.has(name) && !RUN.has(name) && name !== 'LC_ALL') continue
    let clean = value
    if (JSON_SETTINGS.has(name)) clean = jsonWithoutConnection(value)
    if (name === 'SONAR_SCANNER_OPTS')
      clean = withoutConnection(value.split(/\s+/)).join(' ')
    kept[name] = clean.replaceAll(token, PLACEHOLDER_TOKEN)
  }
  return {
    ...kept,
    HOME: home,
    SONAR_USER_HOME: `${home}/.sonar`,
    SONAR_TOKEN: PLACEHOLDER_TOKEN
  }
}

const isCloud = ({ host, api }: ScannerServer): boolean =>
  api !== `${host}/api/v2`

// The proxy's address comes last, so nothing before it wins.
export function sandboxArguments(
  args: string[],
  server: ScannerServer,
  token: string
): string[] {
  const addresses = isCloud(server)
    ? {
        'sonar.scanner.sonarcloudUrl': PROXY.web,
        'sonar.scanner.apiBaseUrl': PROXY.api,
        'sonar.scanner.cdn.host': PROXY.cdn
      }
    : { 'sonar.host.url': PROXY.web }
  return [
    ...withoutConnection(args).map((arg) =>
      arg.replaceAll(token, PLACEHOLDER_TOKEN)
    ),
    ...Object.entries(addresses).map(([key, value]) => `-D${key}=${value}`)
  ]
}

const HEADS = 'refs/heads/'

// What the scanner will analyse. build-arguments win over the settings file.
export function analysisTarget(
  properties: Map<string, string>,
  buildArguments: string[],
  server: ScannerServer
): Target {
  const settings = new Map([...properties, ...definitions(buildArguments)])
  const setting = (name: string): string => settings.get(name) ?? ''
  const ref = process.env.GITHUB_REF
  return {
    projectKey: setting('sonar.projectKey'),
    organization: isCloud(server) ? setting('sonar.organization') : '',
    revision: setting('sonar.scm.revision'),
    pullRequest: setting('sonar.pullrequest.key') || undefined,
    branch: setting('sonar.branch.name') || undefined,
    defaultBranch: ref?.startsWith(HEADS) ? ref.slice(HEADS.length) : undefined
  }
}

export async function isolatedScan(
  scanner: string,
  args: string[],
  scan: {
    server: ScannerServer
    target: Target
    token: string
    temp: string
    cwd: string
    // Where the scanner is unpacked and the checkout, by their path in the sandbox.
    readOnly: Record<string, string>
    environment: Record<string, string>
  },
  listeners: NonNullable<ExecOptions['listeners']>
): Promise<number> {
  const { host, api } = scan.server
  const proxy = new Proxy(
    {
      host,
      api,
      cdn: isCloud(scan.server)
        ? host.replace('https://', 'https://scanner.')
        : undefined
    },
    scan.target,
    scan.token
  )
  const { directory, socket } = socketDirectory()
  try {
    await proxy.listen(socket)
    return await runProgram(
      SANDBOX.program,
      scannerCommand({
        temp: scan.temp,
        cwd: scan.cwd,
        readOnly: scan.readOnly,
        socketDirectory: directory,
        environment: scan.environment,
        command: [scanner, ...sandboxArguments(args, scan.server, scan.token)]
      }),
      { env: SANDBOX.env, ignoreReturnCode: true, listeners }
    )
  } finally {
    await proxy.close()
    rmSync(directory, { recursive: true })
  }
}
