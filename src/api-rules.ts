// Which of the scanner's requests the proxy passes on with the Sonar token. Code from a pull request
// could run in the sandbox and send any request, and the token may reach much more than this project.

export type Target = {
  // SonarQube Cloud, not SonarQube Server.
  cloud: boolean
  projectKey: string
  // Empty on SonarQube Server.
  organization: string
  revision: string
  pullRequest?: string | undefined
  // Empty for the default branch, which Sonar analyses without a name.
  branch?: string | undefined
  // The scanner can find this name on its own and send it all the same.
  defaultBranch?: string | undefined
  // The address of GitHub's API and the repository, which SonarQube Server's engine sends along.
  platformUrl?: string | undefined
  repository?: string | undefined
}

export function isBranch(value: string | undefined, target: Target): boolean {
  if (value === target.branch) return true
  return target.branch === undefined && value === target.defaultBranch
}

// What Sonar answered in this run. Later requests may name these ids, and no others.
export type Known = {
  analysisId?: string
  organizationId?: string
  projectId?: string
  taskId?: string
  // The analysis the submitted report became, which has an id of another kind.
  taskAnalysisId?: string | undefined
}

// web is the server itself, api the address of its newer API, cdn SonarQube Cloud's plugin downloads.
export type Area = 'web' | 'api' | 'cdn'

export type Asked = {
  method: string
  area: Area
  path: string
  query: URLSearchParams
}

export type Verdict =
  | { pass: 'known' | 'unknown' }
  | { pass: 'write'; kind: Write }
  // What the proxy answers itself.
  | { answer: object }
  | { refuse: 403 | 404; why: string }

// upload asks for an address to send a file to.
export type Write = 'create' | 'update' | 'json' | 'upload' | 'report'

const QUALITY_GATE = 'api/qualitygates/project_status'

