import { isBranch, type Target } from './api-rules.js'
import { integer, readFields, text, type Field } from './protobuf.js'
import { plainSegments } from './unpack.js'
import { readZip, writeZip, type ZipEntry } from './zip.js'

// Sonar's server decides from the report's metadata.pb which project and branch it changes. The scanner
// writes the report where code from a pull request may run, so the proxy checks it before it sends it.

const METADATA = 'metadata.pb'
const ORGANIZATION = 2
const PROJECT = 3
const ROOT_COMPONENT = 5
const BRANCH_NAME = 9
const BRANCH_TYPE = 10
const REVISION = 13
const PULL_REQUEST = 14
const ANALYSIS = 19
// Of a component.
const KEY = 10

// The number of BranchType.PULL_REQUEST in each protocol.
const PULL_REQUEST_TYPE = { cloud: 3, server: 2 }

// Far above any real report, but it stops a file made to unpack to an endless one.
const MAX_UNPACKED = 2 ** 31

function requireEqual(what: string, value: string, wanted: string): void {
  if (value !== wanted)
    throw new Error(`The report's ${what} is ${JSON.stringify(value)}`)
}

function checkMetadata(
  fields: Field[],
  target: Target,
  analysisId: string | undefined
): void {
  requireEqual('project', text(fields, PROJECT), target.projectKey)
  if (target.cloud) {
    requireEqual(
      'organization',
      text(fields, ORGANIZATION),
      target.organization
    )
    if (analysisId === undefined)
      throw new Error('The report comes before its analysis')
    requireEqual('analysis', text(fields, ANALYSIS), analysisId)
  }
  // Sonar reports the result on this commit.
  const revision = text(fields, REVISION)
  if (revision !== '') requireEqual('commit', revision, target.revision)

  requireEqual(
    'pull request',
    text(fields, PULL_REQUEST),
    target.pullRequest ?? ''
  )
  const type = integer(fields, BRANCH_TYPE)
  const ofPullRequest =
    type === PULL_REQUEST_TYPE[target.cloud ? 'cloud' : 'server']
  if (ofPullRequest !== (target.pullRequest !== undefined))
    throw new Error(`The report's branch type is ${String(type)}`)
  const branch = text(fields, BRANCH_NAME)
  if (!target.pullRequest && !isBranch(branch || undefined, target))
    throw new Error(`The report's branch is ${JSON.stringify(branch)}`)
}

// The report names its project a second time, in the component at the top. Not every server compares them.
function checkRoot(fields: Field[], entries: ZipEntry[], target: Target): void {
  const name = `component-${String(integer(fields, ROOT_COMPONENT))}.pb`
  const root = entries.find((entry) => entry.name === name)
  if (!root) throw new Error(`The report holds no ${name}`)
  requireEqual(
    'root component',
    text(readFields(root.content), KEY),
    target.projectKey
  )
}

// The names of a report's files, as they unpack on the server's file system.
function checkNames(entries: ZipEntry[]): void {
  const names = new Set<string>()
  for (const { name } of entries) {
    const path = name.endsWith('/') ? name.slice(0, -1) : name
    if (!plainSegments(path) || /\p{Cc}/u.test(path))
      throw new Error(`The report holds a file named ${JSON.stringify(name)}`)
    const key = path.toLowerCase()
    if (names.has(key))
      throw new Error(`The report holds ${JSON.stringify(name)} twice`)
    names.add(key)
  }
}

// A new file holding only what was checked: the original could hide more from this reading of it.
export function checkedReport(
  zip: Buffer,
  target: Target,
  analysisId: string | undefined
): Buffer {
  const entries = readZip(zip, MAX_UNPACKED)
  checkNames(entries)
  const metadata = entries.find((entry) => entry.name === METADATA)
  if (!metadata) throw new Error(`The report holds no ${METADATA}`)
  const fields = readFields(metadata.content)
  checkMetadata(fields, target, analysisId)
  checkRoot(fields, entries, target)
  return writeZip(entries)
}

// What the upload names next to the report: the parts of a branch and, on SonarQube Server, where the
// project is on GitHub. The server can connect a new project to that repository.
export function checkCharacteristics(values: string[], target: Target): void {
  const given = new Map<string, string>()
  for (const value of values) {
    const at = value.indexOf('=')
    const name = value.slice(0, Math.max(at, 0))
    if (given.has(name)) throw new Error(`The upload names its ${name} twice`)
    given.set(name, value.slice(at + 1))
  }
  const pullRequest = given.get('pullRequest')
  const branch = given.get('branch')
  if (pullRequest !== target.pullRequest)
    throw new Error(
      `The upload's pull request is ${JSON.stringify(pullRequest)}`
    )
  if (target.pullRequest ? branch !== undefined : !isBranch(branch, target))
    throw new Error(`The upload's branch is ${JSON.stringify(branch)}`)
  for (const [name, wanted] of [
    ['devOpsPlatformUrl', target.platformUrl],
    ['devOpsPlatformProjectIdentifier', target.repository]
  ] as const) {
    const value = given.get(name)
    if (value !== undefined && value !== wanted)
      throw new Error(`The upload's ${name} is ${JSON.stringify(value)}`)
    given.delete(name)
  }
  // The type only says how long Sonar keeps a branch.
  for (const name of ['pullRequest', 'branch', 'branchType']) given.delete(name)
  const [other] = given.keys()
  if (other !== undefined)
    throw new Error(`The upload names a ${JSON.stringify(other)}`)
}
