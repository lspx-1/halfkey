import { Contract, JsonRpcProvider, BrowserProvider, Wallet, ZeroAddress, formatEther, getAddress, hexlify, isAddress, randomBytes, toBeHex } from 'ethers';
import { NoirZcashWalletAdapter } from '@rhea-finance/zcash-wallet-adapter';
import QRCode from 'qrcode';
import deployment from '../../server/contract.json';
import runs from './runs.json';
import { hidden, hide, net } from './net.js';

const NET = 'main', CONTRACT = deployment.address, STATES = ['none', 'open', 'ready', 'claimed', 'refunded'];
const RPCS = ['https://bsc-dataseed.bnbchain.org', 'https://bsc-rpc.publicnode.com'];
const nodes = RPCS.map(u => new JsonRpcProvider(u, 56, { staticNetwork: true }));
const chain = new Contract(CONTRACT, deployment.abi, nodes[0]);
const $ = id => document.getElementById(id), now = () => Date.now() / 1000;
const bscTx = h => `https://bscscan.com/tx/${h}`, zecTx = h => `https://blockchair.com/zcash/transaction/${h}`;
const zecText = z => (z / 1e8).toFixed(8).replace(/0+$/, '').replace(/\.$/, '');

// --- worker, server ---
const worker = new Worker(WORKER, { type: 'module' }), waiting = new Map(); let calls = 0;
worker.onmessage = ({ data }) => { const w = waiting.get(data.id); waiting.delete(data.id); data.error ? w[1](Error(data.error)) : w[0](data.ok); };
const core = (fn, ...args) => new Promise((ok, no) => { waiting.set(++calls, [ok, no]); worker.postMessage({ id: calls, fn, args }); });
async function api(p, body) {
  const r = await net('/api/' + p, body && { method: 'POST', body: JSON.stringify(body) }), j = await r.json();
  if (!r.ok) throw Error(j.error); return j;
}
const blocks = async from => { const r = await net('/api/blocks?from=' + from); if (!r.ok) throw Error('Zcash blocks are not available right now'); return new Uint8Array(await r.arrayBuffer()); };

// --- storage: a swap must survive a closed tab ---
const KEY = 'halfkey.swaps', all = () => JSON.parse(localStorage.getItem(KEY) ?? '{}');
const store = s => localStorage.setItem(KEY, JSON.stringify({ ...all(), [s.id]: s }));

const noir = new NoirZcashWalletAdapter({ network: 'mainnet' });
async function noirConnect() { if (!window.noirwallet?.zcash) throw Error('Noir Wallet was not found in this browser. Any wallet that sends shielded ZEC works too.'); if (!noir.isConnected) await noir.connect(); if (!noir.shieldedAddress) throw Error('Noir Wallet did not share a shielded address.'); return noir; }
async function evm() {
  if (!window.ethereum) throw Error('No BNB Chain wallet was found in this browser.');
  const p = new BrowserProvider(window.ethereum); await p.send('eth_requestAccounts', []);
  try { await window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x38' }] }); }
  catch (e) { if (e.code !== 4902) throw e; await window.ethereum.request({ method: 'wallet_addEthereumChain', params: [{ chainId: '0x38', chainName: 'BNB Smart Chain', nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 }, rpcUrls: RPCS, blockExplorerUrls: ['https://bscscan.com'] }] }); }
  return new BrowserProvider(window.ethereum).getSigner();
}

