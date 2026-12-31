// Runs inside the sandbox, as a program of its own: Node may load nothing else there. The scanner
// speaks HTTP to a local port, and this passes it on to the proxy's socket, the only way out.
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { connect, createServer, type Socket } from 'node:net'
import { constants } from 'node:os'

// A public address that always answers. The sandbox has no way there.
const OUTSIDE = '1.1.1.1' // NOSONAR: nothing depends on whose it is

function join(one: Socket, other: Socket): void {
  one.pipe(other)
  // It would end this program. close comes after it.
  one.on('error', () => undefined)
  // Once what it still has to send is out.
  one.on('close', () => {
    other.destroySoon()
  })
}

function listen(
  port: number,
  onConnection?: (incoming: Socket) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    createServer(onConnection)
      .once('error', reject)
      .listen(port, '127.0.0.1', resolve)
  })
}

function connects(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    connect({ host, port, timeout: 2_000 })
      .on('connect', () => {
        resolve(true)
      })
      .on('error', () => {
        resolve(false)
      })
      .on('timeout', () => {
        resolve(false)
      })
  })
}

// Whether the sandbox keeps in what it should. It must fail when a check can't be made.
async function check(port: number): Promise<number> {
  await listen(port)
  if (!(await connects('127.0.0.1', port)))
    throw new Error('the local network does not work')
  if (await connects(OUTSIDE, 443))
    throw new Error('the internet is within reach')
  if (readFileSync('/proc/1/environ').length > 0)
    throw new Error("the sandbox shows its own process's environment")
  const nested = spawnSync('/usr/bin/unshare', ['--user', '/usr/bin/true'], {
    timeout: 10_000
  })
  if (nested.error) throw nested.error
  if (nested.status === 0)
    throw new Error('a program can start a sandbox of its own')
  return 0
}

async function run(
  port: number,
  socket: string,
  program: string,
  args: string[]
): Promise<number> {
  await listen(port, (incoming) => {
    const outgoing = connect(socket)
    join(incoming, outgoing)
    join(outgoing, incoming)
  })
  return new Promise((resolve, reject) => {
    spawn(program, args, { stdio: 'inherit' })
      .on('error', reject)
      .on('exit', (code, signal) => {
        resolve(code ?? 128 + constants.signals[signal as NodeJS.Signals])
      })
  })
}

const [port, socket, program, ...args] = process.argv.slice(2)
let exitCode = 1
try {
  exitCode =
    socket === undefined || program === undefined
      ? await check(Number(port))
      : await run(Number(port), socket, program, args)
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
}
// The server would keep this program running.
process.exit(exitCode)
