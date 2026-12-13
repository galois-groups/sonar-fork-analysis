// The mutants a Stryker report has left alive, and those alive in one report but not in another.

type Position = { line: number; column: number }

type ReportMutant = {
  mutatorName: string
  replacement?: string
  status: string
  location: { start: Position; end: Position }
}

export type Report = {
  files: Record<string, { source: string; mutants: ReportMutant[] }>
}

export type Survivor = {
  file: string
  line: number
  mutator: string
  // The code the mutant changed, and what it put there.
  original: string
  replacement: string
}

// NoCoverage: no test even runs the code. Ignored mutants carry a disable comment with its reason.
const ALIVE = new Set(['Survived', 'NoCoverage'])

export function parseReport(text: string): Report {
  const report: unknown = JSON.parse(text)
  if (
    typeof report !== 'object' ||
    report === null ||
    !('files' in report) ||
    typeof report.files !== 'object' ||
    report.files === null
  )
    throw new Error('Not a Stryker report: it has no files')
  return report as Report
}

// Stryker counts lines and columns from 1.
function slice(lines: string[], start: Position, end: Position): string {
  if (start.line === end.line)
    return (lines[start.line - 1] ?? '').slice(start.column - 1, end.column - 1)
  return [
    (lines[start.line - 1] ?? '').slice(start.column - 1),
    ...lines.slice(start.line, end.line - 1),
    (lines[end.line - 1] ?? '').slice(0, end.column - 1)
  ].join('\n')
}

export function survivors(report: Report): Survivor[] {
  return Object.entries(report.files).flatMap(([file, { source, mutants }]) => {
    const lines = source.split('\n')
    return mutants
      .filter((mutant) => ALIVE.has(mutant.status))
      .map((mutant) => ({
        file,
        line: mutant.location.start.line,
        mutator: mutant.mutatorName,
        original: slice(lines, mutant.location.start, mutant.location.end),
        replacement: mutant.replacement ?? ''
      }))
  })
}

const key = (mutant: Survivor): string =>
  JSON.stringify([mutant.mutator, mutant.original, mutant.replacement])

// Matched by what they change rather than by file and line, since code added above a survivor or
// moved to another file takes it along. Each known survivor accounts for one in the new report: a
// second copy of the same code is new.
export function newSurvivors(baseline: Report, current: Report): Survivor[] {
  const known = new Map<string, number>()
  for (const mutant of survivors(baseline))
    known.set(key(mutant), (known.get(key(mutant)) ?? 0) + 1)
  return survivors(current).filter((mutant) => {
    const left = known.get(key(mutant)) ?? 0
    if (left === 0) return true
    known.set(key(mutant), left - 1)
    return false
  })
}
