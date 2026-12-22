// The desk is the other side of every swap in the demo. It follows the same protocol as any
// counterparty and gets no special rights: it cannot take a user's ZEC without paying the BNB.
import fs from 'node:fs'; import path from 'node:path'; import { execFile } from 'node:child_process';
import { ethers } from 'ethers';

const env = process.env, NET = 'main';
export const CONF = +(env.CONF ?? 3), LIMIT = { min: 50_000, max: +(env.MAX_ZAT ?? 150_000) };
const READY = 45 * 60, REFUND = 3 * 3600, MARGIN = 15 * 60, SPREAD = 0.01, CLAIM_GAS = 130_000n;
const SWAPS = path.join(env.DATA_DIR, 'swaps');
fs.mkdirSync(SWAPS, { recursive: true });
// The desk makes its own wallets on first start. They only ever hold small amounts.
const ZEC_WALLET = env.ZEC_WALLET ?? path.join(env.DATA_DIR, 'zcash-wallet.json'), CACHE = path.join(env.DATA_DIR, 'cache');
fs.mkdirSync(CACHE, { recursive: true });
const zecEnv = { ...env, HALFKEY_CACHE: CACHE };
function deskKey() {
  if (env.DESK_KEY) return env.DESK_KEY;
  const f = path.join(env.DATA_DIR, 'bnb-key.json');
  if (!fs.existsSync(f)) fs.writeFileSync(f, JSON.stringify({ key: ethers.Wallet.createRandom().privateKey }), { mode: 0o600, flag: 'wx' });
  return JSON.parse(fs.readFileSync(f)).key;
}

export const { address: contractAddress, abi } = JSON.parse(fs.readFileSync(new URL('./contract.json', import.meta.url)));
const provider = new ethers.JsonRpcProvider(env.RPC ?? 'https://bsc-dataseed.bnbchain.org', 56, { staticNetwork: true });
const wallet = new ethers.NonceManager(new ethers.Wallet(deskKey(), provider));
export const deskAddress = await wallet.getAddress();
const contract = new ethers.Contract(contractAddress, abi, wallet);
const STATES = ['none', 'open', 'ready', 'claimed', 'refunded'];

const zec = (...a) => new Promise((ok, no) => execFile(env.HALFKEY, [NET, ...a.map(String)], { maxBuffer: 1 << 26, timeout: 180_000, env: a[0] === 'balance' || a[0] === 'send' ? zecEnv : env },
  (e, out, err) => e ? no(Error(err.trim().split('\n').pop() || e.message)) : ok(JSON.parse(out))));
const hello = (role, session, file) => new Promise((ok, no) => execFile(env.HALFKEY, ['hello', role, session, file], { maxBuffer: 1 << 26 },
  (e, out, err) => e ? no(Error(err.trim())) : ok(JSON.parse(out))));

// One thing at a time per wallet, so nonces and notes never collide.
const chain = () => { let last = Promise.resolve(); return f => (last = last.then(f, f)); };
const evm = chain(), zcash = chain(), purse = chain();

const swaps = new Map();
const dirOf = id => path.join(SWAPS, id), F = (s, n) => path.join(dirOf(s.id), n);
const save = s => { fs.writeFileSync(F(s, 'swap.tmp'), JSON.stringify(s, null, 1)); fs.renameSync(F(s, 'swap.tmp'), F(s, 'swap.json')); };
for (const d of fs.readdirSync(SWAPS)) { const f = path.join(SWAPS, d, 'swap.json'); if (fs.existsSync(f)) { const s = JSON.parse(fs.readFileSync(f)); swaps.set(s.id, s); } }
const active = () => [...swaps.values()].filter(s => !s.done);

let price = { value: 0, at: 0 };
export async function rate() {
  if (Date.now() - price.at > 60_000) {
    const get = async p => +(await (await fetch(`https://data-api.binance.vision/api/v3/ticker/price?symbol=${p}`, { signal: AbortSignal.timeout(8000) })).json()).price;
    const v = await get('ZECUSDT') / await get('BNBUSDT');
    if (!(v > 0.01 && v < 100)) throw Error('no price right now');
    price = { value: v, at: Date.now() };
  }
  return price.value;
}
/// BNB in wei for an amount of ZEC. The desk earns the spread in both directions.
export async function quote(direction, zatoshi) {
  const bnb = zatoshi / 1e8 * await rate() * (direction === 'sell' ? 1 - SPREAD : 1 + SPREAD);
  return ethers.parseUnits(bnb.toFixed(9), 18);
}

