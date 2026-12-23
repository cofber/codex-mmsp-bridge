import { build } from 'esbuild';
await build({
  entryPoints: ['vendor/mmsp-bridge/src/bridge-server.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  outfile: 'dist/bridge.cjs',
  logLevel: 'info',
});
