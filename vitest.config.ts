import { defineConfig } from 'vitest/config'

/**
 * vitest 2.1 / vite 5.4 cannot load `node:sqlite`: vite-node builds its
 * builtin-module set from Node's `module.builtinModules`, which on Node 22
 * does not list the (runtime-available) sqlite module yet. The import then
 * falls through to a file lookup and fails with
 * "Failed to load url sqlite (resolved id: sqlite)".
 *
 * This plugin serves a virtual shim that loads the real builtin through
 * Node's CJS loader (`createRequire`), which has no such list. Remove this
 * plugin once the runner resolves `node:sqlite` natively.
 */
const nodeSqliteShim = {
  name: 'node-sqlite-builtin-shim',
  enforce: 'pre' as const,
  resolveId(id: string) {
    if (id === 'node:sqlite' || id === '\0node:sqlite') {
      return { id: '\0node:sqlite' }
    }
    return null
  },
  load(id: string) {
    if (id === '\0node:sqlite') {
      return [
        '// Virtual module: real node:sqlite loaded via the CJS loader,',
        '// because the ESM runner cannot resolve it yet (see plugin comment).',
        'import { createRequire } from "node:module";',
        'const nodeRequire = createRequire(import.meta.url);',
        'const sqlite = nodeRequire("node:sqlite");',
        'export const DatabaseSync = sqlite.DatabaseSync;',
        'export default sqlite;',
      ].join('\n')
    }
    return null
  },
}

export default defineConfig({
  plugins: [nodeSqliteShim],
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    exclude: ['node_modules', 'lib'],
  },
})