// Settled once the desk has looked at its own ZEC. Until then it cannot say which directions are open.
let looked; const ready = new Promise(ok => { looked = ok; });
let zecBalance = 0, zecAddress = null;
// ZEC that open swaps still wait for, or that left so recently that the balance may not show it yet.
const promised = () => [...swaps.values()].filter(x => x.direction === 'buy' && (x.zec.fund ? Date.now() - (x.fundAt ?? 0) < 180_000 : !x.done)).reduce((a, x) => a + x.zatoshi + 10_000, 0);
async function liquidity() {
  const free = await provider.getBalance(deskAddress);
  return { bnb: free, zec: zecBalance - promised() };
}
export async function config() {
  await ready;
  const l = await liquidity();
  return { contract: contractAddress, chainId: 56, desk: deskAddress, deskZcash: zecAddress, rate: await rate(), spread: SPREAD, limits: LIMIT, confirmations: CONF, sellOpen: l.bnb > await quote('sell', LIMIT.min) + 10n ** 14n, buyOpen: l.zec >= LIMIT.min + 10_000 };
}

const fail = (m, code = 400) => Object.assign(Error(m), { code });

/// direction "sell": the user sells ZEC for BNB. "buy": the user buys ZEC with BNB.
// Who started a swap that is not paid yet. Only in memory, never on disk. It keeps one visitor from taking every place.
const starters = new Map(), PER_VISITOR = 2;
const unpaid = visitor => {
  for (const [id, x] of starters) { const s = swaps.get(id); if (s?.done || s?.seen?.value || Date.now() - x.at > READY * 1000) starters.delete(id); }
  return [...starters.values()].filter(x => x.visitor === visitor).length;
};
export async function create({ direction, zatoshi, hello: theirs, payout, claimer, funder }, visitor = null) {
  if (!['sell', 'buy'].includes(direction)) throw fail('unknown direction');
  if (!Number.isInteger(zatoshi) || zatoshi < LIMIT.min || zatoshi > LIMIT.max) throw fail('amount is outside the demo limits');
  if (!/^[0-9a-f]{32}$/.test(theirs?.session ?? '')) throw fail('bad session');
  if (JSON.stringify(theirs).length > 120_000) throw fail('message too large');
  if (visitor && unpaid(visitor) >= PER_VISITOR) throw fail('you already have two swaps that are not paid yet. Finish or leave them first, they end after 30 minutes', 429);
  if (active().length >= 16) throw fail('the desk is busy, try again in a few minutes', 503);
  const addr = a => { if (!ethers.isAddress(a) || a === ethers.ZeroAddress) throw fail('bad BNB Chain address'); return ethers.getAddress(a); };
  const id = theirs.session, sell = direction === 'sell', amount = await quote(direction, zatoshi);
  if (swaps.has(id) || fs.existsSync(dirOf(id))) throw fail('session already used');
  const who = sell ? { payout: addr(payout), claimer: addr(claimer) } : { funder: addr(funder) };
  const l = await liquidity();
  if (sell ? l.bnb < amount + 10n ** 14n : l.zec < zatoshi + 10_000) throw fail('the desk is out of funds for this direction', 503);

  const s = { id, direction, zatoshi, tx: {}, zec: {}, created: Date.now() };
  fs.mkdirSync(dirOf(id)); if (visitor) starters.set(id, { visitor, at: Date.now() });
  fs.writeFileSync(F(s, 'theirs.json'), JSON.stringify(theirs));
  s.hello = await hello(sell ? 'buyer' : 'seller', id, F(s, 'private.json'));
  let lock;
  try { lock = await zec('lock', F(s, 'private.json'), F(s, 'theirs.json')); }
  catch (e) { starters.delete(id); fs.rmSync(dirOf(id), { recursive: true }); throw fail(`your key proof was rejected: ${e.message}`); }
  s.birthday = (await zec('info')).height - 1;
  const now = Math.floor(Date.now() / 1000);
  s.shared = lock.address;
  s.terms = {
    funder: sell ? deskAddress : who.funder, payout: sell ? who.payout : deskAddress, token: ethers.ZeroAddress, amount: amount.toString(), relayerFee: '0',
    claimPoint: sell ? lock.theirPoint : lock.myPoint, refundPoint: sell ? lock.myPoint : lock.theirPoint,
    readyBy: now + READY, refundAfter: now + REFUND, salt: BigInt('0x' + id).toString(),
  };
  s.swapId = await contract.idOf(s.terms);
  if (sell) {
    s.claimer = who.claimer;
    await evm(async () => {
      // Gas for the user's own claim. The user signs it, the desk never sees the secret first.
      const gas = (await provider.getFeeData()).gasPrice * CLAIM_GAS * 2n;
      s.tx.gas = (await sent(wallet.sendTransaction({ to: s.claimer, value: gas }))).hash;
      s.tx.open = (await sent(contract.open(s.terms, { value: amount }))).hash;
    });
  }
  swaps.set(id, s); save(s);
  return view(s);
}
async function sent(p) {
  try { const r = await (await p).wait(); if (r.status !== 1) throw Error('transaction failed'); return r; }
  catch (e) { wallet.reset(); throw e; }
}
export const view = s => ({ id: s.id, direction: s.direction, zatoshi: s.zatoshi, hello: s.hello, shared: s.shared, terms: s.terms, swapId: s.swapId, birthday: s.birthday, state: s.state ?? 'none', seen: s.seen ?? null, tx: s.tx, zec: s.zec, done: !!s.done });
export const find = id => { const s = swaps.get(id); if (!s) throw fail('no such swap', 404); return view(s); };

