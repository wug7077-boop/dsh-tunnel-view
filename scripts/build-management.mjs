import { build } from 'esbuild'

await build({
  entryPoints: ['frontend/src/admin/management.tsx'],
  bundle: true,
  minify: true,
  format: 'esm',
  target: 'es2022',
  jsx: 'automatic',
  outfile: 'dist/web/management.js',
  alias: { '@shared': './frontend/src/shared', '@admin': './frontend/src/admin' },
  define: { 'import.meta.env.VITE_API_BASE': JSON.stringify('/twin/api') },
})
