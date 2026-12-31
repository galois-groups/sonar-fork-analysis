import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type RequestListener,
  type Server
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { gunzipSync, gzipSync } from 'node:zlib'
import type * as httpClient from '@actions/http-client'
import * as core from '../__fixtures__/core.js'
import { message, report, ROOT, type Fields } from '../__fixtures__/report.js'
import type { Target } from '../src/api-rules.js'
import { readZip } from '../src/zip.js'

vi.doMock('@actions/core', () => core)
// Stands in for servers with HTTPS: the local one answers for them.
const FILES = 'https://files.example.com'
let local = ''
let asked: string[] = []
vi.doMock('@actions/http-client', async (importOriginal) => {
  const { HttpClient } = await importOriginal<typeof httpClient>()
  return {
    HttpClient: class extends HttpClient {
      override async request(
        ...[verb, url, data, headers]: Parameters<
          httpClient.HttpClient['request']
        >
      ): Promise<httpClient.HttpClientResponse> {
        asked.push(url)
        return super.request(
          verb,
          url.replace(FILES, local).replace('https://127.0.0.1', local),
          data,
          headers
        )
      }
    }
  }
})
const { plainHeaders, Proxy, PROXY, read } = await import('../src/proxy.js')

const TOKEN = 'the-real-token'
const ANALYSIS = '0f7c1d1e-1111-4222-8333-444455556666'
const TARGET: Target = {
  cloud: true,
  projectKey: 'key',
  organization: 'org',
  revision: 'head',
  pullRequest: '7'
}
const REPORT: Fields = [
  [2, 'org'],
  [3, 'key'],
  [10, 3],
  [14, '7'],
  [19, ANALYSIS]
]
const SUBMIT =
  '/web/api/ce/submit?organization=org&projectKey=key&characteristic=pullRequest%3D7'

type Seen = {
  method: string
  url: string
  headers: IncomingHttpHeaders
  body: Buffer
}
type Answer = { status: number; headers: IncomingHttpHeaders; body: Buffer }

describe('plainHeaders', () => {
  it('keeps what is meant for the server behind the proxy', () => {
    expect(
      plainHeaders({
        accept: 'a',
        authorization: 'x',
        connection: 'x',
        'content-length': 'x',
        cookie: 'x',
        expect: 'x',
        host: 'x',
        'http2-settings': 'x',
        'keep-alive': 'x',
        'proxy-authorization': 'x',
        'set-cookie': ['x'],
        te: 'x',
        trailer: 'x',
        'transfer-encoding': 'x',
        upgrade: 'x',
        'x-missing': undefined,
        'x-other': 'b'
      })
    ).toEqual({ accept: 'a', 'x-other': 'b' })
  })
})

describe('read', () => {
  it('stops at the limit', async () => {
    const stream = (): Readable =>
      Readable.from([Buffer.from('ab'), Buffer.from('c')])
    expect((await read(stream(), 3)).toString()).toBe('abc')
    await expect(read(stream(), 2)).rejects.toThrow('its body is too large')
  })
})