// --- form ---
let dir = 'sell', cfg = null, offline = false, current = null;
const zatoshi = () => { const t = $('amount').value.trim().replace(',', '.'); return /^\d+(\.\d{1,8})?$/.test(t) ? Math.round(+t * 1e8) : NaN; };
function form() {
  const sell = dir === 'sell', z = zatoshi();
  document.querySelectorAll('[data-dir]').forEach(b => b.setAttribute('aria-selected', b.dataset.dir === dir));
  $('amountLabel').textContent = sell ? 'You send' : 'You receive'; $('otherLabel').textContent = sell ? 'You receive about' : 'You send about';
  $('targetLabel').textContent = sell ? 'Your BNB Chain address' : 'Your shielded Zcash address'; $('target').placeholder = sell ? '0x…' : 'u1…';
  $('fill').textContent = sell ? 'Use my wallet' : 'Use my Noir Wallet';
  $('targetHint').textContent = sell ? 'A new, empty address works. You need no BNB for gas.' : 'You pay with a BNB Chain wallet in the next step. About 0.0002 ZEC network fee comes off the amount.';
  $('pair').className = sell ? 'pair' : 'pair buy'; $('other').className = cfg && z ? '' : 'wait';
  $('order').textContent = sell ? 'The desk is the other side of your swap. It locks its BNB before you pay. If one side walks away, each side can take its own money back.' : 'The desk is the other side of your swap. You lock your BNB first and release it once the ZEC is at the shared address. If one side walks away, each side can take its own money back.';
  if (!cfg) { $('other').textContent = offline ? 'Price not available' : 'Loading price…'; $('go').disabled = true; return; }
  const open = sell ? cfg.sellOpen : cfg.buyOpen;
  $('other').textContent = z ? `${(z / 1e8 * cfg.rate * (sell ? 1 - cfg.spread : 1 + cfg.spread)).toFixed(6)}` : 'Enter an amount';
  $('go').disabled = !open || offline; $('go').textContent = open ? 'Start swap' : 'Not available right now';
  $('paused').hidden = open; $('paused').textContent = `This direction is paused. The desk has no ${sell ? 'BNB' : 'ZEC'} left right now.`;
}
const clear = () => ['amount', 'target'].forEach(i => { $(i).closest('.field, .sum').classList.remove('bad'); $(i).removeAttribute('aria-invalid'); $(i + 'Error').textContent = ''; });
const wrong = (i, t) => { $(i).closest('.field, .sum').classList.add('bad'); $(i).setAttribute('aria-invalid', 'true'); $(i + 'Error').textContent = t; $(i).focus(); };
document.querySelectorAll('[data-dir]').forEach(b => b.onclick = () => { dir = b.dataset.dir; $('target').value = ''; $('formError').textContent = ''; clear(); form(); });
$('amount').oninput = () => { clear(); form(); }; $('target').oninput = clear;
const guard = (btn, out, f) => async e => { e?.preventDefault?.(); btn.disabled = true; out().textContent = ''; try { await f(); } catch (x) { console.error(x); out().textContent = x.info?.error?.message ?? x.shortMessage ?? x.message; } finally { btn.disabled = false; if (btn.id === 'go') form(); } };
$('fill').onclick = guard($('fill'), () => $('formError'), async () => { $('target').value = dir === 'sell' ? await (await evm()).getAddress() : (await noirConnect()).shieldedAddress; });
$('form').onsubmit = guard($('go'), () => $('formError'), async () => {
  const z = zatoshi(), target = $('target').value.trim(), sell = dir === 'sell'; clear();
  if (!cfg) throw Error('The price is not loaded yet. No swap was started.');
  if (!(z >= cfg.limits.min && z <= cfg.limits.max)) return wrong('amount', `Enter between ${zecText(cfg.limits.min)} and ${zecText(cfg.limits.max)} ZEC.`);
  if (sell ? !isAddress(target) : !(await core('check_address', NET, target).then(() => true, () => false))) return wrong('target', sell ? 'Enter a BNB Chain address. It starts with 0x and has 42 characters.' : 'Enter a shielded Zcash address. It starts with u1.');
  const signer = sell ? null : await evm(), claimer = sell ? Wallet.createRandom() : null;
  $('go').textContent = sell ? 'The desk is locking the BNB…' : 'Preparing…';
  try {
    const session = hexlify(randomBytes(16)).slice(2), mine = await core('create', sell ? 'seller' : 'buyer', session);
    const s = { id: session, direction: dir, zatoshi: z, target, mine: mine.private, claimKey: claimer?.privateKey, created: Date.now(), done: {} };
    const r = await api('swaps', { direction: dir, zatoshi: z, hello: mine.hello, payout: sell ? target : undefined, claimer: claimer?.address, funder: signer ? await signer.getAddress() : undefined });
    Object.assign(s, { hello: r.hello, terms: r.terms, birthday: r.birthday });
    await verify(s, sell ? r.tx.open : null);
    store(s); show(s.id);
  } finally { form(); }
});

