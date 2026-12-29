import * as core from '@actions/core'
import { HttpClient } from '@actions/http-client'
import { randomUUID } from 'node:crypto'
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse
} from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { gunzipSync, gzipSync } from 'node:zlib'
import {
  checkedJson,
  judge,
  type Area,
  type Known,
  type Target,
  type Write
} from './api-rules.js'
import { readFields, text } from './protobuf.js'
import { checkCharacteristics, checkedReport } from './report-check.js'

// Stands between the sandboxed scanner and Sonar. It holds the token, which the scanner never sees,
// and passes on only the requests this analysis needs.

export type Upstream = {
  // The server's address and that of its newer API, without a slash at the end.
  host: string
  api: string
  // Only SonarQube Cloud has one.
  cdn?: string | undefined
}

// The sandbox has a network of its own, so nothing else can hold the port there.
export const PROXY_PORT = 9000
const ADDRESS = `http://127.0.0.1:${String(PROXY_PORT)}`
export const PROXY = {
  web: `${ADDRESS}/web`,
  api: `${ADDRESS}/api`,
  cdn: `${ADDRESS}/cdn`,
  files: `${ADDRESS}/files`
}

const MAX_JSON = 64 * 1024 * 1024
const MAX_REPORT = 2 ** 31
// Sonar can take minutes to receive a large report.
const TIMEOUT = 10 * 60_000
const MAX_REDIRECTS = 5
// Hostile code could fill the log.
const MAX_LOGGED = 100
const MAX_LINE = 500

// Headers between two neighbours, not for the server behind the proxy.
const HOP = new Set([
  'connection',
  'content-length',
  'expect',
  'host',
  'http2-settings',
  'keep-alive',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade'
])
const CREDENTIALS = new Set([
  'authorization',
  'cookie',
  'proxy-authorization',
  'set-cookie'
])

class Refused extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

function plainHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).flatMap(([name, value]) =>
      value === undefined || HOP.has(name) || CREDENTIALS.has(name)
        ? []
        : [[name, String(value)]]
    )
  )
}

async function send(
  method: string,
  url: URL,
  headers: Record<string, string>,
  body?: Buffer
): Promise<IncomingMessage> {
  // One client per request, as in http.ts. It reads the runner's proxy settings.
  const client = new HttpClient('sonar-fork-analysis', undefined, {
    allowRedirects: false,
    socketTimeout: TIMEOUT
  })
  const answer = await client.request(
    method,
    url.href,
    body ? Readable.from([body]) : null,
    body ? { ...headers, 'content-length': String(body.length) } : headers
  )
  return answer.message
}