// Windows has no such sockets, nor the sandbox.
describe.skipIf(process.platform === 'win32')('Proxy', () => {
  let directory: string
  let sonar: Server
  let host: string
  let seen: Seen[]
  let answers: Map<string, RequestListener>
  let proxy: InstanceType<typeof Proxy>

  const json =
    (body: unknown, status = 200): RequestListener =>
    (_, response) => {
      response
        .writeHead(status, { 'content-type': 'application/json' })
        .end(JSON.stringify(body))
    }
  const redirect =
    (location: string, status = 302): RequestListener =>
    (_, response) => {
      response.writeHead(status, { location }).end()
    }

  function ask(
    line: string,
    body?: Buffer | string,
    headers: Record<string, string> = {}
  ): Promise<Answer> {
    const [method, path] = line.split(' ')
    return new Promise((resolve, reject) => {
      const request = httpRequest(
        { socketPath: join(directory, 'socket'), method, path, headers },
        (response) => {
          const chunks: Buffer[] = []
          response.on('error', reject)
          response.on('data', (chunk: Buffer) => chunks.push(chunk))
          response.on('end', () => {
            resolve({
              status: response.statusCode ?? 0,
              headers: response.headers,
              body: Buffer.concat(chunks)
            })
          })
        }
      )
      request.on('error', reject)
      request.end(body)
    })
  }

  async function start(target = TARGET, api = `${host}/cloud`): Promise<void> {
    proxy = new Proxy({ host, api, cdn: `${host}/cdn` }, target, TOKEN)
    await proxy.listen(join(directory, 'socket'))
  }

  const create = (change = {}): Promise<Answer> =>
    ask(
      'POST /api/analysis/analyses',
      JSON.stringify({
        organizationKey: 'org',
        projectKey: 'key',
        pullRequestKey: '7',
        ...change
      })
    )

  async function upload(
    fields: Fields,
    path = SUBMIT,
    change?: (form: FormData) => void,
    headers: Record<string, string> = {}
  ): Promise<Answer> {
    const form = new FormData()
    form.set('report', new File([new Uint8Array(report(fields))], 'r.zip'))
    change?.(form)
    const encoded = new Response(form)
    return ask(`POST ${path}`, Buffer.from(await encoded.arrayBuffer()), {
      ...headers,
      'content-type': encoded.headers.get('content-type') ?? ''
    })
  }

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'proxy-'))
    seen = []
    answers = new Map<string, RequestListener>([
      [
        '/cloud/analysis/analyses',
        json({
          id: ANALYSIS,
          organizationId: 'org-id',
          projectId: 'project-id'
        })
      ],
      [
        '/api/ce/submit',
        (_, response) => {
          response.end(message([[1, 'task-1']]))
        }
      ]
    ])
    sonar = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const url = request.url ?? ''
        seen.push({
          method: request.method ?? '',
          url,
          headers: request.headers,
          body: Buffer.concat(chunks)
        })
        const answer = answers.get(url.split('?')[0] ?? '')
        if (typeof answer === 'function') answer(request, response)
        else response.end('plain')
      })
    })
    await new Promise<void>((resolve) => {
      sonar.listen(0, '127.0.0.1', resolve)
    })
    host = `http://127.0.0.1:${String((sonar.address() as AddressInfo).port)}`
    local = host
    asked = []
    await start()
  })

  afterEach(async () => {
    await proxy.close()
    sonar.closeAllConnections()
    sonar.close()
    rmSync(directory, { recursive: true, force: true })
    vi.resetAllMocks()
  })

  it("adds the token in place of the scanner's credentials", async () => {
    const answer = await ask('GET /web/api/server/version', undefined, {
      authorization: 'Bearer placeholder',
      cookie: 'a=b',
      accept: 'text/plain',
      'x-http-method-override': 'DELETE'
    })

    expect(answer.status).toBe(200)
    expect(answer.body.toString()).toBe('plain')
    expect(core.info).not.toHaveBeenCalled()
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({
      method: 'GET',
      url: '/api/server/version',
      headers: { authorization: `Bearer ${TOKEN}`, accept: 'text/plain' }
    })
    expect(seen[0]?.headers.cookie).toBeUndefined()
    expect(seen[0]?.headers['x-http-method-override']).toBeUndefined()
    expect(seen[0]?.headers.host).toBe(host.replace('http://', ''))
  })

  it('names itself where the scanner does not', async () => {
    await ask('GET /web/api/server/version')
    // On GitHub Actions, the library adds an id of the run.
    expect(seen[0]?.headers['user-agent']).toMatch(/^sonar-fork-analysis\b/)
  })

  it('passes on a query with a second question mark', async () => {
    await ask('GET /web/api/server/version?a=b?c')
    expect(seen[0]?.url).toBe('/api/server/version?a=b%3Fc')
  })

  it('answers itself what Sonar needs not know', async () => {
    const answer = await ask(
      'GET /api/a3s-frontend-context/collection-config?organizationKey=org'
    )
    expect(answer.status).toBe(200)
    expect(answer.headers['content-type']).toBe('application/json')
    expect(answer.body.toString()).toBe('{"enabled":false}')
    expect(seen).toEqual([])
  })

  it('passes on an answer of unknown length', async () => {
    answers.set('/api/server/version', (_, response) => {
      response.write('a')
      response.end('b')
    })
    const answer = await ask('GET /web/api/server/version')
    expect(answer.body.toString()).toBe('ab')
    expect(answer.headers['content-length']).toBeUndefined()
  })

  it('cuts off an answer that Sonar cut off', async () => {
    answers.set('/api/server/version', (_, response) => {
      response.writeHead(200, { 'content-length': '9' })
      response.write('a', () => response.destroy())
    })
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      await expect(ask('GET /web/api/server/version')).rejects.toThrow(
        'aborted'
      )
      await vi.waitFor(() => {
        expect(core.info).toHaveBeenCalledWith(
          expect.stringMatching(/^The proxy could not pass on GET /)
        )
      })
      await new Promise((resolve) => setImmediate(resolve))
    } finally {
      process.off('unhandledRejection', unhandled)
    }
    expect(unhandled).not.toHaveBeenCalled()
  })

  it('says when it cannot listen', async () => {
    const other = new Proxy({ host, api: host }, TARGET, TOKEN)
    await expect(
      other.listen(join(directory, 'missing', 'socket'))
    ).rejects.toThrow()
  })

  it('ends requests that still wait', async () => {
    const waits = new Promise((resolve) => {
      answers.set('/api/server/version', resolve)
    })
    const answer = ask('GET /web/api/server/version').catch(String)
    await waits
    await proxy.close()
    expect(await answer).toMatch(/hang up|ECONNRESET/)
    await start()
  })

  it('knows the plugin downloads of SonarQube Cloud only', async () => {
    await proxy.close()
    proxy = new Proxy({ host, api: `${host}/api/v2` }, TARGET, TOKEN)
    await proxy.listen(join(directory, 'socket'))

    const { status } = await ask('GET /cdn/plugins/java/versions/abc.jar')

    expect(status).toBe(404)
    expect(seen).toEqual([])
  })

  it('sends no token to the plugin downloads', async () => {
    await ask('GET /cdn/plugins/java/versions/abc.jar', undefined, {
      authorization: 'Bearer placeholder'
    })

    expect(seen[0]?.url).toBe('/cdn/plugins/java/versions/abc.jar')
    expect(seen[0]?.headers.authorization).toBeUndefined()
  })

  it("reaches SonarQube Server's newer API under its address", async () => {
    await proxy.close()
    await start({ ...TARGET, cloud: false, organization: '' }, `${host}/api/v2`)

    await ask('GET /web/api/v2/analysis/version')

    expect(seen[0]?.url).toBe('/api/v2/analysis/version')
  })

  it.each([
    ['GET /web/api/users/search', 404],
    ['GET /web/api/settings/values.protobuf?component=other', 403],
    ['GET /other/api/server/version', 404],
    ['GET http://127.0.0.1/web/api/server/version', 404],
    ['GET /api/api/v2/analysis/version', 404],
    ['POST /web/api/user_tokens/generate', 404],
    ['GET /files/unknown', 404]
  ])('refuses %s without asking Sonar', async (line, status) => {
    const answer = await ask(line, line.startsWith('POST') ? 'x' : undefined)

    expect(answer.status).toBe(status)
    expect(answer.headers['content-type']).toBe('application/json')
    expect(JSON.parse(answer.body.toString())).toEqual({
      errors: [{ msg: expect.stringMatching(/^Refused: it/) as string }]
    })
    expect(seen).toEqual([])
    expect(core.info).toHaveBeenCalledWith(
      expect.stringMatching(/^The proxy refused /)
    )
  })

  it('says what it refused and why', async () => {
    await ask('GET /other?a=b')
    await ask('GET /files/x?a=b')
    expect(core.info.mock.calls).toEqual([
      ['The proxy refused GET "/other": it is no address of Sonar'],
      ['The proxy refused GET "/files/x": it is no file that Sonar named']
    ])
  })

  it('keeps the log short and on one line each', async () => {
    await ask(`GET /web/${'c'.repeat(900)}`)
    expect(core.info.mock.lastCall?.[0]).toHaveLength(500)
    await ask(`GET /web/api/x?a%0Ab=1&a%0Ab=2&${'c'.repeat(900)}=1`)
    expect(core.info.mock.lastCall?.[0]).toMatch(/names a b twice/)

    for (let count = 0; count < 119; count++) await ask('GET /web/api/x')

    expect(core.info).toHaveBeenCalledTimes(101)
    expect(core.info.mock.lastCall?.[0]).toBe(
      'The proxy logs no further requests.'
    )
  })

  it("names the scanner's new reads in the log", async () => {
    await ask('GET /api/analysis/new?projectKey=key&organization=org')

    expect(seen).toHaveLength(1)
    expect(core.info).toHaveBeenCalledWith(
      'The proxy passed on a new request: GET analysis/new'
    )
  })

  it('answers with an error when Sonar cannot be reached', async () => {
    sonar.closeAllConnections()
    await new Promise((resolve) => sonar.close(resolve))

    expect((await ask('GET /web/api/server/version')).status).toBe(502)
    expect(core.info).toHaveBeenCalledWith(
      expect.stringMatching(/^The proxy could not pass on GET /)
    )
  })

  describe('with a redirect', () => {
    it('follows one to the same place at the same server', async () => {
      let first = true
      answers.set('/api/server/version', (request, response) => {
        if (first) redirect('/api/server/version')(request, response)
        else response.end('moved')
        first = false
      })

      const answer = await ask('GET /web/api/server/version')

      expect(answer.body.toString()).toBe('moved')
      expect(seen[1]?.headers.authorization).toBe(`Bearer ${TOKEN}`)
    })

    it('follows one to HTTPS at the same server', async () => {
      answers.set('/api/server/version', (request, response) => {
        if (seen.length > 1) response.end('moved')
        else redirect('https://127.0.0.1/api/server/version')(request, response)
      })

      const answer = await ask('GET /web/api/server/version')

      expect(answer.body.toString()).toBe('moved')
      expect(seen[1]?.headers.authorization).toBe(`Bearer ${TOKEN}`)
    })

    it.each([
      ['another address of the server', '/api/users/search'],
      ['another query', '/api/server/version?a=b'],
      ['another port', 'http://127.0.0.1:1/api/server/version'],
      ['another server without HTTPS', 'http://localhost:1/x']
    ])('follows none to %s', async (_, location) => {
      answers.set('/api/server/version', redirect(location))

      expect((await ask('GET /web/api/server/version')).status).toBe(502)
      expect(asked).toHaveLength(1)
      expect(core.info).toHaveBeenCalledWith(
        'The proxy could not pass on GET "/web/api/server/version": Sonar redirected it to another address'
      )
    })

    it('sends nothing of a write to another server', async () => {
      answers.set(
        '/cloud/analysis/analyses',
        redirect(`${FILES}/cloud/analysis/analyses`, 307)
      )

      expect((await create()).status).toBe(502)
      expect(asked).toHaveLength(1)
    })

    it('gives up after a few', async () => {
      answers.set('/api/server/version', redirect('/api/server/version'))

      expect((await ask('GET /web/api/server/version')).status).toBe(502)
      expect(seen).toHaveLength(6)
      expect(core.info).toHaveBeenCalledWith(
        expect.stringMatching(/: Sonar redirected it too many times$/)
      )
    })
  })

  describe('with downloads from other servers', () => {
    it('gives the scanner an address of its own for them', async () => {
      answers.set(
        '/cloud/analysis/engine',
        json({
          filename: 'engine.jar',
          downloadUrl: 'https://files.example.com/engine.jar'
        })
      )

      const { body } = await ask('GET /api/analysis/engine', undefined, {
        'accept-encoding': 'gzip'
      })

      expect(seen[0]?.headers['accept-encoding']).toBe('identity')
      expect(JSON.parse(body.toString())).toEqual({
        filename: 'engine.jar',
        downloadUrl: expect.stringMatching(
          /^http:\/\/127\.0\.0\.1:9000\/files\/[0-9a-f-]{36}$/
        ) as string
      })
    })

    it.each([
      '/web/api/plugins/installed',
      '/api/analysis/jres?os=linux&arch=x86_64',
      '/api/analysis/sensor-cache/prepare-read?projectKey=key&organizationKey=org',
      // One the proxy doesn't know yet.
      '/api/analysis/new?projectKey=key&organization=org'
    ])('does so in the answer of %s', async (path) => {
      const [address = ''] = path.split('?')
      answers.set(
        address
          .replace(/^\/web/, '')
          .replace(/^\/api\/analysis/, '/cloud/analysis'),
        json({
          url: `${FILES}/a`,
          uploadUrl: `${FILES}/b`,
          other: `${FILES}/c`
        })
      )

      const { body } = await ask(`GET ${path}`)

      expect(JSON.parse(body.toString())).toEqual({
        url: expect.stringMatching(`^${PROXY.files}/`) as string,
        uploadUrl: `${FILES}/b`,
        other: `${FILES}/c`
      })
    })

    it('leaves other answers alone', async () => {
      const text = JSON.stringify({ downloadUrl: `${FILES}/a` })
      answers.set('/api/server/version', json({ downloadUrl: `${FILES}/a` }))
      const known = await ask('GET /web/api/server/version', undefined, {
        'accept-encoding': 'gzip'
      })
      expect(known.body.toString()).toBe(text)
      expect(seen[0]?.headers['accept-encoding']).toBe('gzip')

      answers.set('/cloud/analysis/engine', (_, response) => {
        response.writeHead(200, { 'content-type': 'text/plain' }).end(text)
      })
      const other = await ask('GET /api/analysis/engine')
      expect(other.body.toString()).toBe(text)
    })

    const engine = async (downloadUrl: string): Promise<string> => {
      answers.set('/cloud/analysis/engine', json({ downloadUrl }))
      const { body } = await ask('GET /api/analysis/engine')
      const answer = JSON.parse(body.toString()) as { downloadUrl: string }
      return answer.downloadUrl.replace(PROXY.files, '/files')
    }

    it('downloads them without the token, wherever they moved', async () => {
      const path = await engine(`${FILES}/engine.jar?signature=a%2Fb`)
      answers.set('/engine.jar', redirect(`${FILES}/moved.jar`))
      answers.set('/moved.jar', (_, response) => {
        response.writeHead(200, { 'content-length': '3' }).end('jar')
      })

      const answer = await ask(`GET ${path}`, undefined, {
        authorization: 'Bearer placeholder'
      })

      expect(answer.status).toBe(200)
      expect(answer.headers['content-length']).toBe('3')
      expect(answer.body.toString()).toBe('jar')
      expect(asked.slice(1)).toEqual([
        `${FILES}/engine.jar?signature=a%2Fb`,
        `${FILES}/moved.jar`
      ])
      for (const { headers } of seen.slice(1))
        expect(headers.authorization).toBeUndefined()
      expect((await ask(`POST ${path}`, 'x')).status).toBe(404)
    })

    it.each([
      ['without HTTPS', 'http://localhost:1/engine.jar', 1],
      ['in circles', `${FILES}/engine.jar`, 6]
    ])('gives up on one that moves %s', async (_, location, requests) => {
      const path = await engine(`${FILES}/engine.jar`)
      answers.set('/engine.jar', redirect(location))

      expect((await ask(`GET ${path}`)).status).toBe(502)
      expect(asked).toHaveLength(1 + requests)
      expect(core.info).toHaveBeenCalledWith(
        expect.stringMatching(
          /: the download redirected to an address it may not use$/
        )
      )
    })

    it('follows a redirect there without the token', async () => {
      // The same path and query. The second time, the same server too.
      const query = '?plugin=java'
      answers.set('/api/plugins/download', (request, response) => {
        if (seen.length > 2) response.end('jar')
        else
          redirect(`${FILES}/api/plugins/download${query}`)(request, response)
      })

      const { body } = await ask(`GET /web/api/plugins/download${query}`)

      expect(body.toString()).toBe('jar')
      expect(seen[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`)
      for (const { headers } of seen.slice(1)) {
        expect(headers.authorization).toBeUndefined()
        expect(headers.accept).toBe('*/*')
      }
      expect(seen).toHaveLength(3)
    })

    it('leaves an answer without any as it was', async () => {
      answers.set('/cloud/analysis/engine', (_, response) => {
        response
          .writeHead(200, { 'content-type': 'application/json' })
          .end('{ "url": "http://x/", "downloadUrl": 1 }')
      })
      expect((await ask('GET /api/analysis/engine')).body.toString()).toBe(
        '{ "url": "http://x/", "downloadUrl": 1 }'
      )

      answers.set('/cloud/analysis/engine', (_, response) => {
        response.writeHead(200, { 'content-type': 'application/json' }).end('{')
      })
      expect((await ask('GET /api/analysis/engine')).body.toString()).toBe('{')
    })
  })

  it.each([300, 503])(
    'creates one analysis only, but lets the scanner try again after a %i',
    async (status) => {
      const works = answers.get('/cloud/analysis/analyses')!
      answers.set('/cloud/analysis/analyses', (_, response) => {
        response.writeHead(status).end('no analysis')
      })
      const failed = await create()
      expect(failed.status).toBe(status)
      expect(failed.body.toString()).toBe('no analysis')
      answers.set('/cloud/analysis/analyses', works)

      expect((await create({ projectKey: 'other' })).status).toBe(403)
      const created = await create()
      expect(created.status).toBe(200)
      expect(created.headers['content-type']).toBe('application/json')
      expect((await create()).status).toBe(403)
      expect(core.info).toHaveBeenLastCalledWith(
        'The proxy refused POST "/api/analysis/analyses": this analysis already sent one'
      )
      expect(seen).toHaveLength(2)
      expect(seen[1]?.headers['accept-encoding']).toBe('identity')
    }
  )

  it('lets the scanner try again when Sonar gave no answer', async () => {
    const works = answers.get('/cloud/analysis/analyses')!
    answers.set('/cloud/analysis/analyses', (_, response) => {
      response.destroy()
    })
    expect((await create()).status).toBe(502)
    answers.set('/cloud/analysis/analyses', works)

    expect((await create()).status).toBe(200)
  })

  it('leaves an upload address alone in the answer to a new analysis', async () => {
    const answer = { id: ANALYSIS, uploadUrl: `${FILES}/upload` }
    answers.set('/cloud/analysis/analyses', json(answer))
    expect((await create()).body.toString()).toBe(JSON.stringify(answer))
  })

  it('creates one analysis only, even with two requests at once', async () => {
    const slow = httpRequest({
      socketPath: join(directory, 'socket'),
      method: 'POST',
      path: '/api/analysis/analyses'
    })
    const answered = new Promise<number | undefined>((resolve, reject) => {
      slow.on('error', reject)
      slow.on('response', (response) => {
        response.resume()
        resolve(response.statusCode)
      })
    })
    const body =
      '{"organizationKey":"org","projectKey":"key","pullRequestKey":"7"}'
    await new Promise((resolve) => slow.write(body.slice(0, 9), resolve))

    expect((await create()).status).toBe(200)
    slow.end(body.slice(9))

    expect(await answered).toBe(403)
    expect(seen).toHaveLength(1)
  })

  it('sends one file for the architecture of this analysis', async () => {
    const data = (analysisId: string): Promise<Answer> =>
      ask('POST /api/architecture/scanner-data', JSON.stringify({ analysisId }))
    answers.set(
      '/cloud/architecture/scanner-data',
      json({ id: 'data-1', uploadUrl: `${FILES}/upload?signature=a%2Fb` })
    )
    expect((await data(ANALYSIS)).status).toBe(403)
    await create()
    expect((await data('other')).status).toBe(403)

    const { id, uploadUrl } = JSON.parse(
      (await data(ANALYSIS)).body.toString()
    ) as { id: string; uploadUrl: string }
    expect(id).toBe('data-1')
    expect(uploadUrl).toMatch(`${PROXY.files}/`)
    expect((await data(ANALYSIS)).status).toBe(403)

    const path = uploadUrl.replace(PROXY.files, '/files')
    const headers = {
      authorization: 'Bearer placeholder',
      'content-type': 'application/octet-stream'
    }
    expect((await ask(`GET ${path}`)).status).toBe(404)
    expect((await ask(`PUT ${path}`, 'graph', headers)).status).toBe(200)
    expect((await ask(`PUT ${path}`, 'graph', headers)).status).toBe(404)

    expect(seen).toHaveLength(3)
    expect(asked[2]).toBe(`${FILES}/upload?signature=a%2Fb`)
    expect(seen[2]).toMatchObject({
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream' },
      body: Buffer.from('graph')
    })
    expect(seen[2]?.headers.authorization).toBeUndefined()

    const done = { analysisId: ANALYSIS, useS3: true }
    const { status } = await ask(
      'POST /api/architecture/analysis',
      JSON.stringify(done)
    )
    expect(status).toBe(200)
    expect(seen[3]?.body.toString()).toBe(JSON.stringify(done))
  })

  it("accepts the ids Sonar gave, and nobody else's", async () => {
    const entitlements = 'GET /api/billing/entitlements?resourceId=org-id'
    expect((await ask(entitlements)).status).toBe(403)

    await create()

    expect((await ask(entitlements)).status).toBe(200)
    const packed = gzipSync(JSON.stringify({ projectUuid: 'project-id' }))
    const sent = await ask('POST /api/decisions/v1/requests', packed, {
      'content-encoding': 'gzip'
    })
    expect(sent.status).toBe(200)
    expect(
      (await ask('POST /api/decisions/v1/requests', '{"a":"b"}')).status
    ).toBe(200)
    expect(seen.at(-1)?.body.toString()).toBe('{"a":"b"}')
    expect(gunzipSync(seen.at(-2)!.body).toString()).toBe(
      '{"projectUuid":"project-id"}'
    )
  })

  it('takes no body packed in another way', async () => {
    const answer = await ask('POST /api/decisions/v1/requests', '{"a":"b"}', {
      'content-encoding': 'br'
    })
    expect(answer.status).toBe(403)
    expect(seen).toEqual([])
  })

  it('unpacks no body without end', async () => {
    const answer = await ask(
      'POST /api/decisions/v1/requests',
      gzipSync(Buffer.alloc(64 * 1024 * 1024 + 1)),
      { 'content-encoding': 'gzip' }
    )
    expect(answer.status).toBe(502)
    expect(seen).toEqual([])
  })

  it('calls no report packed that is not', async () => {
    await create()
    const sent = await upload(REPORT, SUBMIT, undefined, {
      'content-encoding': 'gzip'
    })
    expect(sent.status).toBe(200)
    expect(seen.at(-1)?.headers).not.toHaveProperty('content-encoding')
  })

  it('sends a checked report once, and then answers about it', async () => {
    await create()
    const task = 'GET /web/api/ce/task?id=task-1'
    const gate =
      'GET /web/api/qualitygates/project_status?analysisId=AZabcdefghijklmnopqrst'
    expect((await ask(task)).status).toBe(403)

    expect((await upload(REPORT)).status).toBe(200)

    const sent = seen.at(-1)!
    expect(sent.url).toBe(SUBMIT.slice('/web'.length))
    expect(sent.headers.authorization).toBe(`Bearer ${TOKEN}`)
    const form = await new Response(new Uint8Array(sent.body), {
      headers: { 'content-type': sent.headers['content-type'] ?? '' }
    }).formData()
    const file = form.get('report') as File
    expect(file.name).toBe('scanner-report.zip')
    expect(file.type).toBe('application/zip')
    const zip = Buffer.from(await file.arrayBuffer())
    expect(readZip(zip, 1000)).toEqual([
      { name: 'metadata.pb', content: message(REPORT) },
      ROOT
    ])

    expect((await upload(REPORT)).status).toBe(403)
    expect((await ask(gate)).status).toBe(403)
    answers.set(
      '/api/ce/task',
      json({
        task: { analysisId: 'AZabcdefghijklmnopqrst' }
      })
    )
    expect(
      (await ask(task, undefined, { 'accept-encoding': 'gzip' })).status
    ).toBe(200)
    expect(seen.at(-1)?.headers['accept-encoding']).toBe('identity')
    expect((await ask(gate)).status).toBe(200)
  })

  it.each<[string, string, Buffer | string, number]>([
    ['its analysis', 'application/json', '{"task":{"analysisId":"new"}}', 200],
    [
      'its analysis',
      'application/x-protobuf',
      message([[1, message([[7, 'new']]).toString('latin1')]]),
      200
    ],
    // The scanner writes the warnings.
    [
      'another analysis in a warning',
      'application/json',
      '{"task":{"analysisId":"old","warnings":["new"]}}',
      403
    ],
    [
      'another analysis in a warning',
      'application/x-protobuf',
      message([[1, message([[20, 'new']]).toString('latin1')]]),
      403
    ],
    ['no text', 'application/json', '{"task":{"analysisId":1}}', 403],
    ['no task', 'application/x-protobuf', message([[2, 'new']]), 403],
    ['nothing readable', 'application/json', '{', 403]
  ])(
    'learns the analysis from a task that names %s in %s',
    async (_, type, body, status) => {
      await create()
      await upload(REPORT)
      answers.set('/api/ce/task', (_request, response) => {
        response.writeHead(200, { 'content-type': type }).end(body)
      })
      const answer = await ask('GET /web/api/ce/task?id=task-1')
      expect(answer.body).toEqual(Buffer.from(body))
      const gate = '/web/api/qualitygates/project_status?analysisId=new'
      expect((await ask(`GET ${gate}`)).status).toBe(status)
    }
  )

  it.each<[string, () => Promise<Answer>, string?]>([
    [
      'for another project',
      () => upload([...REPORT.filter(([n]) => n !== 3), [3, 'other']])
    ],
    [
      'for another pull request',
      () => upload(REPORT, SUBMIT.replace('%3D7', '%3D8'))
    ],
    [
      'next to another part',
      () =>
        upload(REPORT, SUBMIT, (form) => {
          form.append('report', new File(['x'], 'x'))
        }),
      'The upload is not a report'
    ],
    [
      'under another name',
      () =>
        upload(REPORT, SUBMIT, (form) => {
          form.set('other', form.get('report')!)
          form.delete('report')
        }),
      'The upload is not a report'
    ],
    [
      'as a text',
      () =>
        upload(REPORT, SUBMIT, (form) => {
          form.set('report', 'x')
        }),
      'The upload is not a report'
    ],
    ['that is no form', () => ask(`POST ${SUBMIT}`, 'x')]
  ])('refuses a report %s', async (_, send, why = '') => {
    await create()
    expect((await send()).status).toBe(403)
    expect(core.info).toHaveBeenLastCalledWith(
      expect.stringMatching(
        `^The proxy refused POST "/web/api/ce/submit": .*${why}`
      )
    )
    expect(seen).toHaveLength(1)
  })
})
