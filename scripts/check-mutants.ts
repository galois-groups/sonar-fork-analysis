// Fails when a Stryker report has mutants alive that main's report doesn't: code no test checks.
//
// Usage: node scripts/check-mutants.ts <main's report> <this run's report>

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  newSurvivors,
  otherLines,
  parseReport,
  survivors,
  type Survivor
} from './mutants.ts'

const [baselinePath, currentPath] = process.argv.slice(2)
if (!baselinePath || !currentPath) {
  console.error('Usage: check-mutants.ts <main report> <this run report>')
  process.exit(2)
}

const baseline = parseReport(readFileSync(baselinePath, 'utf8'))
const current = parseReport(readFileSync(currentPath, 'utf8'))
const found = newSurvivors(baseline, current)
console.log(
  `${survivors(current).length} mutants alive, ${found.length} of them new.`
)
if (found.length === 0) process.exit(0)

// GitHub's escaping for a workflow command's properties.
const property = (value: string): string =>
  value
    .replaceAll('%', '%25')
    .replaceAll('\r', '%0D')
    .replaceAll('\n', '%0A')
    .replaceAll(':', '%3A')
    .replaceAll(',', '%2C')

// A mutant can span a whole function.
const shown = (code: string): string =>
  JSON.stringify(code.length > 200 ? `${code.slice(0, 200)}…` : code)

const alsoAt = (mutant: Survivor, before = ''): string => {
  const lines = otherLines(current, mutant, found)
  return lines.length > 0
    ? `${before} The new one may also be line ${lines.join(' or ')}, where the same change survives.`
    : ''
}

// The code comes from the pull request; none of it may pass for a workflow command.
const resume = randomUUID()
console.log(`::stop-commands::${resume}`)
for (const mutant of found)
  console.log(
    `${mutant.file}:${mutant.line} ${mutant.mutator}: ${shown(mutant.original)} -> ${shown(mutant.replacement)}${alsoAt(mutant, '\n ')}`
  )
console.log(`::${resume}::`)
for (const mutant of found)
  console.log(
    `::error file=${property(mutant.file)},line=${mutant.line}::No test fails when ${mutant.mutator} changes this line. Add a test, or a Stryker disable comment saying why none can.${alsoAt(mutant)}`
  )
process.exit(1)
