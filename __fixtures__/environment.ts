import * as fc from 'fast-check'

// The runner's GITHUB_ variables describe the run executing the tests, its event among them, and a
// developer's SONAR_ ones their own server. Neither may reach the code under test: each test sets the
// ones it needs.
for (const name of Object.keys(process.env))
  if (name.startsWith('GITHUB_') || name.startsWith('SONAR_'))
    Reflect.deleteProperty(process.env, name)

// Stryker picks the tests for each mutant by name, and a property's name holds its seed. With a new
// random seed on every run, no property would ever run against a mutant.
if (process.env.FAST_CHECK_SEED)
  fc.configureGlobal({ seed: Number(process.env.FAST_CHECK_SEED) })
