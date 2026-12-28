import { describe, expect, it } from 'vitest'
import {
  newSurvivors,
  otherLines,
  parseReport,
  survivors,
  type Report
} from '../scripts/mutants.js'

type Mutant = {
  line: number
  column: number
  length: number
  status: string
  mutator?: string
  replacement?: string
}

function report(source: string, mutants: Mutant[]): Report {
  return {
    files: {
      'src/a.ts': {
        source,
        mutants: mutants.map((mutant) => ({
          mutatorName: mutant.mutator ?? 'BooleanLiteral',
          replacement: mutant.replacement ?? 'false',
          status: mutant.status,
          location: {
            start: { line: mutant.line, column: mutant.column },
            end: { line: mutant.line, column: mutant.column + mutant.length }
          }
        }))
      }
    }
  }
}

const source = 'const a = true\nconst b = true\n'

describe('survivors', () => {
  it('lists the mutants no test killed, with the code they changed', () => {
    expect(
      survivors(
        report(source, [
          { line: 1, column: 11, length: 4, status: 'Survived' },
          { line: 2, column: 11, length: 4, status: 'NoCoverage' },
          { line: 2, column: 11, length: 4, status: 'Killed' },
          { line: 2, column: 11, length: 4, status: 'Timeout' },
          { line: 2, column: 11, length: 4, status: 'Ignored' }
        ])
      )
    ).toEqual([
      {
        file: 'src/a.ts',
        line: 1,
        mutator: 'BooleanLiteral',
        original: 'true',
        replacement: 'false'
      },
      {
        file: 'src/a.ts',
        line: 2,
        mutator: 'BooleanLiteral',
        original: 'true',
        replacement: 'false'
      }
    ])
  })

  it('takes the code of a mutant across lines', () => {
    const [mutant] = survivors({
      files: {
        'src/a.ts': {
          source: 'if (a &&\n  b) {}\n',
          mutants: [
            {
              mutatorName: 'ConditionalExpression',
              replacement: 'true',
              status: 'Survived',
              location: {
                start: { line: 1, column: 5 },
                end: { line: 2, column: 4 }
              }
            }
          ]
        }
      }
    })
    expect(mutant.original).toBe('a &&\n  b')
  })
})

describe('newSurvivors', () => {
  const known = report(source, [
    { line: 1, column: 11, length: 4, status: 'Survived' }
  ])

  it('knows a survivor that code added above it moved', () => {
    const moved = report(`// new\n${source}`, [
      { line: 2, column: 11, length: 4, status: 'Survived' }
    ])
    expect(newSurvivors(known, moved)).toEqual([])
  })

  it('reports a second copy of a known survivor', () => {
    const twice = report(source, [
      { line: 1, column: 11, length: 4, status: 'Survived' },
      { line: 2, column: 11, length: 4, status: 'Survived' }
    ])
    expect(newSurvivors(known, twice)).toEqual([
      expect.objectContaining({ line: 2 })
    ])
  })

  it('reports a survivor with another mutator or replacement', () => {
    expect(
      newSurvivors(
        known,
        report(source, [
          {
            line: 1,
            column: 11,
            length: 4,
            status: 'Survived',
            replacement: 'null'
          }
        ])
      )
    ).toEqual([expect.objectContaining({ replacement: 'null' })])
  })

  it('knows a survivor that moved to another file', () => {
    const moved: Report = {
      files: { 'src/b.ts': known.files['src/a.ts'] }
    }
    expect(newSurvivors(known, moved)).toEqual([])
  })

  it('reports a copy of a known survivor in another file', () => {
    const copied: Report = {
      files: { ...known.files, 'src/b.ts': known.files['src/a.ts'] }
    }
    expect(newSurvivors(known, copied)).toEqual([
      expect.objectContaining({ file: 'src/b.ts' })
    ])
  })

  it('reports a second copy in the file that gained it', () => {
    const survivor = { line: 1, column: 11, length: 4, status: 'Survived' }
    const one = known.files['src/a.ts']
    const two = report(source, [survivor, { ...survivor, line: 2 }]).files[
      'src/a.ts'
    ]
    const files = { 'src/a.ts': one, 'src/b.ts': one }
    expect(
      newSurvivors({ files }, { files: { ...files, 'src/a.ts': two } })
    ).toEqual([expect.objectContaining({ file: 'src/a.ts', line: 2 })])
  })

  it('knows only as many moved survivors as there were', () => {
    const file = known.files['src/a.ts']
    expect(
      newSurvivors(known, { files: { 'src/b.ts': file, 'src/c.ts': file } })
    ).toEqual([expect.objectContaining({ file: 'src/c.ts' })])
  })

  it('reports nothing once a test kills the survivor', () => {
    expect(
      newSurvivors(
        known,
        report(source, [{ line: 1, column: 11, length: 4, status: 'Killed' }])
      )
    ).toEqual([])
  })
})

describe('otherLines', () => {
  it('gives the other lines of the file where the same change survives', () => {
    const copy = { column: 11, length: 4, status: 'Survived' }
    const current = report('const a = true\n'.repeat(5), [
      { ...copy, line: 1 },
      { ...copy, line: 2 },
      { ...copy, line: 2 },
      { ...copy, line: 3, status: 'Killed' },
      { ...copy, line: 4, replacement: 'null' },
      { ...copy, line: 5 }
    ])
    current.files['src/b.ts'] = report(source, [{ ...copy, line: 2 }]).files[
      'src/a.ts'
    ]
    const mutants = survivors(current)
    const linesFor = (index: number, reported: number[]): number[] =>
      otherLines(
        current,
        mutants[index],
        reported.map((i) => mutants[i])
      )
    expect(linesFor(0, [0])).toEqual([2, 5])
    expect(linesFor(0, [0, 4])).toEqual([2])
    expect(linesFor(3, [3])).toEqual([])
  })
})

describe('parseReport', () => {
  it('refuses JSON that is not a Stryker report', () => {
    expect(() => parseReport('{"schemaVersion":"1"}')).toThrow(
      /Not a Stryker report/
    )
    expect(() => parseReport('null')).toThrow(/Not a Stryker report/)
  })
})
