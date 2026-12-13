import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterEach,
  vi
} from 'vitest'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import * as openpgp from 'openpgp'
import { windows } from '../__fixtures__/platform.js'

const downloadTool = vi.fn<(url: string) => Promise<string>>()
const extractZip =
  vi.fn<(file: string, destination?: string) => Promise<string>>()
vi.doMock('@actions/tool-cache', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@actions/tool-cache')>()),
  downloadTool,
  extractZip
}))
// The key servers, asked through the HTTP client.
const keyServer = vi.fn<(url: string) => Promise<[number, string]>>()
const clients: unknown[][] = []
vi.doMock('@actions/http-client', () => ({
  HttpClient: class {
    constructor(...options: unknown[]) {
      clients.push(options)
    }

    async get(url: string): Promise<object> {
      const [statusCode, body] = await keyServer(url)
      return { message: { statusCode }, readBody: async () => body }
    }
  }
}))
// The waits between tries, skipped.
const sleep = vi.fn<(delay: number) => Promise<void>>()
vi.doMock('node:timers/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:timers/promises')>()),
  setTimeout: sleep
}))
const { HTTPError } = await import('@actions/tool-cache')
const warning = vi.fn<(message: string) => void>()
const info = vi.fn<(message: string) => void>()
vi.doMock('@actions/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@actions/core')>()),
  warning,
  info
}))

const {
  DEFAULT_VERSION,
  TESTED_VERSIONS,
  installScanner,
  keptZip,
  scannerSuffix,
  scannerVersion,
  scannerZip,
  unpackScanner
} = await import('../src/scanner.js')

describe('scannerSuffix', () => {
  it('picks the build with a bundled Java runtime where one exists', () => {
    expect(scannerSuffix('linux', 'x64')).toBe('-linux-x64')
    expect(scannerSuffix('linux', 'arm64')).toBe('-linux-aarch64')
    expect(scannerSuffix('darwin', 'x64')).toBe('-macosx-x64')
    expect(scannerSuffix('darwin', 'arm64')).toBe('-macosx-aarch64')
    expect(scannerSuffix('win32', 'x64')).toBe('-windows-x64')
  })

  it('falls back to the plain build elsewhere', () => {
    expect(scannerSuffix('linux', 'ppc64')).toBe('')
  })
})

describe('scannerVersion', () => {
  it('runs the newest tested version unless told otherwise', () => {
    expect(scannerVersion('')).toBe(DEFAULT_VERSION)
    expect(TESTED_VERSIONS.at(-1)).toBe(DEFAULT_VERSION)
    expect(scannerVersion('8.0.1.6346')).toBe('8.0.1.6346')
    expect(scannerVersion('10.11.12.16571')).toBe('10.11.12.16571')
  })

  it.each([
    '8.2.0',
    'latest',
    '8.2.0.6438/../x',
    ' 8.2.0.6438',
    '8.2.0.6438\n'
  ])('refuses %j', (input) => {
    expect(() => scannerVersion(input)).toThrow(
      'scanner-version must be a full scanner CLI version'
    )
  })
})

