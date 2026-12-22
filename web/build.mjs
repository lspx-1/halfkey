// File names carry a hash of their content, because CDNs may cache scripts for hours.
import { build } from 'esbuild'; import crypto from 'node:crypto'; import fs from 'node:fs'; import path from 'node:path'; import zlib from 'node:zlib';
fs.rmSync('dist', { recursive: true, force: true }); fs.mkdirSync('dist');
const copy = (from, name) => { const b = fs.readFileSync(from), [n, e] = name.split('.'), out = `${n}-${crypto.createHash('sha256').update(b).digest('hex').slice(0, 8)}.${e}`; fs.writeFileSync('dist/' + out, b); return out; };
const bundle = async (entry, define) => {
  const r = await build({ entryPoints: ['src/' + entry], bundle: true, splitting: true, format: 'esm', minify: true, target: 'es2022', outdir: 'dist', entryNames: '[name]-[hash]', chunkNames: '[name]-[hash]', metafile: true, define: { 'process.env.NODE_ENV': '"production"', global: 'globalThis', ...define }, logLevel: 'warning' });
  return path.basename(Object.entries(r.metafile.outputs).find(([f, o]) => o.entryPoint === 'src/' + entry && f.endsWith('.js'))[0]);
};
const wasm = copy('pkg/halfkey_bg.wasm', 'halfkey.wasm');
const worker = await bundle('worker.js', { WASM: JSON.stringify(wasm) });
const app = await bundle('app.js', { WORKER: JSON.stringify(worker) });
const style = copy('src/style.css', 'style.css');
fs.copyFileSync('src/icon.svg', 'dist/icon.svg'); fs.copyFileSync('src/icon-light.svg', 'dist/icon-light.svg'); for (const f of fs.readdirSync('src/fonts')) fs.copyFileSync('src/fonts/' + f, 'dist/' + f);
fs.writeFileSync('dist/index.html', fs.readFileSync('src/index.html', 'utf8').replace('src="app.js"', `src="${app}"`).replace('href="style.css"', `href="${style}"`));
for (const f of fs.readdirSync('dist')) {
  if (/^app-.*\.css$/.test(f)) { fs.rmSync('dist/' + f); continue; } // styles of the adapter's own dialog, not used
  if (/\.woff2$/.test(f)) continue; // already compressed
  const b = fs.readFileSync('dist/' + f); fs.writeFileSync(`dist/${f}.gz`, zlib.gzipSync(b, { level: 9 })); console.log(f, b.length, fs.statSync(`dist/${f}.gz`).size);
}
