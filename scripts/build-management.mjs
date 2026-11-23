import { build } from 'esbuild'

await build({
  entryPoints: {
    management: 'frontend/src/admin/management.tsx',
    'environment-editor': 'frontend/src/admin/domains/environment-presets/editor.tsx',
  },
  bundle: true,
  minify: true,
  format: 'esm',
  target: 'es2022',
  jsx: 'automatic',
  outdir: 'dist/web',
  alias: { '@shared': './frontend/src/shared', '@admin': './frontend/src/admin' },
  define: { 'import.meta.env.VITE_API_BASE': JSON.stringify('/twin/api') },
})
