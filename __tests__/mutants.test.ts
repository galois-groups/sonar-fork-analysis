import { describe, expect, it } from 'vitest'
import {
  newSurvivors,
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

  it('reports nothing once a test kills the survivor', () => {
    expect(
      newSurvivors(
        known,
        report(source, [{ line: 1, column: 11, length: 4, status: 'Killed' }])
      )
    ).toEqual([])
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