const myFile = s => [F(s, 'private.json'), F(s, 'theirs.json')];
const mySecret = s => '0x' + JSON.parse(fs.readFileSync(F(s, 'private.json'))).secret;
const sweep = async s => (await zcash(async () => zec('sweep', ...myFile(s), s.birthday, ethers.toBeHex(await contract.secretOf(s.swapId), 32).slice(2), (await zec('address', ZEC_WALLET)).address))).txid;

// The desk's wallet spends all of its notes at once, so it can pay once per Zcash block. Payments wait here for their turn.
const TAKEN = /^(Error: )?node refused the transaction|nothing to spend yet|does not cover/, pause = ms => new Promise(r => setTimeout(r, ms));
const pay = (to, zatoshi, wanted = () => true, mark = () => {}) => purse(async () => {
  for (const end = Date.now() + 15 * 60_000; ;) {
    if (!wanted()) return null;
    mark(true);
    try { return (await zec('send', ZEC_WALLET, to, zatoshi)).txid; }
    // Only when the node refused or the wallet had nothing to send is it tried again. After any other error the
    // payment may be on its way.
    catch (e) { if (!TAKEN.test(e.message)) throw e; mark(false); if (Date.now() > end) throw e; await pause(8000); }
  }
});
const paying = new Set();
/// Sends the ZEC of a swap in the background, so other swaps go on meanwhile.
function fund(s) {
  // Marked before sending: after a crash the desk must not pay twice.
  if (paying.has(s.id) || s.zec.sending) return;
  paying.add(s.id);
  const wanted = () => s.state === 'open' && Date.now() / 1000 < s.terms.readyBy - MARGIN;
  pay(s.shared, s.zatoshi, wanted, on => { if (on) s.zec.sending = true; else delete s.zec.sending; save(s); })
    .then(txid => { if (txid) { s.zec.fund = txid; s.fundAt = Date.now(); } }, e => { s.fundError = e.message.slice(0, 200); console.error('payment', s.id, s.fundError); })
    .finally(() => { paying.delete(s.id); save(s); });
}

