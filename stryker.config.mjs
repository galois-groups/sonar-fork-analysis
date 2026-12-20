// On GitHub, Vitest adds a reporter that writes a job summary after every test run. Stryker runs the
// tests once per group of mutants, so the summary would get thousands of reports. Stryker's workers
// inherit this process's environment.
delete process.env.GITHUB_ACTIONS

export default {
  testRunner: 'vitest',
  // Stryker's default pool is threads, where process.chdir throws.
  vitest: { pool: 'forks' },
  // Drops mutants that wouldn't compile, which would otherwise run as JavaScript and could survive.
  checkers: ['typescript'],
  // Reuses the results in reports/stryker-incremental.json for mutants whose code and tests are
  // unchanged. CI takes that file from main.
  incremental: true,
  // Stryker copies the project without reading .gitignore. Build output, such as the links in a Python
  // .venv, would break the copy.
  ignorePatterns: [
    'dist',
    'coverage',
    '.github/lint/.venv',
    'fixtures/**/build',
    'fixtures/**/target',
    'fixtures/**/.gradle',
    'fixtures/**/node',
    'fixtures/**/.venv',
    'fixtures/**/.pytest_cache',
    'fixtures/**/__pycache__',
    'fixtures/**/.coverage',
    'fixtures/**/coverage.xml',
    'fixtures/**/test-results.xml',
    'fixtures/**/.bundle',
    'fixtures/**/vendor'
  ],
  reporters: ['progress-append-only', 'clear-text', 'html'],
  // Only the score per file: the comparison step lists the new survivors.
  clearTextReporter: { reportMutants: false, reportTests: false },
  // Static mutants change code that runs when a module loads, such as the allowed setting patterns.
  // Each one reruns every test, which makes them most of a full run's time. They're kept on purpose.
  warnings: { slow: false },
  // A floor for when there are no results from main to compare with. Otherwise the comparison
  // catches each new survivor, so the floor stays a little below the score.
  thresholds: { break: 90 }
}
