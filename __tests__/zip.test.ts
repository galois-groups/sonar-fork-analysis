import { test } from '@fast-check/vitest'
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import * as fc from 'fast-check'
import { readZip, writeZip } from '../src/zip.js'

const LIMIT = 1_000_000

// An entry as Java's ZipOutputStream writes it: its sizes come after the content.
function described(
  name: string,
  content: string,
  { signature = true, sum = crc32(content), flags = 0x808 } = {}
): Buffer {
  const packed = deflateRawSync(content)
  const head = Buffer.alloc(30)
  head.writeUInt32LE(0x04034b50, 0)
  head.writeUInt16LE(20, 4)
  head.writeUInt16LE(flags, 6)
  head.writeUInt16LE(8, 8)
  head.writeUInt16LE(Buffer.byteLength(name), 26)
  const tail = Buffer.alloc(16)
  tail.writeUInt32LE(0x08074b50, 0)
  tail.writeUInt32LE(sum, 4)
  tail.writeUInt32LE(packed.length, 8)
  tail.writeUInt32LE(Buffer.byteLength(content), 12)
  return Buffer.concat([
    head,
    Buffer.from(name),
    packed,
    signature ? tail : tail.subarray(4)
  ])
}

function stored(name: string, content: string): Buffer {
  const head = Buffer.alloc(30)
  head.writeUInt32LE(0x04034b50, 0)
  head.writeUInt32LE(crc32(content), 14)
  head.writeUInt32LE(content.length, 18)
  head.writeUInt32LE(content.length, 22)
  head.writeUInt16LE(name.length, 26)
  return Buffer.concat([head, Buffer.from(name), Buffer.from(content)])
}

const END = Buffer.concat([Buffer.from([0x50, 0x4b, 5, 6]), Buffer.alloc(18)])

describe('readZip and writeZip', () => {
  test.prop([
    fc.array(
      fc.record({
        name: fc.string({ minLength: 1, unit: 'grapheme' }),
        content: fc.uint8Array().map((bytes) => Buffer.from(bytes))
      }),
      { minLength: 1 }
    )
  ])('read back what they wrote', (entries) => {
    expect(readZip(writeZip(entries), LIMIT)).toEqual(entries)
  })

  it.each([true, false])(
    'reads sizes that come after the content (signature: %s)',
    (signature) => {
      const zip = Buffer.concat([
        described('a', 'one', { signature }),
        described('b/c', 'two', { signature }),
        END
      ])
      expect(readZip(zip, LIMIT)).toEqual([
        { name: 'a', content: Buffer.from('one') },
        { name: 'b/c', content: Buffer.from('two') }
      ])
    }
  )

  it('reads an entry that is not compressed', () => {
    expect(readZip(Buffer.concat([stored('a', 'one'), END]), LIMIT)).toEqual([
      { name: 'a', content: Buffer.from('one') }
    ])
  })

  it('reads an entry the list at the end leaves out', () => {
    const hidden = described('hidden', 'x')
    const names = readZip(
      Buffer.concat([hidden, writeZip([{ name: 'a', content: hidden }])]),
      LIMIT
    ).map(({ name }) => name)
    expect(names).toEqual(['hidden', 'a'])
  })

  it.each([
    ['nothing', Buffer.alloc(0), 'something other than its entries'],
    ['no entries', END, 'something other than its entries'],
    [
      'bytes between its entries',
      Buffer.concat([described('a', 'x'), Buffer.from('????'), END]),
      'something other than its entries'
    ],
    [
      'only a piece of a list',
      described('a', 'x'),
      'something other than its entries'
    ],
    [
      'a wrong checksum',
      Buffer.concat([described('a', 'x', { sum: 1 }), END]),
      'a damaged entry'
    ],
    [
      'an encrypted entry',
      Buffer.concat([described('a', 'x', { flags: 0x809 }), END]),
      'is encrypted'
    ],
    ['a cut entry', stored('a', 'one').subarray(0, -1), 'is cut short']
  ])('refuses a file with %s', (_, zip, why) => {
    expect(() => readZip(zip, LIMIT)).toThrow(why)
  })

  it('refuses an entry packed in another way, or stored without its size', () => {
    const other = stored('a', 'one')
    other.writeUInt16LE(12, 8)
    const sizeless = stored('a', 'one')
    sizeless.writeUInt16LE(8, 6)
    for (const zip of [other, sizeless])
      expect(() => readZip(Buffer.concat([zip, END]), LIMIT)).toThrow(
        'packed in an unknown way'
      )
  })

  it('refuses an entry whose compressed size is not the real one', () => {
    const zip = writeZip([{ name: 'a', content: Buffer.from('one') }])
    zip.writeUInt32LE(1, 18)
    expect(() => readZip(zip, LIMIT)).toThrow('another size than it says')
  })

  it('stops at the limit, over all entries together', () => {
    const content = Buffer.alloc(600)
    const one = writeZip([{ name: 'a', content }])
    const two = writeZip([
      { name: 'a', content },
      { name: 'b', content }
    ])
    expect(readZip(one, 1000)).toHaveLength(1)
    expect(() => readZip(two, 1000)).toThrow()
    expect(() =>
      readZip(
        Buffer.concat([
          stored('a', 'x'.repeat(600)),
          stored('b', 'y'.repeat(600)),
          END
        ]),
        1000
      )
    ).toThrow('too large')
  })

  // Python checks the list at the end, which readZip ignores.
  it.runIf(process.platform === 'linux')(
    'writes files other programs read, with more entries than the plain format counts',
    () => {
      const directory = mkdtempSync(join(tmpdir(), 'zip-'))
      const list = (count: number): string => {
        const path = join(directory, `${String(count)}.zip`)
        writeFileSync(
          path,
          writeZip(
            Array.from({ length: count }, (_, index) => ({
              name: `é${String(index)}`,
              content: Buffer.from(String(index))
            }))
          )
        )
        return execFileSync(
          'python3',
          [
            '-I',
            '-c',
            'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1]); print(z.testzip(), len(z.namelist()), z.namelist()[-1], z.read(z.namelist()[-1]))',
            path
          ],
          { encoding: 'utf8', timeout: 60_000 }
        ).trim()
      }
      try {
        expect(list(3)).toBe("None 3 é2 b'2'")
        expect(list(65_535)).toBe("None 65535 é65534 b'65534'")
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    },
    60_000
  )
})
