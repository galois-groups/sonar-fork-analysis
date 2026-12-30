// Builds the reports a scanner sends, honest or not.
import { writeZip, type ZipEntry } from '../src/zip.js'

export function varint(value: number): Buffer {
  const bytes: number[] = []
  let rest = value
  for (; rest > 0x7f; rest = Math.floor(rest / 128))
    bytes.push((rest % 128) | 0x80)
  return Buffer.from([...bytes, rest])
}

export type Fields = [number, string | number][]

export const message = (fields: Fields): Buffer =>
  Buffer.concat(
    fields.flatMap(([number, value]) =>
      typeof value === 'number'
        ? [varint(number * 8), varint(value)]
        : [
            varint(number * 8 + 2),
            varint(Buffer.byteLength(value)),
            Buffer.from(value)
          ]
    )
  )

// The component at the top, which has the number 0 unless the metadata says otherwise.
export const ROOT: ZipEntry = {
  name: 'component-0.pb',
  content: message([[10, 'key']])
}

export const report = (fields: Fields, others: ZipEntry[] = []): Buffer =>
  writeZip([{ name: 'metadata.pb', content: message(fields) }, ROOT, ...others])
