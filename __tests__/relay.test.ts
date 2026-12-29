import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as childProcess from 'node:child_process'
import { spawnSync } from 'node:child_process'
import type * as fs from 'node:fs'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import * as net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { confined } from '../src/sandbox.js'

const linux = process.platform === 'linux'
const RELAY = fileURLToPath(new URL('../src/relay.ts', import.meta.url))
const saved = { argv: process.argv, exitCode: process.exitCode }
let directory: string
let port: number

async function relay(...args: string[]): Promise<unknown> {
  vi.resetModules()
  process.argv = ['node', 'relay', String(port), ...args]
  process.exitCode = undefined
  await import('../src/relay.js')
  return process.exitCode
}

describe.runIf(linux)('the relay', () => {
  let sonar: Server
  let error: ReturnType<typeof vi.spyOn>

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'relay-'))
    error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    sonar = createServer((request, response) => {
      request.on('data', () => undefined)
      request.on('end', () => {
        response.end('x'.repeat(200_000))
      })
    })
    await new Promise<void>((resolve) => {
      sonar.listen(join(directory, 'socket'), resolve)
    })
    // One that is free now.
    const free = net.createServer()
    await new Promise<void>((resolve) => {
      free.listen(0, '127.0.0.1', resolve)
    })
    port = (free.address() as net.AddressInfo).port
    await new Promise((resolve) => free.close(resolve))
  })

  afterEach(() => {
    process.argv = saved.argv
    process.exitCode = saved.exitCode
    sonar.closeAllConnections()
    sonar.close()
    rmSync(directory, { recursive: true, force: true })
    vi.doUnmock('node:net')
    vi.doUnmock('node:fs')
    vi.doUnmock('node:child_process')
    vi.restoreAllMocks()
  })

  it("passes requests on and ends with the program's exit code", async () => {
    const script = `fetch('http://127.0.0.1:${String(port)}', { method: 'POST', body: 'y'.repeat(200000) })
      .then((answer) => answer.text())
      .then((text) => process.exit(text.length === 200000 ? 7 : 1))`
    expect(
      await relay(
        join(directory, 'socket'),
        process.execPath,
        '--input-type=module',
        '-e',
        script
      )
    ).toBe(7)
  })

  it('fails when the program is killed', async () => {
    const socket = join(directory, 'socket')
    expect(await relay(socket, '/bin/sh', '-c', 'kill -9 $$')).toBe(137)
  })

  it('fails when the program does not exist', async () => {
    const socket = join(directory, 'socket')
    expect(await relay(socket, join(directory, 'missing'))).toBe(1)
    expect(error).toHaveBeenCalledWith(expect.stringContaining('ENOENT'))
  })

  describe('checking the sandbox', () => {
    let local: boolean
    let internet: boolean
    let environ: string
    let nested: { status?: number; error?: Error }

    beforeEach(() => {
      local = true
      internet = false
      environ = ''
      nested = { status: 1 }
      vi.doMock('node:net', () => ({
        ...net,
        connect: (options: net.NetConnectOpts & { host: string }) =>
          options.host === '127.0.0.1' && local
            ? net.connect(options)
            : internet
              ? net.connect({ path: join(directory, 'socket') })
              : net.connect({ path: join(directory, 'missing') })
      }))
      vi.doMock('node:fs', async (importOriginal) => ({
        ...(await importOriginal<typeof fs>()),
        readFileSync: (path: string) => {
          expect(path).toBe('/proc/1/environ')
          return Buffer.from(environ)
        }
      }))
      vi.doMock('node:child_process', async (importOriginal) => ({
        ...(await importOriginal<typeof childProcess>()),
        spawnSync: () => nested
      }))
    })

    it('finds nothing wrong with a working one', async () => {
      expect(await relay()).toBeUndefined()
      expect(error).not.toHaveBeenCalled()
    })

    it.each<[string, () => void, string]>([
      ['no local network', () => (local = false), 'local network does not'],
      ['the internet', () => (internet = true), 'internet is within reach'],
      ['an environment', () => (environ = 'A=b'), "own process's environment"],
      [
        'a sandbox in it',
        () => (nested = { status: 0 }),
        'a sandbox of its own'
      ],
      [
        'no way to try',
        () => (nested = { error: new Error('spawnSync ENOENT') }),
        'spawnSync ENOENT'
      ]
    ])('fails with %s', async (_, change, why) => {
      change()
      expect(await relay()).toBe(1)
      expect(error).toHaveBeenCalledWith(expect.stringContaining(why))
    })
  })

  // The real thing, where the machine has Bubblewrap. The fixtures' analyses always check it.
  const works =
    linux &&
    spawnSync(
      '/usr/bin/bwrap',
      ['--unshare-all', '--ro-bind', '/', '/', '/usr/bin/true'],
      { env: {}, timeout: 10_000 }
    ).status === 0

  it.runIf(works)('is the only way out of a real sandbox', () => {
    const temp = join(directory, 'temp')
    const secret = join(directory, 'secret')
    writeFileSync(secret, 'secret')
    mkdirSync(join(directory, 'proxy'))
    const node = realpathSync(process.execPath)
    const run = (...command: string[]): ReturnType<typeof spawnSync> =>
      spawnSync(
        '/usr/bin/bwrap',
        confined({
          temp,
          cwd: temp,
          readOnly: {
            [node]: node,
            [RELAY]: RELAY,
            '/proxy': join(directory, 'proxy')
          },
          environment: {},
          command: [node, RELAY, '9000', ...command]
        }),
        { env: {}, encoding: 'utf8', timeout: 30_000 }
      )

    const checked = run()
    expect(checked.stderr).toBe('')
    expect(checked.status).toBe(0)

    const script = `
      cat ${secret} && exit 10
      echo x >> ${RELAY} && exit 11
      echo x > ${temp}/written || exit 12
      echo x > /tmp/written || exit 13
      env | grep -v -E '^(PATH|PWD|SHLVL|_)=' && exit 14
      exit 42`
    expect(run('/proxy/socket', '/bin/sh', '-c', script).status).toBe(42)
  })
})
