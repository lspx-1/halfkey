# Halfkey

Swap shielded ZEC for BNB, and back, without a custodian or a bridge token.

**Live on both mainnets: https://halfkey.lspx.org** (limits: 0.0005 to 0.0015 ZEC per swap)

- The ZEC moves from one shielded note to another. The Zcash chain shows no amount, no sender and no receiver.
- The BNB sits in a small contract that nobody owns: [`0x6465B984cF6F816a4b85901aE40db990c8A0BCfb`](https://bscscan.com/address/0x6465B984cF6F816a4b85901aE40db990c8A0BCfb), [verified on Sourcify](https://sourcify.dev/server/v2/contract/56/0x6465B984cF6F816a4b85901aE40db990c8A0BCfb).
- Someone who sells ZEC needs no BNB, not even for gas. A new, empty address can receive the payout.
- One switch sends all requests of the page through the Nym mixnet, so the IP address stays hidden too.

This is a hackathon project. Neither the contract nor the cryptography has been audited.

## The problem

Shielded ZEC cannot reach BNB Chain without giving something up. An exchange wants an account. A bridge or an intent service takes custody for a while, and most of them pay in or out through a transparent address, which undoes the shielding. Hash locks, the usual tool for atomic swaps, do not exist in the shielded pools, because these have no scripts.

## How it works

A shielded Zcash address belongs to a spending key. Halfkey splits that key.

1. The ZEC seller picks a secret `a`, the buyer picks `b`. Both share the viewing part, so both can see the shared address. Only `a + b` can spend from it.
2. Each side proves that the same secret stands behind a point on Pallas (Zcash) and a point on secp256k1 (BNB Chain).
3. The buyer locks BNB in the contract with both secp256k1 points.
4. The seller checks the lock and sends ZEC to the shared address.
5. The buyer sees the ZEC and marks the swap ready. The seller claims the BNB, and the contract only pays for `a`. Now `a` is public, and the buyer holds the whole key.
6. If the swap stops, the buyer's refund only works with `b`. Then the seller holds the whole key and takes the ZEC back.

So the ZEC always follows the BNB. The contract checks a secret with one `ecrecover` call.

```
 seller (a)                     BNB Chain                      buyer (b)
     |<------- points and proofs, exchanged off chain -------------->|
     |                         open(BNB, A, B) <---------------------|
     |--- ZEC to key a+b (shielded) -------------------------------->|
     |                         setReady() <--------------------------|
     |--- claim(a) ----------> pays the seller, publishes a -------->|
     |                                         ZEC moves with a+b <--|
```

### Deadlines

| Time | Who can act |
|---|---|
| Before `readyBy`, not ready | Buyer can refund |
| Ready, or after `readyBy` | Seller can claim |
| After `refundAfter` | Only the buyer can refund |

The windows never overlap. A fuzz test checks this.

### What you have to trust

- **Not the desk.** The other side in the demo is a small service. The browser creates the user's secret, checks the proof, the terms and the lock on two BNB Chain nodes, scans Zcash itself, and signs the claim itself.
- **You must come back in time.** A seller who has paid the ZEC has to claim before `refundAfter` (3 hours in the demo). Otherwise the buyer can refund. The page claims on its own while it is open.
- **If nobody acts, the money waits.** A side that disappears for good before revealing its secret can leave the ZEC stuck. The buyer's locked BNB is what makes this expensive.
- **The page itself.** As with any web wallet, a changed page could steal a secret. Run it locally if that matters to you.

### What others can see

| | Zcash | BNB Chain |
|---|---|---|
| Amount | hidden | visible, in BNB |
| Parties | hidden | funder and payout address |
| Link between the chains | none stored | none stored |

The other side of the swap knows both amounts and can watch the shared address, but not where the ZEC goes afterwards. Timing can still give hints to someone who watches both chains.

With "Hide my IP address" on, every request of the page goes through the Nym mixnet: the desk API, the Zcash blocks and the BNB Chain nodes. If the mixnet fails, requests fail. They never fall back. Every visit uses a new Nym identity and entry node. Three things stay direct: loading the page itself, setting up the Nym connection, and the connections that a wallet makes on its own. Noir Wallet has a Nym setting for those.

## Evidence

All on mainnet, all run through the web page. Both sides of these swaps belonged to us.

| Swap | Step | Transaction |
|---|---|---|
| ZEC to BNB, paid with Noir Wallet | ZEC to the shared address | [`b03a0c7a…665878`](https://blockchair.com/zcash/transaction/b03a0c7ae48d8440ad6bca4bd7d09a93ed9cbf19ad5813fa7216bdf6cb665878) |
| | BNB claimed | [`0x9f6e7cb2…068b48`](https://bscscan.com/tx/0x9f6e7cb21efcb58f61c608ea0fcd9488ecf5ae9b22a53ede4887e45102068b48) |
| BNB to ZEC, both sides in Noir Wallet | BNB locked | [`0x1245fb70…431c4d`](https://bscscan.com/tx/0x1245fb705dc5a5780d3da30708ed55f837bf51365e70171825bad94d2c431c4d) |
| | ZEC taken by the user | [`0355ed0f…c24c3a`](https://blockchair.com/zcash/transaction/0355ed0fd9ee9d23022baeec57defb7d5d3e308299ded0c3c3783b7159c24c3a) |
| Called off | BNB back | [`0xc7d0437e…86d828`](https://bscscan.com/tx/0xc7d0437e3829a9c447f4dafae81e46e3173f90b0138f528fb6f6d2bc6686d828) |
| | ZEC back | [`0f9adef6…2dc88d`](https://blockchair.com/zcash/transaction/0f9adef6a844b7e59853ad628f9aa89891dec7665665a897e820cc2ae72dc88d) |
| ZEC to BNB over the mixnet | BNB claimed | [`0x1d20b991…7eb699`](https://bscscan.com/tx/0x1d20b9912842abdb3dfd09960a4db79b12778dfae1bbcb14cb2410ff977eb699) |

`runs/` holds the records of two earlier command line swaps against the first version of the contract. The second version also stores the revealed secret, because public nodes delete old events.

## Try it

**Sell ZEC:** open https://halfkey.lspx.org, enter any BNB Chain address, press *Start swap* and pay with Noir Wallet or scan the code with any wallet that sends shielded ZEC. It takes about three minutes, mostly Zcash confirmations.

**Buy ZEC:** choose *BNB to ZEC*, enter a unified address (`u1…`) and lock the BNB with Noir Wallet, MetaMask or another browser wallet.

## Run it yourself

You need Rust, Node 22 and, for the contract, Foundry.

```sh
cd core && cargo build --release && cargo test --release   # keys, proofs, Zcash
cd ../contracts && forge test                              # contract
cd ../web && npm install && npm run build                  # page
cd ../server && npm install
DATA_DIR=./data HALFKEY=../core/target/release/halfkey npm start
```

Then open http://localhost:8787. On first start the desk creates its own wallets in `DATA_DIR`. `/api/config` shows both addresses. Send them a little BNB and shielded ZEC and swaps open.

The WebAssembly build is already in `web/pkg`. To rebuild it you need clang and wasm-bindgen 0.2.130:

```sh
cd core && cargo build --release --lib --no-default-features --target wasm32-unknown-unknown
wasm-bindgen --target web --out-dir ../web/pkg target/wasm32-unknown-unknown/release/halfkey.wasm
```

## Use it in your own app

- **A wallet or exchange front end** can speak to any desk through the API in `server/server.mjs`: `POST /api/swaps` returns the counterparty's proof and terms, the rest happens on chain.
- **Two people** can swap without a desk: `cli/swap.mjs` runs both roles by exchanging one file each.
- **BEP-20 tokens** work in the contract as well (tested in Foundry, not offered in the demo), so USDT or FDUSD against ZEC is possible.
- **Noir Wallet** is connected through the [Zcash Wallet Adapter](https://www.npmjs.com/package/@rhea-finance/zcash-wallet-adapter), see `web/src/app.js`. It holds ZEC and BNB, so this one extension covers both directions. Tested with version 2.3.0.

## Layout

| Folder | Content |
|---|---|
| `contracts` | `HalfkeySwap.sol` and tests |
| `core` | Rust: key splitting, proof across both curves, Zcash scanning and spending, WebAssembly interface |
| `web` | The page |
| `server` | The desk that takes the other side |
| `cli` | Swaps from the command line |

## Next

An independent review of the proof and the contract, several desks that compete on price, USDT, and larger limits after that.

MIT licensed.
