import { describe, expect, it } from 'vitest'
import {
  message,
  report,
  ROOT,
  varint,
  type Fields
} from '../__fixtures__/report.js'
import type { Target } from '../src/api-rules.js'
import { integer, readFields, single, text } from '../src/protobuf.js'
import { checkCharacteristics, checkedReport } from '../src/report-check.js'
import { readZip, writeZip } from '../src/zip.js'

const ID = '0f7c1d1e-1111-4222-8333-444455556666'
const PULL: Target = {
  cloud: true,
  projectKey: 'key',
  organization: 'org',
  revision: 'head',
  pullRequest: '7'
}
const MAIN: Target = {
  cloud: true,
  projectKey: 'key',
  organization: 'org',
  revision: 'head',
  defaultBranch: 'main'
}
const BRANCH: Target = { ...MAIN, branch: 'release' }
const ON_SERVER: Target = {
  ...PULL,
  cloud: false,
  organization: '',
  platformUrl: 'https://api.github.com',
  repository: 'owner/repo'
}

const pull: Fields = [
  [1, 5],
  [2, 'org'],
  [3, 'key'],
  [9, 'any'],
  [10, 3],
  [13, 'head'],
  [14, '7'],
  [19, ID]
]
const main: Fields = [
  [2, 'org'],
  [3, 'key'],
  [10, 1],
  [19, ID]
]
const onServer: Fields = [
  [3, 'key'],
  [10, 2],
  [14, '7']
]

const but = (
  fields: Fields,
  number: number,
  value: string | number
): Fields => [...fields.filter(([other]) => other !== number), [number, value]]

describe('checkedReport', () => {
  it.each<[string, Fields, Target]>([
    ["a pull request's", pull, PULL],
    ["the default branch's", main, MAIN],
    ["the default branch's, with its name", but(main, 9, 'main'), MAIN],
    ["a branch's", but(main, 9, 'release'), BRANCH],
    ["a short-lived branch's", but(but(main, 9, 'release'), 10, 2), BRANCH],
    ["SonarQube Server's", onServer, ON_SERVER]
  ])('passes %s report on with all its files', (_, fields, target) => {
    const others = [
      { name: 'issues-1.pb', content: Buffer.from('issues') },
      { name: 'folder/', content: Buffer.alloc(0) }
    ]
    const zip = checkedReport(report(fields, others), target, ID)
    expect(readZip(zip, 1000)).toEqual([
      { name: 'metadata.pb', content: message(fields) },
      ROOT,
      ...others
    ])
  })

  it.each<[string, Fields, Target]>([
    ['project', but(pull, 3, 'other'), PULL],
    ['organization', but(pull, 2, 'other'), PULL],
    ['analysis', but(pull, 19, 'other'), PULL],
    ['commit', but(pull, 13, 'other'), PULL],
    ['pull request', but(pull, 14, '8'), PULL],
    ['pull request', but(main, 14, '8'), MAIN],
    ['branch type', but(pull, 10, 1), PULL],
    ['branch type', but(main, 10, 3), MAIN],
    ['branch type', but(onServer, 10, 1), ON_SERVER],
    ['branch', but(main, 9, 'other'), MAIN],
    ['branch', main, BRANCH],
    ['branch', but(main, 9, 'main'), BRANCH]
  ])('refuses a report of another %s', (what, fields, target) => {
    expect(() => checkedReport(report(fields), target, ID)).toThrow(
      new RegExp(`^The report's ${what} is `)
    )
  })

  // Sonar's reader cuts these numbers to 32 bits. It would take the other project for this one.
  it('refuses numbers that Sonar would read as others', () => {
    const hidden = Buffer.concat([
      message(pull),
      varint(2 ** 32 + 3 * 8 + 2),
      varint(5),
      Buffer.from('other')
    ])
    const zip = writeZip([{ name: 'metadata.pb', content: hidden }, ROOT])
    expect(() => checkedReport(zip, PULL, ID)).toThrow('an oversized field')
    expect(() =>
      checkedReport(report(but(main, 10, 2 ** 32 + 3)), MAIN, ID)
    ).toThrow('Field 10 of the message is not an integer')
  })

  it('refuses a text that Sonar would skip', () => {
    // As a number of 4 bytes, which is how long the branch's name is.
    const skipped = Buffer.concat([
      message(main),
      varint(9 * 8 + 5),
      Buffer.from('main')
    ])
    const zip = writeZip([{ name: 'metadata.pb', content: skipped }, ROOT])
    expect(() => checkedReport(zip, MAIN, ID)).toThrow(
      'Field 9 of the message is not a text'
    )
  })

  it('checks the project of the component at the top', () => {
    const zip = (name: string, key: string): Buffer =>
      writeZip([
        { name: 'metadata.pb', content: message([...pull, [5, 2]]) },
        ROOT,
        { name, content: message([[10, key]]) }
      ])
    expect(() =>
      checkedReport(zip('component-2.pb', 'key'), PULL, ID)
    ).not.toThrow()
    expect(() =>
      checkedReport(zip('component-2.pb', 'other'), PULL, ID)
    ).toThrow('The report\'s root component is "other"')
    expect(() => checkedReport(zip('component-3.pb', 'key'), PULL, ID)).toThrow(
      'holds no component-2.pb'
    )
  })

  it('refuses a field given twice or as a number', () => {
    expect(() =>
      checkedReport(report([...pull, [3, 'other']]), PULL, ID)
    ).toThrow('field 3 twice')
    expect(() => checkedReport(report(but(pull, 3, 1)), PULL, ID)).toThrow(
      'Field 3 of the message is not a text'
    )
  })

  it('needs the analysis Sonar created, on SonarQube Cloud', () => {
    expect(() => checkedReport(report(pull), PULL, undefined)).toThrow(
      'before its analysis'
    )
    expect(() =>
      checkedReport(report(onServer), ON_SERVER, undefined)
    ).not.toThrow()
  })

  it.each([
    '../x',
    '/x',
    'a//b',
    'a\\..\\b',
    'C:x',
    'a\nb',
    'a\0',
    'METADATA.PB'
  ])('refuses a file named %j', (name) => {
    expect(() =>
      checkedReport(
        report(pull, [{ name, content: Buffer.alloc(0) }]),
        PULL,
        ID
      )
    ).toThrow('The report holds ')
  })

  it('takes names for the same only where a file system could', () => {
    const others = ['ab/', 'ac/', 'ß', 'ss'].map((name) => ({
      name,
      content: Buffer.alloc(0)
    }))
    const zip = checkedReport(report(pull, others), PULL, ID)
    expect(readZip(zip, 1000)).toHaveLength(6)
  })

  it('refuses a report without metadata', () => {
    const zip = writeZip([{ name: 'x/metadata.pb', content: message(pull) }])
    expect(() => checkedReport(zip, PULL, ID)).toThrow('holds no metadata.pb')
  })
})

