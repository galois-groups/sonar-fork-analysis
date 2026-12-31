import { describe, expect, it } from 'vitest'
import {
  checkedJson,
  judge,
  type Area,
  type Known,
  type Target,
  type Verdict,
  type Write
} from '../src/api-rules.js'

const TARGET: Target = {
  cloud: true,
  projectKey: 'key',
  organization: 'org',
  revision: 'head',
  pullRequest: '7'
}
const TASK_ANALYSIS = 'AZabcdefghijklmnopqrst'
const KNOWN: Known = {
  analysisId: 'analysis-1',
  organizationId: 'org-id',
  projectId: 'project-id',
  taskId: 'task-1',
  taskAnalysisId: TASK_ANALYSIS
}

function ask(
  line: string,
  target: Target = TARGET,
  known: Known = KNOWN
): Verdict {
  const [method = '', area = '', address = ''] = line.split(' ')
  const [path = '', query] = address.split('?')
  return judge(
    { method, area: area as Area, path, query: new URLSearchParams(query) },
    target,
    known
  )
}

describe('judge', () => {
  // What the engines of SonarQube Cloud and SonarQube ask for.
  it.each([
    'GET web batch/project.protobuf?key=key',
    'GET web batch/project.protobuf?key=key&branch=main',
    'GET web batch/index',
    'GET web batch/file?name=x.jar',
    'GET web api/settings/values.protobuf',
    'GET web api/settings/values.protobuf?component=key',
    'GET web api/settings/values.protobuf?component=key:module',
    'GET web api/languages/list?organization=org',
    'GET web api/metrics/search?ps=500&enabledForOrganization=org',
    'GET web api/qualityprofiles/search.protobuf?projectKey=key&organization=org',
    'GET web api/alm_integration/is_project_bound?project=key',
    'GET web api/alm_integration/show_pullrequest?project=key&pullrequestKey=7',
    'GET web api/new_code_periods/show.protobuf?project=key&branch=main',
    'GET web api/plugins/download?plugin=java',
    'GET web api/plugins/installed',
    'GET web api/analysis_cache/get?project=key&branch=main',
    'GET web api/features/list',
    'GET web api/project_branches/list?project=key',
    'GET web api/project_pull_requests/list?project=key',
    'GET web api/rules/list.protobuf',
    'GET web api/rules/search.protobuf?f=repo&activation=true&qprofile=x',
    'GET api analysis/ncloc-by-language?organization=org&projectKey=key',
    'GET web api/ce/task?id=task-1',
    'GET web api/qualitygates/project_status?analysisId=analysis-1',
    `GET web api/qualitygates/project_status?analysisId=${TASK_ANALYSIS}`,
    'GET api analysis/version',
    'GET api analysis/engine',
    'GET api analysis/jres?os=linux&arch=x86_64',
    'GET api analysis/jres/0f7c1d1e-1111',
    'GET api analysis/active-rules?organization=org&project=key&f=-name',
    'GET api analysis/active_rules?projectKey=key',
    'GET api analysis/sensor-cache/prepare-read?organization=org&project=key&pullRequest=7',
    'GET api billing/entitlements?resourceId=org-id&resourceType=organization',
    'GET api feature-flags-provisioning/feature-flags?organizationKey=org',
    'GET api architecture/project-configurations?projectId=project-id',
    'GET cdn plugins/java/versions/0123abc.jar',
    'GET cdn plugins/javascript/versions/0123abc-resources/linux-x64/version.txt',
    'HEAD web api/server/version',
    // Only the end of a name says that it names an id or a key.
    'GET web api/server/version?width=1&keyword=x'
  ])('passes %s', (line) => {
    expect(ask(line)).toEqual({ pass: 'known' })
  })

  it.each<[string, Write]>([
    ['POST api analysis/analyses', 'create'],
    ['PATCH api analysis/analyses/analysis-1', 'update'],
    ['POST api analysis/scanner-status', 'json'],
    ['POST api decisions/v1/requests', 'json'],
    ['POST api architecture/analysis', 'json'],
    ['POST api architecture/scanner-data', 'upload'],
    [
      'POST web api/ce/submit?organization=org&projectKey=key&projectName=x&characteristic=a&characteristic=b',
      'report'
    ]
  ])('passes %s after a check of its body', (line, kind) => {
    expect(ask(line)).toEqual({ pass: 'write', kind })
  })

  it.each([
    'GET web batch/new?project=key&organization=org',
    'GET api analysis/new?projectKey=key&organizationKey=org'
  ])("passes the scanner's new read %s and says so", (line) => {
    expect(ask(line)).toEqual({ pass: 'unknown' })
  })

  it('needs no organization for a new read on SonarQube Server', () => {
    const target = { ...TARGET, cloud: false, organization: '' }
    expect(ask('GET api analysis/new?projectKey=key', target)).toEqual({
      pass: 'unknown'
    })
  })

  it.each([
    // Not of this project, or not said to be.
    'GET api analysis/new',
    'GET api analysis/new?projectKey=key',
    'GET api analysis/new?organization=org',
    // It would name an address to write to.
    'GET api analysis/sensor-cache/prepare-write?project=key&organization=org',
    'GET api analysis/upload?project=key&organization=org',
    // Not under the scanner's addresses.
    'GET web api/issues/search?project=key&organization=org',
    'GET api other/new?project=key&organization=org',
    'GET cdn other.jar',
    'GET api api/server/version',
    // Only the start or the end of a known address.
    'GET api x/analysis/jres/a',
    'GET api analysis/jres/a/b',
    'GET cdn x/plugins/java.jar',
    'GET web x/batch/new?project=key&organization=org',
    'GET api x/analysis/new?project=key&organization=org',
    'GET api analysis/analyses/analysis-1',
    'PATCH web analysis/analyses/analysis-1',
    // Writes.
    'POST web api/user_tokens/generate',
    'POST web api/settings/set?component=key',
    'POST web batch/index',
    'POST api analysis/other',
    'PATCH api analysis/analyses/analysis-2',
    'PUT api analysis/analyses',
    'DELETE web api/server/version',
    'get web api/server/version'
  ])('does not know %s', (line) => {
    expect(ask(line)).toEqual({
      refuse: 404,
      why: /^(?:GET|HEAD) /.test(line)
        ? 'it is a read this action does not know'
        : 'it is a write this action does not know'
    })
  })

  it.each(['a3s-frontend-context', 'a3s'])(
    'tells the scanner itself that %s is off',
    (domain) => {
      expect(ask(`GET api ${domain}/collection-config`)).toEqual({
        answer: { enabled: false }
      })
      expect(ask(`POST api ${domain}/context`)).toMatchObject({ refuse: 404 })
    }
  )

  it.each([
    ['GET web api/settings/values.protobuf?component=other', 'component'],
    ['GET web api/settings/values.protobuf?component=key2', 'component'],
    ['GET web batch/project.protobuf?key=other', 'key'],
    ['GET web api/settings/values.protobuf?key=key', 'key'],
    ['GET web api/languages/list?organization=other', 'organization'],
    ['GET web api/metrics/search?enabledForOrganization=o', 'enabledForO'],
    [
      'GET web api/alm_integration/show_pullrequest?project=key&pullrequestKey=8',
      'pullrequestKey'
    ],
    ['GET web api/ce/task?id=task-2', 'id'],
    ['GET web api/server/version?id=task-1', 'id'],
    ['GET web api/qualitygates/project_status?analysisId=other', 'analysisId'],
    // Only the quality gate knows this id.
    [`GET web api/server/version?analysisId=${TASK_ANALYSIS}`, 'analysisId'],
    ['GET api billing/entitlements?resourceId=other', 'resourceId'],
    ['GET api architecture/project-configurations?projectId=o', 'projectId'],
    // Names nobody knows yet.
    ['GET web api/server/version?userId=1', 'userId'],
    ['GET web api/server/version?ruleKeys=1', 'ruleKeys'],
    ['GET web api/server/version?projectNames=x', 'projectNames'],
    ['GET web api/server/version?projectVersions=x', 'projectVersions'],
    ['GET web api/server/version?pullrequests=7', 'pullrequests'],
    ['GET web api/server/version?pull_requests=7', 'pull_requests'],
    ['GET web api/server/version?organizations=org', 'organizations'],
    ['GET web api/server/version?portfolio_uuid=1', 'portfolio_uuid'],
    ['GET web api/server/version?projectKeys=key', 'projectKeys'],
    ['GET web api/server/version?components=key', 'components'],
    ['GET web api/server/version?organisations=org', 'organisations'],
    ['POST web api/ce/submit?projectKey=other', 'projectKey']
  ])('refuses %s', (line, name) => {
    expect(ask(line)).toEqual({
      refuse: 403,
      why: expect.stringContaining(`its ${name}`) as string
    })
  })

  it('refuses ids before Sonar gave any', () => {
    const none: Known = {}
    for (const line of [
      'GET web api/ce/task?id=',
      'GET web api/qualitygates/project_status?analysisId=',
      'GET api billing/entitlements?resourceId=undefined'
    ])
      expect(ask(line, TARGET, none)).toMatchObject({ refuse: 403 })
    expect(
      ask('PATCH api analysis/analyses/undefined', TARGET, none)
    ).toMatchObject({ refuse: 404 })
  })

  it('refuses a pull request in the analysis of a branch', () => {
    const branch = { ...TARGET, pullRequest: undefined }
    expect(
      ask('GET web batch/project.protobuf?pullRequest=7', branch)
    ).toMatchObject({ refuse: 403 })
  })

  it('refuses a name given twice, other than in the upload', () => {
    expect(
      ask('GET web api/settings/values.protobuf?component=key&component=key')
    ).toEqual({ refuse: 403, why: 'it names component twice' })
    expect(
      ask('GET web batch/index?characteristic=a&characteristic=a')
    ).toMatchObject({ refuse: 403 })
  })

  it.each([
    '',
    '/batch/index',
    'batch//index',
    'batch/index/',
    'batch/../api/users/search',
    'batch/%2e%2e/api',
    'batch/index;x',
    'batch\\index'
  ])('refuses the path %j', (path) => {
    expect(ask(`GET web ${path}`)).toEqual({
      refuse: 403,
      why: 'its path is not a plain one'
    })
  })
})

