import { build } from 'esbuild'

await build({
  entryPoints: ['frontend/src/admin/vegetation-editor.tsx'],
  outfile: 'dist/web/vegetation-editor.js',
  bundle: true,
  minify: true,
  format: 'iife',
  target: 'es2022',
  jsx: 'automatic',
  alias: { legacy: './frontend/src/admin/domains/seedthree', '@shared': './frontend/src/shared' },
  define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env.DEV': 'false' },
})

await build({
  entryPoints: ['web/vegetation-preview.js'],
  outfile: 'dist/web/vegetation-preview.js',
  bundle: true,
  minify: true,
  format: 'esm',
  target: 'es2022',
  plugins: [{
    name: 'shared-three',
    setup(build) {
      build.onResolve({ filter: /^three(\/core)?$/ }, args => ({ path: args.path, external: true }))
    },
  }],
})
