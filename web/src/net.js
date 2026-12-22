// Every request of this page goes through net() or ethers' request hook below, and both ask
// one switch. If the switch is on and the mixnet is down, requests fail. They never fall back.
import { FetchRequest } from 'ethers';

const KEY = 'halfkey.hide', realFetch = window.fetch.bind(window);
let on = localStorage.getItem(KEY) === '1', tunnel = null;
export const hidden = () => on;

const limit = (work, ms) => Promise.race([work, new Promise((_, no) => setTimeout(no, ms, Error('no answer')))]);
const fresh = () => new Promise(ok => { const r = indexedDB.deleteDatabase('wasm-client-storage-smolmix-wasm'); r.onsuccess = r.onerror = r.onblocked = ok; });
const mix = () => tunnel ??= (async () => {
  const m = await import('@nymproject/mix-fetch');
  // The package keeps one identity in this database for all visits. Deleting it first gives every
  // visit a new identity and entry node, so the node cannot link visits, and a reload never collides
  // with the connection that the previous page left open.
  for (let i = 1; ; i++) {
    await fresh();
    try { await limit(m.setupMixTunnel({ connectTimeoutMs: 60_000 }), 45_000); return m; }
    catch (e) { console.warn('mixnet try', i, e); if (i === 4) throw e; await new Promise(r => setTimeout(r, 3000 * i)); }
  }
})().catch(e => { tunnel = null; throw Error(`The Nym mixnet is not reachable, so nothing was sent. ${e?.message ?? e}`); });

export async function hide(value, say) {
  on = value; localStorage.setItem(KEY, value ? '1' : '0');
  if (!value) return say('Off. This site and the public nodes can see your IP address.');
  say('Connecting to the Nym mixnet…');
  const t = Date.now();
  try { await mix(); if (on) say(`Connected in ${Math.round((Date.now() - t) / 1000)} s. The requests of your swaps now go through the Nym mixnet.`); }
  catch (e) { say(e.message); throw e; }
}

export const net = async (url, init) => on ? (await mix()).mixFetch(new URL(url, location.href).href, init) : realFetch(url, init);

const direct = FetchRequest.createGetUrlFunc();
FetchRequest.registerGetUrl(async (req, signal) => on ? (await mix()).mixGetUrl(req, signal) : direct(req, signal));

// A dependency that calls fetch() on its own must not leak either.
window.fetch = (input, init) => {
  const u = new URL(input?.url ?? input, location.href);
  if (on && !['blob:', 'data:'].includes(u.protocol)) return Promise.reject(Error(`Blocked a direct request to ${u.host}`));
  return realFetch(input, init);
};