/// Nothing here is taken on trust: the proof, the shared address, every term and the lock itself are checked.
async function verify(s, opened) {
  const t = s.terms, sell = s.direction === 'sell', lock = await core('lock', NET, JSON.stringify(s.mine), JSON.stringify(s.hello)), same = (a, b) => a.toLowerCase() === b.toLowerCase();
  s.shared = lock.address;
  const [mine, theirs] = sell ? [t.claimPoint, t.refundPoint] : [t.refundPoint, t.claimPoint];
  if (!same(mine, lock.myPoint) || !same(theirs, lock.theirPoint)) throw Error('The offered terms use other keys. Nothing was sent.');
  if (sell && !same(t.payout, s.target)) throw Error('The offered terms pay someone else. Nothing was sent.');
  if (t.token !== ZeroAddress || t.relayerFee !== '0') throw Error('Unexpected terms. Nothing was sent.');
  const fair = s.zatoshi / 1e8 * cfg.rate, bnb = +formatEther(t.amount);
  if (sell ? bnb < fair * 0.97 : bnb > fair * 1.03) throw Error('The price changed too much. Nothing was sent.');
  if (t.readyBy - now() < 1500 || t.refundAfter - t.readyBy < 3600) throw Error('The offered deadlines are too short. Nothing was sent.');
  // Without an upper limit, a dishonest desk could lock the money for years.
  if (t.refundAfter - now() > 86_400) throw Error('The offered deadlines are too far away. Nothing was sent.');
  const ids = await Promise.all(nodes.map(n => chain.connect(n).idOf(t)));
  if (ids.some(x => x !== ids[0])) throw Error('The public nodes disagree about this swap. Nothing was sent.');
  s.swapId = ids[0];
  if (sell) {
    await nodes[1].waitForTransaction(opened, 1, 60_000);
    // Two independent nodes must agree that the BNB is locked.
    for (const n of nodes) if (STATES[Number(await chain.connect(n).stateOf(s.swapId))] !== 'open') throw Error('The BNB is not locked. Nothing was sent.');
    if (await nodes[0].getBalance(new Wallet(s.claimKey).address) < 80_000n * 50_000_000n) throw Error('The gas for your claim is missing. Nothing was sent.');
  }
}

// --- one swap ---
const past = t => [['You send', 'You sent'], ['You receive', 'You received'], ['You lock', 'You locked'], ['You release', 'You released'], ['desk confirms', 'desk confirmed'], ['desk sends', 'desk sent'], ['ZEC arrives', 'ZEC arrived'], ['ZEC comes', 'ZEC came']].reduce((x, [a, b]) => x.replace(a + ' ', b + ' ').replace(new RegExp(a + '$'), b), t);
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
const link = (text, href) => el('a', { href, textContent: text, target: '_blank', rel: 'noopener' });
let busy = false, asking = false, problem = '', lastPoll = 0, info = {}, message = '';
function show(id) { current = id; info = {}; message = problem = ''; history.replaceState(null, '', id ? '#swap-' + id : '#'); $('form').hidden = !!id; $('swap').hidden = !id; if (id) { draw(); poll(); } list(); }

