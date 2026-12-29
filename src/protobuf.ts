// The top-level fields of a protobuf message, enough to check the few that name a project.

export type Field = { number: number; value: bigint | Buffer }

const VARINT = 0
const FIXED_64 = 1
const BYTES = 2
const FIXED_32 = 5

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
    const number = Number(tag >> 3n)
    switch (Number(tag & 7n)) {
      case VARINT:
        fields.push({ number, value: varint() })
        break
      case FIXED_64:
        fields.push({ number, value: take(8) })
        break
      case BYTES:
        fields.push({ number, value: take(Number(varint())) })
        break
      case FIXED_32:
        fields.push({ number, value: take(4) })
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
): bigint | Buffer | undefined {
  const [first, ...others] = fields.filter((field) => field.number === number)
  if (others.length > 0)
    throw new Error(`The message holds field ${String(number)} twice`)
  return first?.value
}

export function text(fields: Field[], number: number): string {
  const value = single(fields, number) ?? Buffer.alloc(0)
  if (typeof value === 'bigint')
    throw new Error(`Field ${String(number)} of the message is not a text`)
  return value.toString('utf8')
}
