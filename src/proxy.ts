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
import { readFields, single, text } from './protobuf.js'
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

// Fields of Sonar's answers in protobuf.
const TASK = 1
const TASK_ANALYSIS = 7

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

// What Sonar's engine sends. Another header could change what a request means to Sonar or to a server
// in front of it.
const TO_SONAR = new Set([
  'accept',
  'accept-encoding',
  'content-encoding',
  'content-type',
  'user-agent'
])

class Refused extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

export function plainHeaders(
  headers: IncomingHttpHeaders
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).flatMap(([name, value]) =>
      value === undefined || HOP.has(name) || CREDENTIALS.has(name)
        ? []
        : [[name, String(value)]]
    )
  )
}

const sonarHeaders = (headers: IncomingHttpHeaders): Record<string, string> =>
  Object.fromEntries(
    Object.entries(plainHeaders(headers)).filter(([name]) => TO_SONAR.has(name))
  )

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

export async function read(stream: Readable, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > limit) throw new Refused(413, 'its body is too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

// The analysis a report became, by Sonar's answer about its task. The rest of the answer can repeat
// what the scanner wrote.
function analysisOf(answer: Buffer, type = ''): string | undefined {
  try {
    if (type.includes('json')) {
      const { task } = JSON.parse(answer.toString('utf8')) as {
        task: { analysisId?: unknown }
      }
      return typeof task.analysisId === 'string' ? task.analysisId : undefined
    }
    const task = single(readFields(answer), TASK)
    return Buffer.isBuffer(task)
      ? text(readFields(task), TASK_ANALYSIS)
      : undefined
  } catch {
    // No answer the scanner could read either.
    return undefined
  }
}

// The names of the addresses in Sonar's answers, by how the scanner uses them.
const FILE_NAMES = {
  GET: new Set(['downloadUrl', 'url']),
  PUT: new Set(['uploadUrl'])
}
type FileMethod = keyof typeof FILE_NAMES

const REDIRECTS = new Set([301, 302, 303, 307, 308])

function movedTo(answer: IncomingMessage, from: URL): URL | undefined {
  const location = answer.headers.location
  if (!REDIRECTS.has(statusOf(answer)) || location === undefined)
    return undefined
  // Frees the connection.
  answer.resume()
  return new URL(location, from)
}

// Only a request, which has the same type, has none.
const statusOf = (answer: IncomingMessage): number =>
  answer.statusCode as number

// What the scanner may send for one analysis.
const ONCE = new Set<Write>(['create', 'upload', 'report'])

// Their answers can name downloads on other servers, which the sandbox can't reach.
const NAMES_FILES = new Set([
  'web api/plugins/installed',
  'api analysis/engine',
  'api analysis/jres',
  'api analysis/sensor-cache/prepare-read'
])

export class Proxy {
  private readonly server: Server
  private readonly known: Known = {}
  // Addresses Sonar gave for files, by the random name the scanner gets instead. It may read a
  // download as often as it likes, and send one file to an upload.
  private readonly files = new Map<string, { url: URL; method: FileMethod }>()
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
    // Only an answer, which has the same type, has neither.
    const { method, url } = request as { method: string; url: string }
    const [path, ...query] = url.split('?') as [string, ...string[]]
    try {
      await this.handle(method, path, query.join('?'), request, response)
    } catch (error) {
      const refused = error instanceof Refused
      const why = error instanceof Error ? error.message : String(error)
      // Without the query: values can be long, and the reason names the one that matters.
      this.log(
        `The proxy ${refused ? 'refused' : 'could not pass on'} ${method} ${JSON.stringify(path)}: ${why}`
      )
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
    address: string,
    search: string,
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    const [, area, ...segments] = address.split('/')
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
    if ('answer' in verdict) {
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify(verdict.answer))
      return
    }
    if (verdict.pass === 'unknown')
      this.log(`The proxy passed on a new request: ${method} ${path}`)

    const url = new URL(`${place.base}/${place.path}`)
    url.search = query.toString()
    if (verdict.pass === 'write')
      return this.write(
        verdict.kind,
        method,
        place.path,
        url,
        request,
        response
      )
    if (place.path === 'api/ce/task')
      return this.task(method, url, request, response)
    const names =
      verdict.pass === 'unknown' ||
      NAMES_FILES.has(`${place.area} ${place.path}`)
    await this.relay(place.area, names, method, url, request, response)
  }

  private place(
    area: string | undefined,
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
      const next = movedTo(answer, url)
      if (!next) return answer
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
    const headers = sonarHeaders(request.headers)
    if (area === 'cdn')
      return this.pass(await send(method, url, headers), response)
    if (namesFiles) headers['accept-encoding'] = 'identity'
    const answer = await this.fetch(method, url, headers)
    if (namesFiles && answer.headers['content-type']?.includes('json'))
      this.reply(
        answer,
        this.withOwnFiles(await read(answer, MAX_JSON), 'GET'),
        response
      )
    else await this.pass(answer, response)
  }

  private async task(
    method: string,
    url: URL,
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    const headers = sonarHeaders(request.headers)
    headers['accept-encoding'] = 'identity'
    const answer = await this.fetch(method, url, headers)
    const bytes = await read(answer, MAX_JSON)
    this.known.taskAnalysisId = analysisOf(
      bytes,
      answer.headers['content-type']
    )
    this.reply(answer, bytes, response)
  }

  // The same answer with addresses of this proxy, which the sandbox can reach.
  private withOwnFiles(json: Buffer, method: FileMethod): Buffer {
    const before = this.files.size
    try {
      const body: unknown = JSON.parse(
        json.toString('utf8'),
        (name, value: unknown) => {
          if (!FILE_NAMES[method].has(name)) return value
          const url = URL.parse(String(value))
          if (url?.protocol !== 'https:') return value
          const id = randomUUID()
          this.files.set(id, { url, method })
          return `${PROXY.files}/${id}`
        }
      )
      return this.files.size > before ? Buffer.from(JSON.stringify(body)) : json
    } catch {
      // No answer the scanner could read either.
      return json
    }
  }

  // These servers are not Sonar's own, so they never get the token.
  private async file(
    method: string,
    id: string,
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    const file = this.files.get(id)
    if (file?.method !== method)
      throw new Refused(404, 'it is no file that Sonar named')
    const headers = plainHeaders(request.headers)
    if (method === 'PUT') {
      this.files.delete(id)
      const body = await read(request, MAX_REPORT)
      return this.pass(await send(method, file.url, headers, body), response)
    }
    let { url } = file
    for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
      const answer = await send(method, url, headers)
      const next = movedTo(answer, url)
      if (!next) return this.pass(answer, response)
      if (next.protocol !== 'https:') break
      url = next
    }
    throw new Error('the download redirected to an address it may not use')
  }

  private async write(
    kind: Write,
    method: string,
    path: string,
    url: URL,
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    const headers = sonarHeaders(request.headers)
    const body =
      kind === 'report'
        ? await this.report(url, request, headers)
        : await this.json(kind, path, request, headers)
    // Only now that the body is here: another request could have come in while it arrived.
    if (this.done.has(kind))
      throw new Refused(403, 'this analysis already sent one')
    if (ONCE.has(kind)) this.done.add(kind)
    headers['accept-encoding'] = 'identity'
    let sent = false
    try {
      const answer = await this.fetch(method, url, headers, body)
      const bytes = await read(answer, MAX_JSON)
      sent = statusOf(answer) < 300
      if (sent) this.learn(kind, bytes)
      this.reply(
        answer,
        kind === 'upload' ? this.withOwnFiles(bytes, 'PUT') : bytes,
        response
      )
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
    const encoding = headers['content-encoding']
    const packed = encoding === 'gzip'
    if (!packed && encoding !== undefined)
      throw new Refused(403, 'its body is packed in an unknown way')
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
      const sent = await new Response(new Uint8Array(bytes), {
        headers
      }).formData()
      const zip = sent.get('report')
      if ([...sent.keys()].length !== 1 || !(zip instanceof File))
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
      headers['content-type'] = rebuilt.headers.get('content-type') as string
      // What was read and written again was not packed.
      delete headers['content-encoding']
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
      .writeHead(statusOf(answer), {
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
    response.writeHead(statusOf(answer), {
      ...plainHeaders(answer.headers),
      ...(length === undefined ? {} : { 'content-length': length })
    })
    await pipeline(answer, response)
  }
}
