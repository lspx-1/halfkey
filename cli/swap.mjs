// Runs both sides of one swap from one machine, step by step. Every step can be repeated safely.
//   node swap.mjs deploy
//   node swap.mjs <dir> start <zatoshi> <bnb> [minutes until ready deadline] [minutes until refund]
//   node swap.mjs <dir> open | fund | ready | claim | sweep          the normal path
//   node swap.mjs <dir> refund | reclaim                             the way back
//   node swap.mjs <dir> status
// Environment: KEYS (json with funder, relayer private keys), WALLET (seller's ZEC wallet file), HALFKEY (binary)
import fs from 'node:fs'; import path from 'node:path'; import { execFileSync } from 'node:child_process'; import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';

const here = path.dirname(fileURLToPath(import.meta.url));
const NET = process.env.NET ?? 'main', RPC = process.env.RPC ?? 'https://bsc-dataseed.bnbchain.org';
const DEPLOY = path.join(here, '..', 'deployments.json');
const artifact = JSON.parse(fs.readFileSync(path.join(here, '../contracts/out/HalfkeySwap.sol/HalfkeySwap.json')));
const provider = new ethers.JsonRpcProvider(RPC);
const chainId = Number((await provider.getNetwork()).chainId);
const keys = JSON.parse(fs.readFileSync(process.env.KEYS));
const funder = new ethers.Wallet(keys.funder, provider), relayer = new ethers.Wallet(keys.relayer, provider);
const deployments = fs.existsSync(DEPLOY) ? JSON.parse(fs.readFileSync(DEPLOY)) : {};

if (process.argv[2] === 'deploy') {
  if (deployments[chainId]) throw Error(`already deployed at ${deployments[chainId].address}`);
  const c = await new ethers.ContractFactory(artifact.abi, artifact.bytecode.object, funder).deploy();
  const r = await c.deploymentTransaction().wait();
  deployments[chainId] = { address: await c.getAddress(), tx: r.hash, block: r.blockNumber };
  fs.writeFileSync(DEPLOY, JSON.stringify(deployments, null, 2));
  console.log(deployments[chainId], 'gas', r.gasUsed.toString());
  process.exit();
}

const [, , dir, step, ...arg] = process.argv, F = n => path.join(dir, n);
const zec = (...a) => JSON.parse(execFileSync(process.env.HALFKEY, [NET, ...a], { encoding: 'utf8', maxBuffer: 1e8 }));
const load = () => JSON.parse(fs.readFileSync(F('swap.json'))), save = s => fs.writeFileSync(F('swap.json'), JSON.stringify(s, null, 2));
const contract = w => new ethers.Contract(deployments[chainId].address, artifact.abi, w);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const run = async (s, name, p) => { const t = await p; s.tx[name] = t.hash; save(s); const r = await t.wait(); log(name, r.hash, 'gas', r.gasUsed.toString()); return r; };
const secretOf = f => '0x' + JSON.parse(fs.readFileSync(F(f))).secret;
const STATES = ['none', 'open', 'ready', 'claimed', 'refunded'];
const revealed = async (s, name) => {
  const c = contract(provider), hash = s.tx[name === 'Claimed' ? 'claim' : 'refund'];
  const r = await provider.getTransactionReceipt(hash);
  return ethers.toBeHex(r.logs.map(l => c.interface.parseLog(l)).find(e => e?.name === name).args.secret, 32).slice(2);
};

