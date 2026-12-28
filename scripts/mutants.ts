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

const keyInFile = (mutant: Survivor): string => mutant.file + key(mutant)

// Each known survivor accounts for one mutant with the same id. Returns what's left of both.
function unmatched(
  mutants: Survivor[],
  known: Survivor[],
  id: (mutant: Survivor) => string
): { mutants: Survivor[]; known: Survivor[] } {
  const left = Map.groupBy(known, id)
  return {
    mutants: mutants.filter((mutant) => !left.get(id(mutant))?.shift()),
    known: [...left.values()].flat()
  }
}

// Matched by what they change rather than by line, since code added above a survivor moves it. Within
// the same file first, so a second copy counts as new in the file that gained it. The rest may have
// moved to another file.
export function newSurvivors(baseline: Report, current: Report): Survivor[] {
  const rest = unmatched(survivors(current), survivors(baseline), keyInFile)
  return unmatched(rest.mutants, rest.known, key).mutants
}

// The other lines of the file where the same change survives and that aren't reported themselves: any
// of them may be the new one.
export function otherLines(
  report: Report,
  mutant: Survivor,
  reported: Survivor[]
): number[] {
  const linesIn = (mutants: Survivor[]): Set<number> =>
    new Set(
      mutants
        .filter((other) => keyInFile(other) === keyInFile(mutant))
        .map((other) => other.line)
    )
  const known = linesIn(reported)
  return [...linesIn(survivors(report))].filter((line) => !known.has(line))
}