function draw() {
  const s = all()[current]; if (!s) return;
  const sell = s.direction === 'sell', st = info.state ?? 'none', d = s.done, bnb = (+formatEther(s.terms.amount)).toFixed(6), z = zecText(s.zatoshi), T = s.terms;
  const at = x => new Date(x * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const back = st === 'refunded', got = info.seen ?? { value: 0, confirmations: 0 }, paid = got.value >= s.zatoshi, NEED = cfg?.confirmations ?? 3;
  const rows = sell ? [
    [`The desk locked ${bnb} BNB for you`, true, info.openTx && link('Transaction', bscTx(info.openTx))],
    [`You send ${z} ZEC`, paid || ['ready', 'claimed'].includes(st) || !!d.reclaim, got.txid && link('Shielded transaction', zecTx(got.txid))],
    ['The desk confirms the ZEC', ['ready', 'claimed'].includes(st), paid && st === 'open' ? `${Math.min(got.confirmations, NEED)} of ${NEED} confirmations` : null],
    [`You receive ${bnb} BNB`, st === 'claimed', d.claim && link('Transaction', bscTx(d.claim))],
  ] : [
    [`You lock ${bnb} BNB`, st !== 'none', d.open && link('Transaction', bscTx(d.open))],
    [`The desk sends ${z} ZEC`, paid || !!d.sweep, got.txid && link('Shielded transaction', zecTx(got.txid))],
    ['You release the BNB', ['ready', 'claimed'].includes(st), paid && st === 'open' ? `${Math.min(got.confirmations, NEED)} of ${NEED} confirmations` : null],
    ['Your ZEC arrives', !!d.sweep, d.sweep && link('Shielded transaction', zecTx(d.sweep))],
  ];
  if (back) rows.splice(2, 9, ['The swap was called off', true, 'The BNB went back to its owner.'], ...(sell && (paid || d.reclaim) ? [['Your ZEC comes back', !!d.reclaim, d.reclaim && link('Shielded transaction', zecTx(d.reclaim))]] : []));
  const first = rows.findIndex(r => !r[1]), over = first < 0;
  const ol = el('ol', { className: 'progress' }, ...rows.map(([t, ok, more], i) => el('li', { className: ok ? 'done' : i === first ? 'now' : '' }, ok ? past(t) : t, ...(more ? [el('small', {}, more)] : []))));
  const box = el('div');
  const btn = (text, f, cls = 'main') => { const b = el('button', { type: 'button', className: cls, textContent: text }); b.onclick = guard(b, () => ({ set textContent(t) { problem = t; if ($('swapError')) $('swapError').textContent = t; } }), f); return b; };
  // The page redraws while a wallet window is open. The button must stay locked, or people pay twice.
  const wallet = (text, f, cls = 'main') => { const b = btn(asking ? 'Confirm in your wallet…' : text, async () => { asking = true; draw(); try { await f(); } finally { asking = false; draw(); } }, cls); b.disabled = asking; return b; };
  const file = () => btn('Save recovery file', async () => { const a = el('a', { href: URL.createObjectURL(new Blob([JSON.stringify(s, null, 2)], { type: 'application/json' })), download: `halfkey-${s.id.slice(0, 8)}.json` }); a.click(); }, 'plain');
  if (sell && st === 'open' && !paid && !d.paid) {
    const late = T.readyBy - now() < 20 * 60;
    if (s.restored) box.append(el('p', {}, 'This swap was opened from a file and no payment has been seen. Paying is switched off here. If you have not paid, start a new swap. If you have, leave this page open.'));
    else if (late) box.append(el('p', {}, 'The time to pay is over. Do not send ZEC to this swap any more. The desk takes its BNB back and you owe nothing.'));
    else {
      const uri = `zcash:${s.shared}?amount=${z}`, img = el('img', { alt: 'Payment QR code' }); QRCode.toDataURL(uri, { margin: 1, width: 264, errorCorrectionLevel: 'L' }).then(u => img.src = u);
      const copy = (text, what, value) => btn(text, async () => { await navigator.clipboard.writeText(value); message = what + ' copied.'; draw(); }, 'plain');
      box.append(el('div', { className: 'pay' },
        el('h3', {}, 'Save the recovery file first'), el('p', { className: 'hint' }, 'You need it if this browser loses its data. Anyone who has it can act for you in this swap, so keep it private.'), file(),
        el('h3', {}, `Send exactly ${z} ZEC`), el('p', { className: 'hint' }, `From a shielded balance, before ${at(T.readyBy - 20 * 60)}.`),
        el('div', { className: 'qr' }, img, el('div', {}, el('div', { className: 'mono' }, s.shared), copy('Copy address', 'Address', s.shared), copy('Copy amount', 'Amount', z))),
        el('p', { className: 'risk' }, 'Real ZEC. The contract is not audited, so you could lose this amount. If the swap is called off, come back to this page to get your ZEC.'),
        wallet('Pay with Noir Wallet', async () => { const w = await noirConnect(); const tx = await w.signAndSendTransaction({ to: s.shared, amount: z, fundingSource: 'shielded' }); update(s.id, x => { x.done.paid = String(tx?.txid ?? tx); }); message = 'Payment sent.'; })));
    }
  }
  if (!sell && st === 'none' && !d.open) {
    if (T.readyBy - now() < 20 * 60) box.append(el('p', {}, 'This offer has expired. Nothing was sent.'));
    else if (s.restored) box.append(el('p', {}, 'This swap was opened from a file and nothing is locked yet. Start a new swap instead.'));
    else box.append(wallet(`Lock ${bnb} BNB`, async () => { const w = await evm(); if (getAddress(await w.getAddress()) !== getAddress(T.funder)) throw Error(`Switch your wallet to ${T.funder}.`); await verify(s); const tx = await chain.connect(w).open(T, { value: T.amount }); update(s.id, x => { x.done.open = tx.hash; }); message = 'Waiting for the block…'; draw(); }));
  }
  if (!sell && st === 'open') {
    if (paid && got.confirmations >= NEED) box.append(el('p', {}, 'Your browser has seen the ZEC at the shared address. Once you release the BNB, the desk collects it and your browser moves the ZEC to you.'), wallet('Release the BNB', async () => { const w = await evm(); const tx = await chain.connect(w).setReady(T); message = 'Waiting for the block…'; draw(); await tx.wait(); await poll(); }));
    if (now() < T.readyBy - 60) box.append(wallet('Call off and take my BNB back', () => takeBack(s), 'plain'));
  }
  if (!sell && ['open', 'ready'].includes(st) && now() > T.refundAfter + 30) box.append(wallet('Take my BNB back', () => takeBack(s)));
  const save = el('div', { className: 'actions' }, ...(over || box.querySelector('.pay') ? [] : [file()]), btn(over ? 'New swap' : 'Leave this swap', async () => show(null), over ? 'main' : 'link leave'));
  $('swap').replaceChildren(el('h2', { textContent: over ? (back ? 'Swap called off' : 'Swap complete') : `${sell ? 'ZEC to BNB' : 'BNB to ZEC'}` }), ...(over && !back ? [el('p', { className: 'got' }, sell ? 'You received ' + `${bnb} BNB` : `You received ${z} ZEC, minus the network fee`), el('p', { className: 'mono' }, s.target)] : []), ol, box,
    ...(message ? [el('p', { className: 'hint', role: 'status' }, message)] : []), el('p', { className: 'error', id: 'swapError', role: 'alert', textContent: problem }),
    ...(over ? [] : [el('p', { className: 'hint' }, 'You can close this page and come back in this browser. Your half of the key exists only here, so save the recovery file as well.')]), save);
}
const update = (id, f) => { const s = all()[id]; f(s); store(s); return s; };
async function takeBack(s) { const w = await evm(); const tx = await chain.connect(w).refund(s.terms, '0x' + s.mine.secret); message = 'Waiting for the block…'; draw(); await tx.wait(); await poll(); }

async function takeZec(s, to) {
  message = 'Computing the shielded transaction. This takes about half a minute.'; draw();
  const r = await core('sweep', NET, JSON.stringify(s.mine), JSON.stringify(s.hello), await blocks(s.birthday), toBeHex(await chain.secretOf(s.swapId), 32).slice(2), to);
  await api('zcash/broadcast', { raw: r.raw }); message = ''; return r.txid;
}

async function poll() {
  if (!current || busy) return; busy = true; lastPoll = Date.now(); const id = current; let s = all()[id];
  try {
    const sell = s.direction === 'sell', T = s.terms, state = STATES[Number(await chain.stateOf(s.swapId))];
    const mine = async () => { const r = await core('scan', JSON.stringify(s.mine), JSON.stringify(s.hello), await blocks(s.birthday)), n = r.notes.filter(x => !x.spentIn); return { value: n.reduce((a, x) => a + x.value, 0), confirmations: n.length ? Math.min(...n.map(x => x.confirmations)) : 0, txid: (n[0] ?? r.notes[0])?.txid, tip: r.tip }; };
    const finished = sell ? s.done.claim || s.done.reclaim : s.done.sweep;
    if (id !== current) return;
    info = { ...info, state };
    if (info.last !== state) { info.last = state; message = ''; }
    // A lagging node may answer with an older tip. Never step back.
    if (state !== 'none' && !finished) { const m = await mine(); if (m.tip >= (info.seen?.tip ?? 0)) info.seen = m; }
    info.openTx ??= (await api('swaps/' + id).catch(() => null))?.tx?.open;
    if (id !== current) return; draw();
    if (sell && !s.done.claim && (state === 'ready' || (state === 'open' && now() > T.readyBy + 5 && info.seen.value >= s.zatoshi)) && now() < T.refundAfter - 300) {
      // Signed here and sent straight to public nodes. The desk learns the secret from the chain, like everyone else.
      const w = new Wallet(s.claimKey, nodes[0]), tx = await chain.connect(w).claim.populateTransaction(T, '0x' + s.mine.secret);
      const raw = await w.signTransaction(await w.populateTransaction({ ...tx, type: 0, gasPrice: (await nodes[0].getFeeData()).gasPrice, gasLimit: 130_000n }));
      const sent = await Promise.any(nodes.map(n => n.broadcastTransaction(raw))); await nodes[0].waitForTransaction(sent.hash, 1, 60_000);
      s = update(id, x => { x.done.claim = sent.hash; }); info.state = STATES[Number(await chain.stateOf(s.swapId))];
    } else if (!sell && state === 'claimed' && !s.done.sweep) { const tx = await takeZec(s, s.target); update(id, x => { x.done.sweep = tx; }); }
    else if (sell && state === 'refunded' && info.seen?.value && info.seen.confirmations && !s.done.reclaim) {
      const to = s.returnTo ?? prompt('The swap was called off. Enter a shielded Zcash address (u1…) for your ZEC:')?.trim();
      if (to) { await core('check_address', NET, to); update(id, x => { x.returnTo = to; }); const tx = await takeZec(s, to); update(id, x => { x.done.reclaim = tx; }); }
    }
    if (id === current) { draw(); list(); }
  } catch (e) { console.error(e); if ($('swapError')) $('swapError').textContent = e.shortMessage ?? e.message; }
  finally { busy = false; }
}
setInterval(() => { if (!hidden() || Date.now() - lastPoll > 20_000) poll(); }, 7000);

function list() {
  const rows = Object.values(all()).filter(s => s.id !== current).sort((a, b) => b.created - a.created); $('mine').hidden = !rows.length;
  $('list').replaceChildren(...rows.map(s => el('li', {}, el('span', {}, `${zecText(s.zatoshi)} ZEC ${s.direction === 'sell' ? 'to' : 'from'} ${(+formatEther(s.terms.amount)).toFixed(6)} BNB, ${new Date(s.created).toLocaleString()}`), el('button', { type: 'button', className: 'plain', textContent: 'Open', onclick: () => { show(s.id); scrollTo(0, 0); } }))));
}

// --- hide the IP address ---
form(); $('hide').checked = hidden();
const nymText = t => { $('nymState').textContent = t; };
$('hide').onchange = async () => { await hide($('hide').checked, nymText).catch(() => {}); await load(); };
if (hidden()) await hide(true, nymText).catch(() => {});

$('contract').href = `https://bscscan.com/address/${CONTRACT}`;
const short = h => h.slice(0, 6) + '…' + h.slice(-4);
const groups = Map.groupBy(runs, r => r[0].split(': ')[0]);
$('txs').append(...[...groups].map(([title, txs]) => el('div', { className: 'run' }, el('h3', {}, title), el('ul', {}, ...txs.map(([what, net, h]) => el('li', {}, what.split(': ')[1], el('div', {}, net === 'zec' ? 'Zcash' : 'BNB Chain', el('span', { className: 'mono' }, link(short(h), (net === 'zec' ? zecTx : bscTx)(h))))))))));
const OFFLINE = 'The desk cannot be reached right now. No swap was started. This page keeps trying.';
const load = async () => {
  try { const c = await api('config'); if (c.contract !== CONTRACT) throw Error('The desk uses another contract.'); cfg = c; offline = false; if ($('formError').textContent === OFFLINE) $('formError').textContent = ''; }
  catch (e) { console.error(e); offline = true; $('formError').textContent = OFFLINE; }
  if ($('go').textContent.endsWith('…')) return; // a swap is being set up
  form();
};
// A file from someone else could name their address, so a restored swap never asks for money.
$('restore').onclick = () => $('restoreFile').click();
$('restoreFile').onchange = guard($('restore'), () => $('formError'), async () => {
  const file = $('restoreFile').files[0]; $('restoreFile').value = ''; if (!file) return;
  const s = await file.text().then(JSON.parse).catch(() => null);
  if (!/^[0-9a-f]{32}$/.test(s?.id ?? '') || !['sell', 'buy'].includes(s.direction) || !s.mine?.secret || !s.hello || !s.terms || !s.swapId || !Number.isInteger(s.zatoshi)) throw Error('This is not a Halfkey recovery file.');
  if (!all()[s.id]) store({ ...s, done: s.done ?? {}, restored: true });
  show(s.id);
});
await load(); setInterval(load, 60_000); setInterval(() => { if (offline) load(); }, 10_000);
const open = location.hash.match(/^#swap-([0-9a-f]{32})$/)?.[1]; if (open && all()[open]) show(open); else list();