// Every read the engines of SonarQube Cloud and SonarQube make, older servers' included.
const READS: Record<Area, (string | RegExp)[]> = {
  web: [
    'api/alm_integration/is_project_bound',
    'api/alm_integration/show_pullrequest',
    'api/analysis_cache/get',
    'api/ce/task',
    'api/features/list',
    'api/languages/list',
    'api/metrics/search',
    'api/new_code_periods/show.protobuf',
    'api/plugins/download',
    'api/plugins/installed',
    'api/project_branches/list',
    'api/project_pull_requests/list',
    QUALITY_GATE,
    'api/qualityprofiles/search.protobuf',
    'api/rules/list.protobuf',
    'api/rules/search.protobuf',
    'api/server/version',
    'api/settings/values.protobuf',
    'batch/file',
    'batch/index',
    'batch/project.protobuf'
  ],
  api: [
    'analysis/active-rules',
    'analysis/active_rules',
    'analysis/engine',
    'analysis/jres',
    /^analysis\/jres\/[\w-]+$/,
    'analysis/ncloc-by-language',
    'analysis/sensor-cache/prepare-read',
    'analysis/version',
    'architecture/project-configurations',
    'billing/entitlements',
    'feature-flags-provisioning/feature-flags'
  ],
  // Anyone can read these. The JavaScript analyzer gets its Node.js there.
  cdn: [/^plugins\//]
}

// Only the scanner uses these, so a new read there is most likely one that a new engine needs.
const SCANNER_ONLY: Partial<Record<Area, RegExp>> = {
  web: /^batch\//,
  api: /^analysis\//
}

const WRITES: Record<string, Write> = {
  'POST api analysis/analyses': 'create',
  'POST api analysis/scanner-status': 'json',
  'POST api architecture/analysis': 'json',
  'POST api architecture/scanner-data': 'upload',
  'POST api decisions/v1/requests': 'json',
  'POST web api/ce/submit': 'report'
}

// Whether Sonar wants more data about the project for tools of its own. A pull request from a fork has
// nothing to add there.
const NOT_COLLECTED = { enabled: false }
const ANSWERS: Record<string, object> = {
  'GET api a3s-frontend-context/collection-config': NOT_COLLECTED,
  // SonarQube Server's name for it.
  'GET api a3s/collection-config': NOT_COLLECTED
}

const PROJECT = new Set(['projectKey', 'project', 'component'])
const ORGANIZATION = new Set([
  'organization',
  'organizationKey',
  'enabledForOrganization'
])
const PULL_REQUEST = new Set([
  'pullRequest',
  'pullRequestKey',
  'pullrequestKey'
])

const IDS = new Set([
  'analysisId',
  'organizationUuid',
  'projectId',
  'projectUuid',
  'resourceId'
])
const namesTheAnalysis = (name: string): boolean =>
  [PROJECT, ORGANIZATION, PULL_REQUEST, IDS].some((names) => names.has(name))

// Any other name that could stand for something of someone else's. A new one is refused until this
// file knows what it names.
const NAMES_SOMETHING =
  /project(?!Name$|Version$)|component|organi[sz]ation|pull_?request/i
const NAMES_AN_ID = /(?:id|key)s?$/i
const isIdentity = (name: string): boolean =>
  NAMES_SOMETHING.test(name) || NAMES_AN_ID.test(name)

function accepted(
  name: string,
  value: string,
  asked: Pick<Asked, 'path'>,
  target: Target,
  known: Known
): boolean {
  if (
    PROJECT.has(name) ||
    (name === 'key' && asked.path === 'batch/project.protobuf')
  )
    // A module's or a file's key starts with its project's.
    return (
      value === target.projectKey || value.startsWith(`${target.projectKey}:`)
    )
  if (ORGANIZATION.has(name)) return value === target.organization
  if (PULL_REQUEST.has(name)) return value === target.pullRequest
  switch (name) {
    case 'projectId':
    case 'projectUuid':
      return value === known.projectId
    case 'resourceId':
    case 'organizationUuid':
      return value === known.organizationId
    case 'analysisId':
      return (
        value === known.analysisId ||
        (asked.path === QUALITY_GATE && value === known.taskAnalysisId)
      )
    case 'id':
      return asked.path === 'api/ce/task' && value === known.taskId
    default:
      return !isIdentity(name)
  }
}

const refuse = (status: 403 | 404, why: string): Verdict => ({
  refuse: status,
  why
})

function matches(path: string, reads: (string | RegExp)[]): boolean {
  return reads.some((read) =>
    typeof read === 'string' ? read === path : read.test(path)
  )
}

function namesTarget(query: URLSearchParams, target: Target): boolean {
  const names = [...query.keys()]
  return (
    names.some((name) => PROJECT.has(name)) &&
    (!target.cloud || names.some((name) => ORGANIZATION.has(name)))
  )
}

function write(asked: Asked, known: Known): Write | undefined {
  if (
    asked.method === 'PATCH' &&
    asked.area === 'api' &&
    known.analysisId !== undefined &&
    asked.path === `analysis/analyses/${known.analysisId}`
  )
    return 'update'
  return WRITES[`${asked.method} ${asked.area} ${asked.path}`]
}

// Why the query may not be sent, if so.
function queryProblem(
  asked: Asked,
  kind: Write | undefined,
  target: Target,
  known: Known
): string | undefined {
  const seen = new Set<string>()
  for (const [name, value] of asked.query) {
    // Checked with the report, which is the only request to repeat a name.
    if (kind === 'report' && name === 'characteristic') continue
    if (seen.has(name)) return `it names ${name} twice`
    seen.add(name)
    if (!accepted(name, value, asked, target, known))
      return `its ${name} is not this analysis's`
  }
  return undefined
}

export function judge(asked: Asked, target: Target, known: Known): Verdict {
  // Neither Sonar's own scanner nor its engine writes a path in another way than it is.
  if (!/^[\w.-]+(?:\/[\w.-]+)*$/.test(asked.path) || asked.path.includes('..'))
    return refuse(403, 'its path is not a plain one')
  const answer = ANSWERS[`${asked.method} ${asked.area} ${asked.path}`]
  if (answer) return { answer }
  const kind = write(asked, known)
  const read = asked.method === 'GET' || asked.method === 'HEAD'
  if (!kind && !read)
    return refuse(404, 'it is a write this action does not know')

  const why = queryProblem(asked, kind, target, known)
  if (why !== undefined) return refuse(403, why)

  if (kind) return { pass: 'write', kind }
  if (matches(asked.path, READS[asked.area])) return { pass: 'known' }
  if (
    SCANNER_ONLY[asked.area]?.test(asked.path) &&
    // Some reads give an address to write to, such as the one of the project's shared cache.
    !/write|upload/i.test(asked.path) &&
    namesTarget(asked.query, target)
  )
    return { pass: 'unknown' }
  return refuse(404, 'it is a read this action does not know')
}

const isObject = (value: unknown): value is Body =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

type Body = Record<string, unknown>

// Why a field may not be sent, if so.
function fieldProblem(
  [name, value]: [string, unknown],
  path: string,
  target: Target,
  known: Known
): string | undefined {
  if (typeof value !== 'string')
    return isIdentity(name)
      ? `its ${name} is not a text`
      : nestedProblem(value, path, target, known)
  return accepted(name, value, { path }, target, known)
    ? undefined
    : `its ${name} is not this analysis's`
}

// Deeper in a body, a name such as id also stands for other things, so only the known ones count.
function nestedProblem(
  value: unknown,
  path: string,
  target: Target,
  known: Known
): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  for (const field of Object.entries(value)) {
    const why = namesTheAnalysis(field[0])
      ? fieldProblem(field, path, target, known)
      : nestedProblem(field[1], path, target, known)
    if (why !== undefined) return why
  }
  return undefined
}

