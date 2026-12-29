import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig(({ command }) => ({
  build: {
    ssr: true,
    // The bundled packages' licences require their notices to travel with the code.
    license: { fileName: 'licenses.md' },
    rolldownOptions: {
      // The action's main step and its post step. The post step runs even when the job is cancelled.
      // The relay runs in the sandbox, on its own.
      input: {
        index: 'src/index.ts',
        post: 'src/post.ts',
        relay: 'src/relay.ts'
      },
      // debug's optional require would otherwise run any supports-color Node finds on the runner.
      resolve: { alias: { 'supports-color': false } },
      output: {
        // No package.json tells Node in the sandbox that the relay is a module.
        entryFileNames: ({ name }) =>
          name === 'relay' ? '[name].mjs' : '[name].js',
        chunkFileNames: 'shared.js'
      }
    }
  },
  // Bundle everything. The runner never runs npm install for dist/. Tests keep Node's own loading.
  ssr: command === 'build' ? { noExternal: true } : {},
  test: {
    include: ['__tests__/**/*.test.ts'],
    // The checks against the real scanner download it from Sonar: only test:cli and test:engines run them.
    exclude: process.env.SCANNER_CHECKS
      ? configDefaults.exclude
      : [...configDefaults.exclude, '__tests__/real-{cli,engines}.test.ts'],
    setupFiles: ['__fixtures__/environment.ts'],
    clearMocks: true,
    // Tests that write thousands of files take tens of seconds on Windows.
    testTimeout: 120_000,
    coverage: {
      enabled: true,
      include: ['src/**'],
      reporter: ['text', 'lcov']
    }
  }
}))