async function read(stream: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > limit) throw new Refused(413, 'its body is too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

const REDIRECTS = new Set([301, 302, 303, 307, 308])

// Their answers can name downloads on other servers, which the sandbox can't reach.
const NAMES_FILES = new Set([
  'web api/plugins/installed',
  'api analysis/engine',
  'api analysis/jres',
  'api analysis/sensor-cache/prepare-read'
])

export class Proxy {
  private readonly server: Server
  private readonly known: Known = { taskAnswer: '' }
  // Addresses Sonar gave for downloads, by the random name the scanner gets instead.
  private readonly files = new Map<string, URL>()
  private readonly done = new Set<Write>()
  private logged = 0

  constructor(
    private readonly upstream: Upstream,
    private readonly target: Target,
    private readonly token: string
  ) {
    this.server = createServer((request, response) => {
      void this.answer(request, response)
    })
    // The default would cut off a large report.
    this.server.requestTimeout = 0
  }

  async listen(socket: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(socket, resolve)
    })
  }

  async close(): Promise<void> {
    this.server.closeAllConnections()
    await new Promise<void>((resolve) => {
      this.server.close(() => {
        resolve()
      })
    })
  }

  private log(line: string): void {
    this.logged++
    if (this.logged <= MAX_LOGGED)
      core.info(line.replaceAll(/\p{Cc}/gu, ' ').slice(0, MAX_LINE))
    if (this.logged === MAX_LOGGED)
      core.info('The proxy logs no further requests.')
  }

  private async answer(
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    const method = request.method ?? ''
    // Without the query: values can be long, and the reason names the one that matters.
    const path = (request.url ?? '').split('?')[0] ?? ''
    try {
      await this.handle(method, request, response)
    } catch (error) {
      const refused = error instanceof Refused
      const why = error instanceof Error ? error.message : String(error)
      this.log(
        `The proxy ${refused ? 'refused' : 'could not pass on'} ${method} ${JSON.stringify(path)}: ${why}`
      )
      // The scanner reads the answer only after it has sent everything.
      request.resume()
      if (response.headersSent) response.destroy()
      else
        response
          .writeHead(refused ? error.status : 502, {
            'content-type': 'application/json'
          })
          .end(JSON.stringify({ errors: [{ msg: `Refused: ${why}` }] }))
    }
  }

  private async handle(
    method: string,
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    const [address = '', ...rest] = (request.url ?? '').split('?')
    const search = rest.join('?')
    const [root, area = '', ...segments] = address.split('/')
    // Such as a full address, which an HTTP proxy would follow.
    if (root !== '') throw new Refused(404, 'it is no address of Sonar')
    const path = segments.join('/')
    if (area === 'files') return this.file(method, path, request, response)
    const place = this.place(area, path)
    if (!place) throw new Refused(404, 'it is no address of Sonar')

    const query = new URLSearchParams(search)
    const verdict = judge(
      { method, area: place.area, path: place.path, query },
      this.target,
      this.known
    )
    if ('refuse' in verdict) throw new Refused(verdict.refuse, verdict.why)
    if (verdict.pass === 'unknown')
      this.log(`The proxy passed on a new request: ${method} ${path}`)

    const url = new URL(`${place.base}/${place.path}`)
    url.search = query.toString()
    if (verdict.pass === 'write')
      return this.write(verdict.kind, place.path, url, request, response)
    if (method === 'GET' && place.path === 'api/ce/task')
      return this.task(url, request, response)
    const names =
      verdict.pass === 'unknown' ||
      NAMES_FILES.has(`${place.area} ${place.path}`)
    await this.relay(place.area, names, method, url, request, response)
  }

  private place(
    area: string,
    path: string
  ): { area: Area; path: string; base: string } | undefined {
    const { host, api, cdn } = this.upstream
    // SonarQube Server has its newer API under its own address.
    if (area === 'web' && path.startsWith('api/v2/'))
      return { area: 'api', path: path.slice('api/v2/'.length), base: api }
    if (area === 'web') return { area, path, base: host }
    if (area === 'api') return { area, path, base: api }
    if (area === 'cdn' && cdn !== undefined) return { area, path, base: cdn }
    return undefined
  }

  // Follows Sonar's redirects here, since the sandbox can reach nothing else. The token goes only to
  // Sonar's own address.
  private async fetch(
    method: string,
    first: URL,
    headers: Record<string, string>,
    body?: Buffer
  ): Promise<IncomingMessage> {
    let url = first
    let trusted = true
    for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
      const answer = await send(
        method,
        url,
        trusted ? this.authorized(headers) : { accept: '*/*' },
        body
      )
      const location = answer.headers.location
      if (!REDIRECTS.has(answer.statusCode ?? 0) || location === undefined)
        return answer
      answer.resume()
      const next = new URL(location, url)
      // The same request at the same server, such as from HTTP to HTTPS.
      trusted =
        trusted &&
        next.hostname === url.hostname &&
        next.pathname === url.pathname &&
        next.search === url.search &&
        (next.protocol === 'https:' || next.origin === url.origin)
      if (!trusted && (body !== undefined || next.protocol !== 'https:'))
        throw new Error('Sonar redirected it to another address')
      url = next
    }
    throw new Error('Sonar redirected it too many times')
  }

  private authorized(headers: Record<string, string>): Record<string, string> {
    return { ...headers, authorization: `Bearer ${this.token}` }
  }

  private async relay(
    area: Area,
    namesFiles: boolean,
    method: string,
    url: URL,
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    const headers = plainHeaders(request.headers)
    if (area === 'cdn')
      return this.pass(await send(method, url, headers), response)
    if (namesFiles) headers['accept-encoding'] = 'identity'
    const answer = await this.fetch(method, url, headers)
    if (namesFiles && (answer.headers['content-type'] ?? '').includes('json'))
      this.reply(
        answer,
        this.withOwnFiles(await read(answer, MAX_JSON)),
        response
      )
    else await this.pass(answer, response)
  }

  private async task(
    url: URL,
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    const headers = plainHeaders(request.headers)
    headers['accept-encoding'] = 'identity'
    const answer = await this.fetch('GET', url, headers)
    const bytes = await read(answer, MAX_JSON)
    this.known.taskAnswer = bytes.toString('latin1')
    this.reply(answer, bytes, response)
  }

  private withOwnFiles(json: Buffer): Buffer {
    const before = this.files.size
    let body: unknown
    try {
      body = JSON.parse(json.toString('utf8'), (name, value: unknown) => {
        const url =
          (name === 'downloadUrl' || name === 'url') &&
          typeof value === 'string'
            ? URL.parse(value)
            : null
        if (url?.protocol !== 'https:') return value
        const id = randomUUID()
        this.files.set(id, url)
        return `${PROXY.files}/${id}`
      })
    } catch {
      // No answer the scanner could read either.
      return json
    }
    return this.files.size > before ? Buffer.from(JSON.stringify(body)) : json
  }

  private async file(
    method: string,
    id: string,
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    let url = this.files.get(id)
    if (method !== 'GET' || !url)
      throw new Refused(404, 'it is no download that Sonar named')
    for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
      const answer = await send(method, url, plainHeaders(request.headers))
      const location = answer.headers.location
      if (!REDIRECTS.has(answer.statusCode ?? 0) || location === undefined)
        return this.pass(answer, response)
      answer.resume()
      url = new URL(location, url)
      if (url.protocol !== 'https:') break
    }
    throw new Error('the download redirected to an address it may not use')
  }

  private async write(
    kind: Write,
    path: string,
    url: URL,
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    const once = kind === 'create' || kind === 'report'
    if (once && this.done.has(kind))
      throw new Refused(403, 'this analysis already sent one')
    const headers = plainHeaders(request.headers)
    const body =
      kind === 'report'
        ? await this.report(url, request, headers)
        : await this.json(kind, path, request, headers)
    if (once) this.done.add(kind)
    headers['accept-encoding'] = 'identity'
    let sent = false
    try {
      const answer = await this.fetch(request.method ?? '', url, headers, body)
      const bytes = await read(answer, MAX_JSON)
      sent = (answer.statusCode ?? 0) < 300
      if (sent) this.learn(kind, bytes)
      this.reply(answer, bytes, response)
    } finally {
      // The scanner may try again after a failure.
      if (!sent) this.done.delete(kind)
    }
  }

  private async json(
    kind: Write,
    path: string,
    request: IncomingMessage,
    headers: Record<string, string>
  ): Promise<Buffer> {
    const bytes = await read(request, MAX_JSON)
    const packed = headers['content-encoding'] === 'gzip'
    const plain = packed
      ? gunzipSync(bytes, { maxOutputLength: MAX_JSON })
      : bytes
    const checked = checkedJson(
      kind,
      plain.toString('utf8'),
      path,
      this.target,
      this.known
    )
    if ('why' in checked) throw new Refused(403, checked.why)
    const body = Buffer.from(checked.body)
    return packed ? gzipSync(body) : body
  }

  private async report(
    url: URL,
    request: IncomingMessage,
    headers: Record<string, string>
  ): Promise<Buffer> {
    const bytes = await read(request, MAX_REPORT)
    try {
      checkCharacteristics(
        url.searchParams.getAll('characteristic'),
        this.target
      )
      const parts = [
        ...(await new Response(new Uint8Array(bytes), {
          headers: { 'content-type': headers['content-type'] ?? '' }
        }).formData())
      ]
      const [name, zip] = parts[0] ?? []
      if (parts.length !== 1 || name !== 'report' || !(zip instanceof File))
        throw new Error('The upload is not a report')
      const checked = checkedReport(
        Buffer.from(await zip.arrayBuffer()),
        this.target,
        this.known.analysisId
      )
      const form = new FormData()
      form.set(
        'report',
        new File([new Uint8Array(checked)], 'scanner-report.zip', {
          type: 'application/zip'
        })
      )
      const rebuilt = new Response(form)
      headers['content-type'] = rebuilt.headers.get('content-type') ?? ''
      return Buffer.from(await rebuilt.arrayBuffer())
    } catch (error) {
      throw new Refused(403, (error as Error).message)
    }
  }

  private learn(kind: Write, answer: Buffer): void {
    if (kind === 'create') {
      const body = JSON.parse(answer.toString('utf8')) as Record<
        string,
        unknown
      >
      for (const [name, value] of [
        ['analysisId', body.id],
        ['organizationId', body.organizationId],
        ['projectId', body.projectId]
      ] as const)
        if (typeof value === 'string') this.known[name] = value
    }
    if (kind === 'report') this.known.taskId = text(readFields(answer), 1)
  }

  private reply(
    answer: IncomingMessage,
    bytes: Buffer,
    response: ServerResponse
  ): void {
    response
      .writeHead(answer.statusCode ?? 502, {
        ...plainHeaders(answer.headers),
        'content-length': String(bytes.length)
      })
      .end(bytes)
  }

  private async pass(
    answer: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    const length = answer.headers['content-length']
    response.writeHead(answer.statusCode ?? 502, {
      ...plainHeaders(answer.headers),
      ...(length === undefined ? {} : { 'content-length': length })
    })
    await pipeline(answer, response)
  }
}