// SonarSource's servers, played by a key of the test's own: the key sources answer with its public
// key, the downloads with the zip and its signature.
describe('scannerZip', () => {
  const KEY_SOURCES = [
    'binaries.sonarsource.com',
    'keys.openpgp.org',
    'keyserver.ubuntu.com'
  ]
  const zip = Buffer.from('the scanner')
  let key: openpgp.PrivateKey
  let fingerprint: string
  let root: string
  let served: Buffer
  let signature: string
  let keyAnswer: string
  const saved = { ...process.env }

  const sign = async (content: Buffer): Promise<string> =>
    openpgp.sign({
      message: await openpgp.createMessage({ binary: content }),
      signingKeys: key,
      detached: true
    })

  beforeAll(async () => {
    ;({ privateKey: key } = await openpgp.generateKey({
      userIDs: [{ name: 'Test' }],
      subkeys: [{ sign: true }],
      format: 'object'
    }))
    fingerprint = key.getFingerprint()
  })

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'scanner-'))
    process.env.RUNNER_TOOL_CACHE = join(root, 'cache')
    served = zip
    signature = await sign(zip)
    keyAnswer = key.toPublic().armor()
    keyServer.mockImplementation(async (url) => {
      if (!KEY_SOURCES.includes(new URL(url).hostname))
        throw new Error(`Unexpected key server ${url}`)
      return [200, keyAnswer]
    })
    let downloads = 0
    downloadTool.mockImplementation(async (url) => {
      const file = join(root, `download-${String(++downloads)}`)
      if (url.endsWith('.zip.asc')) writeFileSync(file, signature)
      else if (url.endsWith('.zip')) writeFileSync(file, served)
      else throw new Error(`Unexpected download ${url}`)
      return file
    })
  })

  afterEach(() => {
    process.env = { ...saved }
    rmSync(root, { recursive: true, force: true })
  })

  const zipDownloads = (): number =>
    downloadTool.mock.calls.filter(([url]) => url.endsWith('.zip')).length

  it('downloads, checks and keeps the zip, then uses the kept copy', async () => {
    expect(await scannerZip('1.0', 'cli', fingerprint)).toEqual(zip)
    expect(readFileSync(keptZip('1.0', 'cli'))).toEqual(zip)
    expect(zipDownloads()).toBe(1)
    downloadTool.mockClear()

    expect(await scannerZip('1.0', 'cli', fingerprint)).toEqual(zip)
    expect(zipDownloads()).toBe(0)
  })

  it('keeps the zip in the runner tool cache, by version and name', () => {
    expect(keptZip('1.0', 'cli')).toBe(
      join(root, 'cache', 'sonar-fork-analysis', '1.0', 'cli.zip')
    )
  })

  it('uses a kept copy the size of a real zip', async () => {
    served = Buffer.alloc(1024 * 1024)
    signature = await sign(served)
    await scannerZip('1.0', 'cli', fingerprint)
    downloadTool.mockClear()

    expect(await scannerZip('1.0', 'cli', fingerprint)).toEqual(served)
    expect(zipDownloads()).toBe(0)
  })

  it('removes its downloads once read', async () => {
    await scannerZip('1.0', 'cli', fingerprint)
    expect(existsSync(join(root, 'download-1'))).toBe(false)
    expect(existsSync(join(root, 'download-2'))).toBe(false)
  })

  it('removes its partial copy when keeping the zip fails', async () => {
    const kept = keptZip('1.0', 'cli')
    // A directory that isn't empty: renaming the copy onto it fails.
    mkdirSync(join(kept, 'x'), { recursive: true })

    expect(await scannerZip('1.0', 'cli', fingerprint)).toEqual(zip)
    expect(existsSync(`${kept}.${String(process.pid)}.part`)).toBe(false)
  })

  it('gives up on a key source after 30 seconds without an answer', () => {
    expect(clients).toEqual([
      ['sonar-fork-analysis', undefined, { socketTimeout: 30_000 }]
    ])
  })

  it('downloads again over a kept copy that fails the check', async () => {
    mkdirSync(dirname(keptZip('1.0', 'cli')), { recursive: true })
    writeFileSync(keptZip('1.0', 'cli'), 'tampered')

    expect(await scannerZip('1.0', 'cli', fingerprint)).toEqual(zip)
    expect(zipDownloads()).toBe(1)
    expect(readFileSync(keptZip('1.0', 'cli'))).toEqual(zip)
  })

  it('refuses a download its signature does not cover, and keeps nothing', async () => {
    served = Buffer.from('not the scanner')

    await expect(scannerZip('1.0', 'cli', fingerprint)).rejects.toThrow(
      "cli doesn't match its signature"
    )
    expect(existsSync(keptZip('1.0', 'cli'))).toBe(false)
  })

  it('refuses key servers answering with another key', async () => {
    keyAnswer = (
      await openpgp.generateKey({
        userIDs: [{ name: 'Other' }],
        format: 'object'
      })
    ).privateKey
      .toPublic()
      .armor()

    await expect(scannerZip('1.0', 'cli', fingerprint)).rejects.toThrow(
      "Could not get SonarSource's key"
    )
    expect(zipDownloads()).toBe(0)
    expect(keyServer).toHaveBeenCalledTimes(3)
    expect(warning).toHaveBeenCalledTimes(3)
    expect(warning).toHaveBeenCalledWith(
      expect.stringMatching(
        /^keys\.openpgp\.org didn't give SonarSource's key: Expected the key \w+, got \w+\. Going on without its copy\.$/
      )
    )
  })

  it('names the key sources it got the key from', async () => {
    await scannerZip('1.0', 'cli', fingerprint)

    expect(info).toHaveBeenCalledWith(
      "Got SonarSource's key from binaries.sonarsource.com, keys.openpgp.org and keyserver.ubuntu.com"
    )
    expect(warning).not.toHaveBeenCalled()
  })

  it('asks a failing source again, and warns once with every failed try', async () => {
    const answer = keyServer.getMockImplementation()
    let tries = 0
    keyServer.mockImplementation(async (url) => {
      if (new URL(url).hostname === 'keyserver.ubuntu.com' && ++tries < 3)
        return [503, 'Service Unavailable']
      return answer?.(url) ?? [500, '']
    })

    expect(await scannerZip('1.0', 'cli', fingerprint)).toEqual(zip)
    expect(warning.mock.calls).toEqual([
      [
        "keyserver.ubuntu.com gave SonarSource's key on try 3, after: HTTP 503; HTTP 503."
      ]
    ])
    expect(sleep).toHaveBeenCalledTimes(2)
    expect(sleep.mock.calls.flat()).toSatisfy((delays: number[]) =>
      delays.every((delay) => delay >= 1_000 && delay <= 3_000)
    )
    expect(info).toHaveBeenCalledWith(
      "Got SonarSource's key from binaries.sonarsource.com, keys.openpgp.org and keyserver.ubuntu.com"
    )
  })

  it.each([408, 429, 500])('asks again after HTTP %i', async (status) => {
    const answer = keyServer.getMockImplementation()
    let tries = 0
    keyServer.mockImplementation(async (url) =>
      ++tries === 1 ? [status, ''] : (answer?.(url) ?? [500, ''])
    )

    expect(await scannerZip('1.0', 'cli', fingerprint)).toEqual(zip)
    expect(keyServer).toHaveBeenCalledTimes(4)
  })

  it('asks again when the answer breaks off', async () => {
    const answer = keyServer.getMockImplementation()
    let tries = 0
    keyServer.mockImplementation(async (url) => {
      if (++tries === 1) throw new Error('socket hang up')
      return answer?.(url) ?? [500, '']
    })

    expect(await scannerZip('1.0', 'cli', fingerprint)).toEqual(zip)
    expect(warning).toHaveBeenCalledWith(
      expect.stringContaining('on try 2, after: socket hang up.')
    )
  })

  it('works with one key server down, after three tries', async () => {
    const answer = keyServer.getMockImplementation()
    keyServer.mockImplementation(async (url) => {
      if (new URL(url).hostname === 'keys.openpgp.org')
        throw new Error('Request timeout')
      return answer?.(url) ?? [500, '']
    })

    expect(await scannerZip('1.0', 'cli', fingerprint)).toEqual(zip)
    expect(keyServer).toHaveBeenCalledTimes(5)
    expect(warning.mock.calls).toEqual([
      [
        "keys.openpgp.org didn't give SonarSource's key in 3 tries: Request timeout; Request timeout; Request timeout. Going on without its copy."
      ]
    ])
    expect(info).toHaveBeenCalledWith(
      "Got SonarSource's key from binaries.sonarsource.com and keyserver.ubuntu.com"
    )
  })

  it('takes no error page for a key, and asks no more', async () => {
    keyServer.mockResolvedValue([404, keyAnswer])

    await expect(scannerZip('1.0', 'cli', fingerprint)).rejects.toThrow(
      /^Could not get SonarSource's key to check the scanner's signature\. https:\/\/\S+: HTTP 404; https:\/\/\S+: HTTP 404; https:\/\/\S+: HTTP 404$/
    )
    expect(keyServer).toHaveBeenCalledTimes(3)
    expect(warning).toHaveBeenCalledWith(
      "keys.openpgp.org didn't give SonarSource's key: HTTP 404. Going on without its copy."
    )
  })

  it('gives up on a source that stays down, with every failed try', async () => {
    const answer = keyServer.getMockImplementation()
    keyServer.mockImplementation(async (url) =>
      new URL(url).hostname === 'keyserver.ubuntu.com'
        ? [503, '']
        : (answer?.(url) ?? [500, ''])
    )

    expect(await scannerZip('1.0', 'cli', fingerprint)).toEqual(zip)
    expect(warning.mock.calls).toEqual([
      [
        "keyserver.ubuntu.com didn't give SonarSource's key in 3 tries: HTTP 503; HTTP 503; HTTP 503. Going on without its copy."
      ]
    ])
  })

  it('says why each source failed when none gave the key', async () => {
    keyServer.mockImplementation(async (url) => {
      const host = new URL(url).hostname
      if (host === 'keyserver.ubuntu.com') throw new Error('Request timeout')
      return [host === 'keys.openpgp.org' ? 503 : 404, '']
    })

    const error = await scannerZip('1.0', 'cli', fingerprint).catch(
      (error: unknown) => error
    )
    expect(error).toBeInstanceOf(Error)
    const [intro, failures] = (error as Error).message.split('. ')
    expect(intro).toBe(
      "Could not get SonarSource's key to check the scanner's signature"
    )
    expect(failures.split('; ').sort()).toEqual([
      'https://binaries.sonarsource.com/sonarsource-public.key: HTTP 404',
      `https://keys.openpgp.org/vks/v1/by-fingerprint/${fingerprint.toUpperCase()}: HTTP 503`,
      `https://keyserver.ubuntu.com/pks/lookup?op=get&options=mr&search=0x${fingerprint.toUpperCase()}: Request timeout`
    ])
  })

  it('names the sources in order, whichever answers last', async () => {
    const answer = keyServer.getMockImplementation()
    let tries = 0
    keyServer.mockImplementation(async (url) =>
      new URL(url).hostname === 'binaries.sonarsource.com' && ++tries === 1
        ? [503, '']
        : (answer?.(url) ?? [500, ''])
    )

    await scannerZip('1.0', 'cli', fingerprint)
    expect(info).toHaveBeenCalledWith(
      "Got SonarSource's key from binaries.sonarsource.com, keys.openpgp.org and keyserver.ubuntu.com"
    )
  })

  it("checks a release whose subkey only Sonar's own copy has", async () => {
    const lagging = key.toPublic()
    lagging.subkeys = []
    keyServer.mockImplementation(async (url) => [
      200,
      new URL(url).hostname === 'binaries.sonarsource.com'
        ? keyAnswer
        : lagging.armor()
    ])

    expect(await scannerZip('1.0', 'cli', fingerprint)).toEqual(zip)
  })

  it('points at scanner-version when the version does not exist', async () => {
    downloadTool.mockRejectedValue(new HTTPError(404))

    await expect(scannerZip('1.0', 'cli', fingerprint)).rejects.toThrow(
      "cli.zip.asc doesn't exist. Check that scanner-version names a released scanner CLI."
    )
  })

  it('names the download that failed', async () => {
    downloadTool.mockRejectedValue(new HTTPError(503))

    await expect(scannerZip('1.0', 'cli', fingerprint)).rejects.toThrow(
      /^Could not download https:\/\/\S+\/cli\.zip\.asc: Unexpected HTTP response: 503$/
    )
  })

  it.skipIf(windows)(
    'reads and writes through no link where the zip is kept',
    async () => {
      const kept = keptZip('1.0', 'cli')
      mkdirSync(dirname(kept), { recursive: true })
      // Endless to read, and a file elsewhere to write to.
      symlinkSync('/dev/zero', kept)
      const target = join(root, 'target')
      symlinkSync(target, `${kept}.${String(process.pid)}.part`)

      expect(await scannerZip('1.0', 'cli', fingerprint)).toEqual(zip)
      expect(existsSync(target)).toBe(false)
    }
  )

  it("works where the zip can't be kept", async () => {
    writeFileSync(join(root, 'cache'), 'a file, not a directory')

    expect(await scannerZip('1.0', 'cli', fingerprint)).toEqual(zip)
    expect(lstatSync(join(root, 'cache')).isFile()).toBe(true)
  })
})

