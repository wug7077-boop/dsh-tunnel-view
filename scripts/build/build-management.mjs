import { build } from 'esbuild'

await build({
  entryPoints: {
    'data-sources': 'frontend/src/admin/domains/data-sources/entry.tsx',
    'device-simulator': 'frontend/src/admin/domains/device-simulator/entry.tsx',
    'device-linkage': 'frontend/src/admin/domains/device-linkage/entry.tsx',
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
