// Key work and proofs run here so the page stays responsive.
import init, * as core from '../pkg/halfkey.js';
const ready = init({ module_or_path: new URL('./halfkey_bg.wasm', self.location.href) });
self.onmessage = async ({ data: { id, fn, args } }) => {
  try { await ready; const r = core[fn](...args); self.postMessage({ id, ok: r ? JSON.parse(r) : null }); }
  catch (e) { self.postMessage({ id, error: e.message ?? String(e) }); }
};
