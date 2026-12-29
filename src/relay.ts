// Runs inside the sandbox, as a program of its own: Node may load nothing else there. The scanner
// speaks HTTP to a local port, and this passes it on to the proxy's socket, the only way out.
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { connect, createServer, type Socket } from 'node:net'
import { constants } from 'node:os'

function join(one: Socket, other: Socket): void {
  one.pipe(other)
  one.on('error', () => other.destroy())
  // Once what it still has to send is out.
  one.on('close', () => {
    other.destroySoon()
  })
}

function listen(port: number, socket?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const server = createServer((incoming) => {
      if (socket === undefined) {
        incoming.end()
        return
      }
      const outgoing = connect(socket)
      join(incoming, outgoing)
      join(outgoing, incoming)
    })
    server.once('error', reject)
    // The scanner decides when this ends.
    server.unref()
    server.listen(port, '127.0.0.1', resolve)
  })
}

function connects(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const attempt = connect({ host, port, timeout: 2_000 })
    const done = (connected: boolean) => (): void => {
      attempt.destroy()
      resolve(connected)
    }
    attempt.on('connect', done(true))
    attempt.on('error', done(false))
    attempt.on('timeout', done(false))
  })
}

// Whether the sandbox keeps in what it should. It must fail when a check can't be made.
async function check(port: number): Promise<void> {
  await listen(port)
  if (!(await connects('127.0.0.1', port)))
    throw new Error('the local network does not work')
  // A public address that always answers. The sandbox has no way there.
  if (await connects('1.1.1.1', 443))
    throw new Error('the internet is within reach')
  if (readFileSync('/proc/1/environ').length > 0)
    throw new Error("the sandbox shows its own process's environment")
  const nested = spawnSync('/usr/bin/unshare', ['--user', '/usr/bin/true'], {
    timeout: 10_000
  })
  if (nested.error) throw nested.error
  if (nested.status === 0)
    throw new Error('a program can start a sandbox of its own')
}

async function run(
  port: number,
  socket: string,
  program: string,
  args: string[]
): Promise<number> {
  await listen(port, socket)
  return new Promise((resolve, reject) => {
    spawn(program, args, { stdio: 'inherit' })
      .on('error', reject)
      .on('exit', (code, signal) => {
        resolve(code ?? 128 + constants.signals[signal as NodeJS.Signals])
      })
  })
}

const [port = '', socket, program, ...args] = process.argv.slice(2)
try {
  if (socket === undefined || program === undefined) await check(Number(port))
  else process.exitCode = await run(Number(port), socket, program, args)
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