describe('checkCharacteristics', () => {
  it.each<[string[], Target]>([
    [['pullRequest=7'], PULL],
    [
      [
        'devOpsPlatformUrl=https://api.github.com',
        'devOpsPlatformProjectIdentifier=owner/repo',
        'pullRequest=7'
      ],
      ON_SERVER
    ],
    [[], MAIN],
    [['branch=main', 'branchType=LONG'], MAIN],
    [['branch=release', 'branchType=SHORT'], BRANCH]
  ])('accepts %j', (values, target) => {
    expect(() => {
      checkCharacteristics(values, target)
    }).not.toThrow()
  })

  it.each<[string[], Target, string]>([
    [[], PULL, 'pull request is undefined'],
    [['pullRequest=8'], PULL, 'pull request is "8"'],
    [['pullRequest=7', 'pullRequest=8'], PULL, 'its pullRequest twice'],
    [['pullRequest=7', 'branch=main'], PULL, 'branch is "main"'],
    [['pullRequest=8'], MAIN, 'pull request is "8"'],
    [['branch=other'], MAIN, 'branch is "other"'],
    [[], BRANCH, 'branch is undefined'],
    [['branch=main'], BRANCH, 'branch is "main"'],
    [
      ['pullRequest=7', 'devOpsPlatformUrl=https://other'],
      ON_SERVER,
      'devOpsPlatformUrl is "https://other"'
    ],
    [
      ['pullRequest=7', 'devOpsPlatformProjectIdentifier=owner/other'],
      ON_SERVER,
      'devOpsPlatformProjectIdentifier is "owner/other"'
    ],
    [['other=x'], MAIN, 'names a "other"'],
    [['other'], MAIN, 'names a ""']
  ])('refuses %j', (values, target, why) => {
    expect(() => {
      checkCharacteristics(values, target)
    }).toThrow(why)
  })
})

describe('readFields', () => {
  it('reads every kind of field', () => {
    const bytes = Buffer.from([
      0x08, 0x96, 0x01, 0x11, 1, 2, 3, 4, 5, 6, 7, 8, 0x1d, 1, 2, 3, 4, 0x22, 1,
      0x61
    ])
    const fields = readFields(bytes)
    expect(fields).toEqual([
      { number: 1, value: 150n },
      { number: 2, value: null },
      { number: 3, value: null },
      { number: 4, value: Buffer.from('a') }
    ])
    expect(text(fields, 4)).toBe('a')
    expect(text(fields, 9)).toBe('')
    expect(single(fields, 1)).toBe(150n)
    expect(integer(fields, 1)).toBe(150)
    expect(integer(fields, 9)).toBe(0)
    expect(() => integer(fields, 4)).toThrow('not an integer')
  })

  it('accepts the largest numbers Sonar reads whole', () => {
    const largest = 2 ** 31 - 1
    const fields = readFields(
      Buffer.concat([varint(2 ** 32 - 8), varint(largest)])
    )
    expect(integer(fields, 2 ** 29 - 1)).toBe(largest)
  })

  it.each([
    ['a cut text', [0x22, 5, 0x61], 'cut short'],
    ['a cut number', [0x08, 0x80], 'cut short'],
    [
      'an endless number',
      [0x08, ...Array<number>(10).fill(0x80), 0],
      'never ends'
    ],
    ['a group', [0x0b], 'unknown type']
  ])('refuses %s', (_, bytes, why) => {
    expect(() => readFields(Buffer.from(bytes))).toThrow(why)
  })
})
