import { build } from 'esbuild'; import fs from 'node:fs'; import zlib from 'node:zlib';
fs.rmSync('dist', { recursive: true, force: true }); fs.mkdirSync('dist');
await build({ entryPoints: ['src/app.js', 'src/worker.js'], bundle: true, splitting: true, chunkNames: '[name]-[hash]', format: 'esm', minify: true, target: 'es2022', outdir: 'dist', define: { 'process.env.NODE_ENV': '"production"', global: 'globalThis' }, logLevel: 'warning' });
for (const f of ['index.html', 'style.css', 'icon.svg']) fs.copyFileSync('src/' + f, 'dist/' + f);
fs.copyFileSync('pkg/halfkey_bg.wasm', 'dist/halfkey_bg.wasm');
for (const f of fs.readdirSync('dist')) { const b = fs.readFileSync('dist/' + f); fs.writeFileSync(`dist/${f}.gz`, zlib.gzipSync(b, { level: 9 })); console.log(f, b.length, fs.statSync(`dist/${f}.gz`).size); }