// Why Sonar may not create an analysis from this body, if so.
function createProblem(body: Body, target: Target): string | undefined {
  // An analysis gets its id from Sonar: an earlier one's would change that analysis.
  if ((body.analysisId ?? undefined) !== undefined)
    return 'it chooses the id of the analysis'
  const wanted = {
    organizationKey: target.organization,
    projectKey: target.projectKey,
    pullRequestKey: target.pullRequest
  }
  for (const [name, value] of Object.entries(wanted))
    if ((body[name] ?? undefined) !== value)
      return `its ${name} is not this analysis's`
  // The scanner names a type only for a branch.
  if (target.pullRequest !== undefined && (body.branchType ?? null) !== null)
    return 'it names a branchType'
  // Where a pull request's analysis goes depends on its key alone. Sonar gives the scanner its branch.
  const branch = (body.branchName ?? undefined) as string | undefined
  return target.pullRequest !== undefined || isBranch(branch, target)
    ? undefined
    : "its branchName is not this analysis's"
}

// Only the request that creates an analysis says which branch it is of.
function branchProblem(body: Body): string | undefined {
  const name = Object.keys(body).find((key) => /^branch/i.test(key))
  return name === undefined ? undefined : `it names a ${name}`
}

// The body to send in place of the scanner's, or a reason to refuse it. Writing it again from what was
// checked leaves no second reading of it, such as a name given twice.
export function checkedJson(
  kind: Write,
  text: string,
  path: string,
  target: Target,
  known: Known
): { body: string } | { why: string } {
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return { why: 'its body is not JSON' }
  }
  if (!isObject(body)) return { why: 'its body is not an object' }
  let why =
    kind === 'create' ? createProblem(body, target) : branchProblem(body)
  for (const field of Object.entries(body)) {
    // An analysis may leave a name empty. In an update, that could remove it.
    if (kind === 'create' && field[1] === null) continue
    why ??= fieldProblem(field, path, target, known)
  }
  return why === undefined ? { body: JSON.stringify(body) } : { why }
}
