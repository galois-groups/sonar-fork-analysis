// The top-level fields of a protobuf message, enough to check the few that name a project.

// null: of a type that no checked field has. Sonar would skip such a field.
export type Field = { number: number; value: bigint | Buffer | null }

const VARINT = 0
const FIXED_64 = 1
const BYTES = 2
const FIXED_32 = 5

const MAX_TAG = 0xffffffffn
const MAX_INT = 0x7fffffffn

export function readFields(message: Buffer): Field[] {
  const fields: Field[] = []
  let at = 0

  const take = (length: number): Buffer => {
    const bytes = message.subarray(at, at + length)
    if (bytes.length !== length) throw new Error('The message is cut short')
    at += length
    return bytes
  }
  const varint = (): bigint => {
    let value = 0n
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const byte = take(1).readUInt8()
      value |= BigInt(byte & 0x7f) << shift
      if (byte < 0x80) return value
    }
    throw new Error('The message holds a number that never ends')
  }

  while (at < message.length) {
    const tag = varint()
    // Sonar's reader cuts a tag to 32 bits, so it would take this for another field.
    if (tag > MAX_TAG) throw new Error('The message holds an oversized field')
    const number = Number(tag >> 3n)
    switch (Number(tag & 7n)) {
      case VARINT:
        fields.push({ number, value: varint() })
        break
      case FIXED_64:
        take(8)
        fields.push({ number, value: null })
        break
      case BYTES:
        fields.push({ number, value: take(Number(varint())) })
        break
      case FIXED_32:
        take(4)
        fields.push({ number, value: null })
        break
      default:
        throw new Error('The message holds a field of an unknown type')
    }
  }
  return fields
}

// A repeated field is refused: Sonar would take its last value, so no check may settle for another.
export function single(
  fields: Field[],
  number: number
): Field['value'] | undefined {
  const [first, ...others] = fields.filter((field) => field.number === number)
  if (others.length > 0)
    throw new Error(`The message holds field ${String(number)} twice`)
  return first?.value
}

export function text(fields: Field[], number: number): string {
  const value = single(fields, number)
  if (value === undefined) return ''
  if (!Buffer.isBuffer(value))
    throw new Error(`Field ${String(number)} of the message is not a text`)
  return value.toString('utf8')
}

export function integer(fields: Field[], number: number): number {
  const value = single(fields, number)
  if (value === undefined) return 0
  // Sonar's reader cuts these to 32 bits too.
  if (typeof value !== 'bigint' || value > MAX_INT)
    throw new Error(`Field ${String(number)} of the message is not an integer`)
  return Number(value)
}