if (step === 'start') {
  const [zatoshi, bnb, ready = '60', refund = '180'] = arg;
  fs.mkdirSync(dir); const session = ethers.hexlify(ethers.randomBytes(16)).slice(2);
  // Each side creates its own half. Only the hello files are exchanged.
  for (const role of ['seller', 'buyer']) fs.writeFileSync(F(`${role}.hello.json`), execFileSync(process.env.HALFKEY, ['hello', role, session, F(`${role}.private.json`)], { encoding: 'utf8' }));
  const a = zec('lock', F('seller.private.json'), F('buyer.hello.json')), b = zec('lock', F('buyer.private.json'), F('seller.hello.json'));
  if (a.address !== b.address) throw Error('the two sides disagree on the shared address');
  // The seller is paid at an address that has never been used and holds no gas.
  const payout = ethers.Wallet.createRandom(); fs.writeFileSync(F('payout.private.json'), JSON.stringify({ address: payout.address, key: payout.privateKey }));
  const now = Math.floor(Date.now() / 1000), amount = ethers.parseEther(bnb);
  save({ session, shared: a.address, zatoshi: +zatoshi, birthday: zec('info').height - 1, tx: {}, terms: {
    funder: funder.address, payout: payout.address, token: ethers.ZeroAddress, amount: amount.toString(), relayerFee: (amount / 100n).toString(),
    claimPoint: a.myPoint, refundPoint: a.theirPoint, readyBy: now + ready * 60, refundAfter: now + refund * 60, salt: BigInt('0x' + session).toString() } });
  log('shared address', a.address);
} else {
  const s = load(), T = s.terms, c = contract(provider), id = await c.idOf(T), state = STATES[Number(await c.stateOf(id))];
  const seen = () => zec('lock', F('buyer.private.json'), F('seller.hello.json'), String(s.birthday));
  const need = (...ok) => { if (!ok.includes(state)) throw Error(`swap is ${state}`); };
  if (step === 'open') { need('none'); await run(s, 'open', contract(funder).open(T, { value: T.amount })); }
  else if (step === 'fund') {
    // Seller: the BNB must really be locked, on exactly these terms and to my own claim point.
    need('open'); if (s.zec?.fund) throw Error('already funded');
    const mine = zec('lock', F('seller.private.json'), F('buyer.hello.json'));
    if (mine.myPoint.toLowerCase() !== T.claimPoint.toLowerCase() || mine.theirPoint.toLowerCase() !== T.refundPoint.toLowerCase()) throw Error('contract terms use other keys');
    if (Date.now() / 1000 > T.readyBy - 900) throw Error('too late to start');
    s.zec = { fund: zec('send', process.env.WALLET, mine.address, String(s.zatoshi)).txid }; save(s); log('ZEC sent', s.zec.fund);
  } else if (step === 'ready') {
    // Buyer: the ZEC must have arrived in full.
    need('open'); const conf = +(process.env.CONF ?? 10), n = seen().notes.filter(x => !x.spentIn && x.confirmations >= conf);
    if (n.reduce((a, x) => a + x.value, 0) < s.zatoshi) throw Error(`waiting for ${conf} confirmations`);
    await run(s, 'ready', contract(funder).setReady(T));
  } else if (step === 'claim') { need('open', 'ready'); await run(s, 'claim', contract(relayer).claim(T, secretOf('seller.private.json'))); log('payout balance', ethers.formatEther(await provider.getBalance(T.payout)), 'BNB'); }
  else if (step === 'sweep') { need('claimed'); s.zec.sweep = zec('sweep', F('buyer.private.json'), F('seller.hello.json'), String(s.birthday), await revealed(s, 'Claimed'), arg[0]).txid; save(s); log('ZEC taken by the buyer', s.zec.sweep); }
  else if (step === 'refund') { need('open', 'ready'); await run(s, 'refund', contract(funder).refund(T, secretOf('buyer.private.json'))); }
  else if (step === 'reclaim') { need('refunded'); s.zec.reclaim = zec('sweep', F('seller.private.json'), F('buyer.hello.json'), String(s.birthday), await revealed(s, 'Refunded'), arg[0]).txid; save(s); log('ZEC back with the seller', s.zec.reclaim); }
  else if (step === 'status') console.log(JSON.stringify({ state, id, ...s, notes: seen().notes }, null, 2));
  else throw Error('unknown step');
}
process.exit();
