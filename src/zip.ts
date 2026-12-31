import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib'

export type ZipEntry = { name: string; content: Buffer }

const LOCAL = 0x04034b50
const DESCRIPTOR = 0x08074b50
const CENTRAL = 0x02014b50
const CENTRAL_64 = 0x06064b50
const LOCATOR_64 = 0x07064b50
const END = 0x06054b50

const ENCRYPTED = 1
const DESCRIPTOR_FOLLOWS = 8
const UTF8 = 0x800
const STORED = 0
const DEFLATED = 8

const MAX_16 = 0xffff

const broken = (why: string): Error => new Error(`The ZIP file ${why}`)

function inflate(
  bytes: Buffer,
  limit: number
): { content: Buffer; length: number } {
  // The types leave out what info does here: the result comes with the engine, which counts its input.
  const { buffer, engine } = inflateRawSync(bytes, {
    info: true,
    maxOutputLength: limit
  }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } }
  return { content: buffer, length: engine.bytesWritten }
}

const signatureAt = (zip: Buffer, at: number): number | undefined =>
  at + 4 <= zip.length ? zip.readUInt32LE(at) : undefined

function unpack(
  zip: Buffer,
  start: number,
  packing: { method: number; described: boolean; compressed: number },
  limit: number
): { content: Buffer; end: number } {
  const { method, described, compressed } = packing
  if (method === DEFLATED) {
    const { content, length } = inflate(zip.subarray(start), limit)
    return { content, end: start + length }
  }
  if (method !== STORED || described)
    throw broken('has an entry packed in an unknown way')
  const end = start + compressed
  const content = zip.subarray(start, end)
  if (content.length !== compressed) throw broken('is cut short')
  if (compressed > limit) throw broken('is too large')
  return { content, end }
}

function readEntry(
  zip: Buffer,
  at: number,
  limit: number
): { entry: ZipEntry; end: number } {
  const flags = zip.readUInt16LE(at + 6)
  if (flags & ENCRYPTED) throw broken('is encrypted')
  const described = (flags & DESCRIPTOR_FOLLOWS) !== 0
  const compressed = zip.readUInt32LE(at + 18)
  const nameEnd = at + 30 + zip.readUInt16LE(at + 26)
  const start = nameEnd + zip.readUInt16LE(at + 28)
  const { content, end } = unpack(
    zip,
    start,
    { method: zip.readUInt16LE(at + 8), described, compressed },
    limit
  )
  if (!described && end !== start + compressed)
    throw broken('has an entry of another size than it says')
  // The signature before a descriptor is optional.
  const descriptor = signatureAt(zip, end) === DESCRIPTOR ? end + 4 : end
  if (zip.readUInt32LE(described ? descriptor : at + 14) !== crc32(content))
    throw broken('has a damaged entry')
  return {
    entry: { name: zip.toString('utf8', at + 30, nameEnd), content },
    end: described ? descriptor + 12 : end
  }
}

// Reads the entries one after the other, the way Sonar's server does. The list at the end of the file
// can leave out an entry that the server would still unpack, so nothing here relies on it.
export function readZip(zip: Buffer, limit: number): ZipEntry[] {
  const entries: ZipEntry[] = []
  let at = 0
  let left = limit
  while (signatureAt(zip, at) === LOCAL) {
    const { entry, end } = readEntry(zip, at, left)
    entries.push(entry)
    left -= entry.content.length
    at = end
  }
  const next = signatureAt(zip, at)
  if (entries.length === 0 || (next !== CENTRAL && next !== END))
    throw broken('holds something other than its entries')
  return entries
}

function header(
  signature: number,
  entry: { name: Buffer; sum: number; packed: Buffer; size: number },
  offset?: number
): Buffer {
  const central = offset !== undefined
  const out = Buffer.alloc(central ? 46 : 30)
  let at = out.writeUInt32LE(signature, 0)
  if (central) at = out.writeUInt16LE(45, at)
  at = out.writeUInt16LE(20, at)
  at = out.writeUInt16LE(UTF8, at)
  at = out.writeUInt16LE(DEFLATED, at)
  at = out.writeUInt16LE(0, at)
  // 1 January 1980, the earliest date the format can hold.
  at = out.writeUInt16LE(0x21, at)
  at = out.writeUInt32LE(entry.sum, at)
  at = out.writeUInt32LE(entry.packed.length, at)
  at = out.writeUInt32LE(entry.size, at)
  out.writeUInt16LE(entry.name.length, at)
  if (central) out.writeUInt32LE(offset, 42)
  return out
}

export function writeZip(entries: ZipEntry[]): Buffer {
  const parts: Buffer[] = []
  const list: Buffer[] = []
  let offset = 0
  for (const { name, content } of entries) {
    const entry = {
      name: Buffer.from(name),
      sum: crc32(content),
      packed: deflateRawSync(content),
      size: content.length
    }
    const local = header(LOCAL, entry)
    parts.push(local, entry.name, entry.packed)
    list.push(header(CENTRAL, entry, offset), entry.name)
    offset += local.length + entry.name.length + entry.packed.length
  }
  const directory = Buffer.concat(list)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(END, 0)
  const count = Math.min(entries.length, MAX_16)
  end.writeUInt16LE(count, 8)
  end.writeUInt16LE(count, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  // A project of some ten thousand files has more entries than the plain format can count.
  if (entries.length >= MAX_16)
    list.push(end64(entries.length, directory.length, offset))
  return Buffer.concat([...parts, ...list, end])
}

function end64(count: number, size: number, offset: number): Buffer {
  const out = Buffer.alloc(76)
  out.writeUInt32LE(CENTRAL_64, 0)
  out.writeBigUInt64LE(44n, 4)
  out.writeUInt16LE(45, 12)
  out.writeUInt16LE(45, 14)
  out.writeBigUInt64LE(BigInt(count), 24)
  out.writeBigUInt64LE(BigInt(count), 32)
  out.writeBigUInt64LE(BigInt(size), 40)
  out.writeBigUInt64LE(BigInt(offset), 48)
  out.writeUInt32LE(LOCATOR_64, 56)
  out.writeBigUInt64LE(BigInt(offset + size), 64)
  out.writeUInt32LE(1, 72)
  return out
}