describe('installScanner', () => {
  beforeEach(() => {
    keyServer.mockRejectedValue(new Error('offline'))
    downloadTool.mockRejectedValue(new Error('offline'))
  })

  it('warns about a version the checks never ran against', async () => {
    await expect(installScanner('9.9.9.1')).rejects.toThrow()
    expect(warning).toHaveBeenCalledWith(
      `sonar-scanner-cli 9.9.9.1 isn't one this action is tested with (${TESTED_VERSIONS.join(', ')}). Its signature is checked, but not how it reads the analysis settings or what it starts.`
    )
  })

  it('downloads the build for the platform, with its signature', async () => {
    await expect(
      installScanner(DEFAULT_VERSION, 'linux', 'x64')
    ).rejects.toThrow()
    expect(downloadTool).toHaveBeenCalledWith(
      `https://binaries.sonarsource.com/Distribution/sonar-scanner-cli/sonar-scanner-cli-${DEFAULT_VERSION}-linux-x64.zip.asc`
    )
    expect(info).not.toHaveBeenCalledWith(
      expect.stringContaining('No scanner with a bundled Java runtime')
    )
  })

  it('says when it falls back to the Java on the runner', async () => {
    await expect(
      installScanner(DEFAULT_VERSION, 'linux', 'ppc64')
    ).rejects.toThrow()
    expect(info).toHaveBeenCalledWith(
      'No scanner with a bundled Java runtime for linux-ppc64, using the Java on the runner'
    )
    expect(downloadTool).toHaveBeenCalledWith(
      `https://binaries.sonarsource.com/Distribution/sonar-scanner-cli/sonar-scanner-cli-${DEFAULT_VERSION}.zip.asc`
    )
  })

  it('runs a tested version without a warning about it', async () => {
    await expect(installScanner(TESTED_VERSIONS[0])).rejects.toThrow()
    expect(warning).not.toHaveBeenCalledWith(
      expect.stringContaining("isn't one this action is tested with")
    )
  })
})

describe('unpackScanner', () => {
  let root: string
  const saved = { ...process.env }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'scanner-'))
    process.env.RUNNER_TEMP = root
  })

  afterEach(() => {
    process.env = { ...saved }
    rmSync(root, { recursive: true, force: true })
  })

  it('unpacks exactly the checked bytes into a directory of its own', async () => {
    let unpacked: Buffer | undefined
    extractZip.mockImplementation(async (file, destination) => {
      expect(file.startsWith(root)).toBe(true)
      expect(file.endsWith('.zip')).toBe(true)
      unpacked = readFileSync(file)
      return destination ?? ''
    })

    const script = await unpackScanner(
      Buffer.from('checked'),
      '8.2.0.6438',
      '-linux-x64',
      'linux'
    )

    expect(unpacked).toEqual(Buffer.from('checked'))
    expect(script.startsWith(root)).toBe(true)
    expect(script).toMatch(
      /sonar-scanner-8\.2\.0\.6438-linux-x64[/\\]bin[/\\]sonar-scanner$/
    )
    expect(
      await unpackScanner(
        Buffer.from('checked'),
        '8.2.0.6438',
        '-windows-x64',
        'win32'
      )
    ).toMatch(/sonar-scanner\.bat$/)
  })
})