describe('checkedJson', () => {
  const create = {
    organizationKey: 'org',
    projectKey: 'key',
    pullRequestKey: '7',
    branchName: 'fork:branch',
    targetBranchName: 'main',
    context: '{}'
  }
  const check = (
    body: unknown,
    kind: Write = 'create',
    target = TARGET
  ): ReturnType<typeof checkedJson> =>
    checkedJson(
      kind,
      typeof body === 'string' ? body : JSON.stringify(body),
      'analysis/analyses',
      target,
      KNOWN
    )

  it('writes an accepted body again, without a name given twice', () => {
    expect(check(create)).toEqual({ body: JSON.stringify(create) })
    const twice = `{"projectKey":"other",${JSON.stringify(create).slice(1)}`
    expect(check(twice)).toEqual({ body: expect.not.stringContaining('other') })
  })

  it('accepts what is empty', () => {
    expect(
      check({ ...create, analysisId: null, referenceBranch: null })
    ).toHaveProperty('body')
  })

  it.each([
    [{ projectKey: 'other' }, 'its projectKey is not'],
    [{ projectKey: undefined }, 'its projectKey is not'],
    [{ projectKey: ['key'] }, 'its projectKey is not'],
    [{ organizationKey: null }, 'its organizationKey is not'],
    [{ pullRequestKey: '8' }, 'its pullRequestKey is not'],
    [{ pullRequestKey: undefined }, 'its pullRequestKey is not'],
    [{ analysisId: 'analysis-1' }, 'it chooses the id'],
    [{ userId: 1 }, 'its userId is not a text']
  ])('refuses to create an analysis with %j', (change, why) => {
    expect(check({ ...create, ...change })).toEqual({
      why: expect.stringContaining(why) as string
    })
  })

  it('checks the branch where there is no pull request', () => {
    const main: Target = {
      ...TARGET,
      pullRequest: undefined,
      defaultBranch: 'main'
    }
    const branch: Target = { ...main, branch: 'release' }
    const body = (branchName?: string): object => ({
      organizationKey: 'org',
      projectKey: 'key',
      branchName
    })
    expect(check(body(), 'create', main)).toHaveProperty('body')
    expect(check(body('main'), 'create', main)).toHaveProperty('body')
    expect(check(body('release'), 'create', branch)).toHaveProperty('body')
    for (const [name, target] of [
      ['other', main],
      ['main', branch],
      [undefined, branch],
      [undefined, { ...branch, defaultBranch: undefined }]
    ] as const)
      expect(check(body(name), 'create', target)).toEqual({
        why: "its branchName is not this analysis's"
      })
  })

  it('names a branch type only for a branch', () => {
    const body = {
      organizationKey: 'org',
      projectKey: 'key',
      branchName: 'main',
      branchType: 'long'
    }
    const main = { ...TARGET, pullRequest: undefined, defaultBranch: 'main' }
    expect(check(body, 'create', main)).toHaveProperty('body')
    const pull = { ...body, pullRequestKey: '7' }
    expect(check(pull)).toEqual({ why: 'it names a branchType' })
    expect(check({ ...pull, branchType: null })).toHaveProperty('body')
  })

  it('checks the ids in other requests', () => {
    expect(
      check({ organizationUuid: 'org-id', projectUuid: 'project-id' }, 'json')
    ).toHaveProperty('body')
    expect(
      check({ analysisId: 'analysis-1', durationMs: 5 }, 'json')
    ).toHaveProperty('body')
    expect(check({ projectUuid: 'other' }, 'json')).toEqual({
      why: "its projectUuid is not this analysis's"
    })
    expect(check({ analysisId: 'other' }, 'json')).toHaveProperty('why')
    expect(check({ analysisId: TASK_ANALYSIS }, 'json')).toHaveProperty('why')
  })

  it('checks what names the analysis at any depth', () => {
    // What the engine sends to have Sonar judge an issue.
    const decisions = {
      organizationUuid: 'org-id',
      projectUuid: 'project-id',
      decisions: [{ id: 'java:S1', keyFacts: ['a'], facts: { a: null } }],
      instances: [{ id: '0', decision: 'java:S1', facts: { a: 'b' } }]
    }
    expect(check(decisions, 'json')).toEqual({
      body: JSON.stringify(decisions)
    })
    expect(check({ a: { projectKey: ['key'] } }, 'json')).toEqual({
      why: 'its projectKey is not a text'
    })
  })

  it.each([
    'projectKey',
    'projectId',
    'projectUuid',
    'organization',
    'organizationUuid',
    'resourceId',
    'pullRequestKey',
    'analysisId'
  ])('refuses the %s of something else at any depth', (name) => {
    expect(check({ a: [{ b: { [name]: 'other' } }] }, 'json')).toEqual({
      why: `its ${name} is not this analysis's`
    })
  })

  it('checks every field of what a body holds', () => {
    expect(
      check({ a: { projectKey: 'key', b: 'c', projectId: 'other' } }, 'json')
    ).toEqual({ why: "its projectId is not this analysis's" })
  })

  it('leaves an analysis its pull request or branch', () => {
    const update = { projectVersion: '1', referenceBranch: 'main' }
    expect(check(update, 'update')).toEqual({ body: JSON.stringify(update) })
    expect(check({ pullRequestKey: null }, 'update')).toEqual({
      why: 'its pullRequestKey is not a text'
    })
    for (const name of ['branch', 'branchName', 'branchType'])
      expect(check({ ...update, [name]: 'main' }, 'update')).toEqual({
        why: `it names a ${name}`
      })
  })

  it.each([
    ['{', 'its body is not JSON'],
    ['[]', 'its body is not an object'],
    ['null', 'its body is not an object'],
    ['"x"', 'its body is not an object']
  ])('refuses %s', (body, why) => {
    expect(check(body)).toEqual({ why })
  })
})