/// Moves one swap forward by at most one step. Everything is derived from the chains, so a restart is harmless.
async function advance(s) {
  const now = Date.now() / 1000, T = s.terms;
  s.state = STATES[Number(await contract.stateOf(s.swapId))];
  const arrived = async () => {
    const r = await zec('lock', ...myFile(s), s.birthday), n = r.notes.filter(x => !x.spentIn);
    if (r.tip < (s.tip ?? 0)) return false; // lagging node
    s.tip = r.tip;
    s.seen = { value: n.reduce((a, x) => a + x.value, 0), confirmations: n.length ? Math.min(...n.map(x => x.confirmations)) : 0, txid: n[0]?.txid ?? null };
    return s.seen.value >= s.zatoshi && s.seen.confirmations >= CONF;
  };
  const act = (name, f) => evm(async () => { s.tx[name] = (await sent(f())).hash; });
  if (s.direction === 'sell') {
    if (s.state === 'open') {
      if (await arrived()) { if (now < T.readyBy - 60) await act('ready', () => contract.setReady(T)); }
      else if (now > T.readyBy - MARGIN || now > T.refundAfter + 60) { if (now < T.readyBy - 60 || now > T.refundAfter + 60) await act('refund', () => contract.refund(T, mySecret(s))); }
    } else if (s.state === 'ready') { if (now > T.refundAfter + 60) await act('refund', () => contract.refund(T, mySecret(s))); }
    else if (s.state === 'claimed') { s.zec.sweep = await sweep(s); s.done = true; }
    else if (s.state === 'refunded') s.done = true;
  } else {
    if (s.state === 'none') { if (now > T.readyBy - MARGIN) s.done = true; }
    else if (s.state === 'refunded') {
      if (paying.has(s.id)) return; // a payment is being decided right now
      if (!s.zec.fund && s.zec.sending) { await arrived(); if (s.seen?.value) s.zec.fund = s.seen.txid; } // an unclear payment may have arrived after all
      if (!s.zec.fund) s.done = true;
      else { s.zec.reclaim = await sweep(s); s.done = true; }
    } else if (s.state === 'claimed') s.done = true;
    else {
      if (!s.zec.fund && s.state === 'open' && now < T.readyBy - MARGIN) fund(s);
      // A payment that ended in an unclear error counts once it shows up at the shared address.
      if (s.zec.sending && !paying.has(s.id)) { await arrived(); if (s.seen?.value) s.zec.fund ??= s.seen.txid; }
      else if (s.zec.fund) await arrived();
      if (s.zec.fund && (s.state === 'ready' || now > T.readyBy + 15) && now < T.refundAfter - MARGIN) await act('claim', () => contract.claim(T, mySecret(s)));
    }
  }
}
async function tick() {
  await Promise.all(active().map(async s => {
    const before = JSON.stringify(s);
    try { await advance(s); delete s.error; } catch (e) { s.error = (e.shortMessage ?? e.message).slice(0, 200); }
    if (JSON.stringify(s) !== before) save(s);
  }));
}
export async function start() {
  if (!fs.existsSync(ZEC_WALLET)) await zec('new', ZEC_WALLET);
  zecAddress = (await zec('address', ZEC_WALLET)).address;
  const balance = async () => { try { zecBalance = (await zec('balance', ZEC_WALLET)).zatoshi; } catch (e) { console.error('zec balance', e.message); } looked(); };
  await balance(); setInterval(balance, 60_000);
  for (;;) { await tick(); await new Promise(r => setTimeout(r, 6000)); }
}

/// Compact blocks after a height. The browser scans them itself, so the server does not learn which notes matter.
const cache = new Map();
export async function blocks(from) {
  const { height } = await zec('info');
  if (!(from > height - 2500 && from <= height)) throw fail('height out of range');
  const key = `${from}-${height}`;
  if (!cache.has(key)) {
    if (cache.size > 12) cache.clear();
    cache.set(key, (async () => { const f = path.join(env.DATA_DIR, `blocks-${key}.bin`); await zec('fetch', from, f); const b = fs.readFileSync(f); fs.rmSync(f); return b; })().catch(e => { cache.delete(key); throw e; }));
  }
  return cache.get(key);
}
export const broadcast = raw => { if (!/^([0-9a-f]{2}){100,60000}$/.test(raw ?? '')) throw fail('bad transaction'); return zec('broadcast', raw); };
