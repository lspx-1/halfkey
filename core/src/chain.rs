//! A wallet for one viewing key. It reads compact blocks from lightwalletd, keeps the witnesses
//! of its own notes and can sweep them. Swaps live for hours, so it scans from the swap's own
//! start height every time and needs no database.
use crate::keys::rng;
use anyhow::{anyhow, bail, ensure, Context, Result};
use incrementalmerkletree::{frontier::CommitmentTree, witness::IncrementalWitness};
use orchard::keys::{FullViewingKey, PreparedIncomingViewingKey, Scope};
use orchard::note_encryption::{CompactAction, IronwoodDomain};
use orchard::primitives::redpallas::{SigningKey, SpendAuth};
use orchard::tree::MerkleHashOrchard;
use orchard::Note;
use pczt::roles::{creator::Creator, io_finalizer::IoFinalizer, prover::Prover, signer::Signer, tx_extractor::TransactionExtractor};
use tonic::transport::{Channel, ClientTlsConfig, Endpoint};
use zcash_client_backend::proto::service::{compact_tx_streamer_client::CompactTxStreamerClient, BlockId, BlockRange, ChainSpec, Empty, RawTransaction};
use zcash_keys::address::{Address, UnifiedAddress};
use zcash_primitives::transaction::builder::{cached_orchard_proving_key, BuildConfig, Builder, BundlePadding};
use zcash_primitives::transaction::fees::zip317::FeeRule;
use zcash_protocol::consensus::{BlockHeight, Network, Parameters};
use zcash_protocol::memo::MemoBytes;
use zcash_protocol::value::Zatoshis;

pub type Client = CompactTxStreamerClient<Channel>;
const DEPTH: u8 = 32;

pub fn network(name: &str) -> Result<(Network, &'static str)> {
    Ok(match name {
        "main" => (Network::MainNetwork, "https://zec.rocks:443"),
        "test" => (Network::TestNetwork, "https://testnet.zec.rocks:443"),
        _ => bail!("network must be main or test"),
    })
}

pub async fn connect(url: &str) -> Result<Client> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let ch = Endpoint::from_shared(url.to_string())?
        .tls_config(ClientTlsConfig::new().with_webpki_roots())?
        .timeout(std::time::Duration::from_secs(120))
        .connect().await.with_context(|| format!("no connection to {url}"))?;
    Ok(CompactTxStreamerClient::new(ch).max_decoding_message_size(64 << 20))
}

pub async fn tip(c: &mut Client) -> Result<u32> {
    Ok(c.get_latest_block(ChainSpec::default()).await?.into_inner().height as u32)
}

pub async fn info(c: &mut Client) -> Result<serde_json::Value> {
    let i = c.get_lightd_info(Empty {}).await?.into_inner();
    Ok(serde_json::json!({"chain": i.chain_name, "height": i.block_height, "branch": i.consensus_branch_id, "server": i.version}))
}

pub fn encode(net: &Network, a: orchard::Address) -> String {
    Address::from(UnifiedAddress::from_receivers(Some(a), None, None, None, None).expect("has a receiver")).encode(net)
}

pub fn decode(net: &Network, s: &str) -> Result<orchard::Address> {
    match Address::decode(net, s) {
        Some(Address::Unified(u)) => u.orchard().copied().context("address has no Orchard receiver"),
        Some(_) => bail!("not a shielded unified address"),
        None => bail!("not an address of this network"),
    }
}

pub struct Found {
    pub note: Note,
    pub height: u32,
    pub txid: String,
    pub spent_in: Option<String>,
    witness: IncrementalWitness<MerkleHashOrchard, DEPTH>,
}

pub struct Scan { pub tip: u32, pub notes: Vec<Found> }

impl Scan {
    /// Unspent notes with at least `conf` confirmations.
    pub fn unspent(&self, conf: u32) -> impl Iterator<Item = &Found> {
        self.notes.iter().filter(move |n| n.spent_in.is_none() && self.tip + 1 >= n.height + conf)
    }
    pub fn balance(&self, conf: u32) -> u64 { self.unspent(conf).map(|n| n.note.value().inner()).sum() }
}

fn txid(raw: &[u8]) -> String { let mut b = raw.to_vec(); b.reverse(); hex::encode(b) }

/// Reads every block after `from` and returns the notes that `fvk` received.
pub async fn scan(c: &mut Client, fvk: &FullViewingKey, from: u32) -> Result<Scan> {
    let tip = tip(c).await?;
    let mut out = Scan { tip, notes: vec![] };
    if from >= tip { return Ok(out); }
    let state = c.get_tree_state(BlockId { height: from as u64, hash: vec![] }).await?.into_inner();
    let mut tree: CommitmentTree<MerkleHashOrchard, DEPTH> = state.ironwood_tree()?;
    let ivk = PreparedIncomingViewingKey::new(&fvk.to_ivk(Scope::External));
    let range = BlockRange {
        start: Some(BlockId { height: from as u64 + 1, hash: vec![] }),
        end: Some(BlockId { height: tip as u64, hash: vec![] }),
        ..Default::default()
    };
    let mut stream = c.get_block_range(range).await?.into_inner();
    let mut next = from + 1;
    while let Some(b) = stream.message().await? {
        ensure!(b.height as u32 == next, "server skipped block {next}");
        next += 1;
        for tx in &b.vtx {
            for a in &tx.ironwood_actions {
                let act = CompactAction::try_from(a).map_err(|_| anyhow!("malformed action"))?;
                for n in out.notes.iter_mut() {
                    if n.note.nullifier(fvk) == act.nullifier() { n.spent_in = Some(txid(&tx.txid)); }
                }
                let leaf = MerkleHashOrchard::from_cmx(&act.cmx());
                tree.append(leaf).map_err(|_| anyhow!("tree is full"))?;
                for n in out.notes.iter_mut() { n.witness.append(leaf).map_err(|_| anyhow!("tree is full"))?; }
                let domain = IronwoodDomain::for_compact_action(&act);
                if let Some((note, _)) = zcash_note_encryption::try_compact_note_decryption(&domain, &ivk, &act) {
                    let witness = IncrementalWitness::from_tree(tree.clone()).context("empty tree")?;
                    out.notes.push(Found { note, height: b.height as u32, txid: txid(&tx.txid), spent_in: None, witness });
                }
            }
        }
        if let Some(m) = &b.chain_metadata {
            ensure!(m.ironwood_commitment_tree_size as usize == tree.size(), "note tree out of step at block {}", b.height);
        }
    }
    ensure!(next == tip + 1, "server stopped before the tip");
    Ok(out)
}

/// Builds, proves and signs a transaction. `amount` None sends everything minus the fee.
pub fn spend(net: Network, scan: &Scan, conf: u32, fvk: &FullViewingKey, ask: &SigningKey<SpendAuth>, to: orchard::Address, amount: Option<u64>, memo: &str) -> Result<(Vec<u8>, String, u64)> {
    let notes: Vec<&Found> = scan.unspent(conf).collect();
    ensure!(!notes.is_empty(), "nothing to spend yet");
    let total: u64 = notes.iter().map(|n| n.note.value().inner()).sum();
    let anchor: orchard::Anchor = notes[0].witness.root().into();
    let make = |fee: u64| -> Result<_> {
        let mut b = Builder::new(net, BlockHeight::from_u32(scan.tip + 1), BuildConfig::Standard {
            sapling_anchor: None, orchard_anchor: None, ironwood_anchor: Some(anchor),
            orchard_padding: BundlePadding::DEFAULT, ironwood_padding: BundlePadding::DEFAULT,
        });
        for n in &notes {
            let path = n.witness.path().context("no witness")?;
            b.add_ironwood_spend::<std::convert::Infallible>(fvk.clone(), n.note, path.into()).map_err(|e| anyhow!("spend: {e:?}"))?;
        }
        let send = match amount { Some(a) => a, None => total.checked_sub(fee).context("balance does not cover the fee")? };
        let change = total.checked_sub(fee + send).context("balance does not cover amount and fee")?;
        let z = |v| Zatoshis::from_u64(v).map_err(|e| anyhow!("{e:?}"));
        let text = MemoBytes::from_bytes(memo.as_bytes()).map_err(|e| anyhow!("memo: {e:?}"))?;
        b.add_ironwood_output::<std::convert::Infallible>(Some(fvk.to_ovk(Scope::External)), to, z(send)?, text).map_err(|e| anyhow!("output: {e:?}"))?;
        if change > 0 {
            b.add_ironwood_output::<std::convert::Infallible>(Some(fvk.to_ovk(Scope::Internal)), crate::keys::address(fvk), z(change)?, MemoBytes::empty()).map_err(|e| anyhow!("change: {e:?}"))?;
        }
        Ok((b, send))
    };
    let fee: u64 = make(10_000)?.0.get_fee(&FeeRule::standard()).map_err(|e| anyhow!("fee: {e:?}"))?.into();
    let (b, sent) = make(fee)?;
    let parts = b.build_for_pczt(rng(), &FeeRule::standard()).map_err(|e| anyhow!("build: {e:?}"))?.pczt_parts;

    // Which actions spend our notes, and how their keys were randomized.
    let ours: Vec<_> = notes.iter().map(|n| n.note.nullifier(fvk)).collect();
    let todo: Vec<_> = parts.ironwood.as_ref().context("no bundle")?.actions().iter().enumerate()
        .filter(|(_, a)| ours.contains(a.spend().nullifier()))
        .map(|(i, a)| (i, a.spend().alpha().expect("fresh from the builder"))).collect();
    ensure!(todo.len() == notes.len(), "spends missing from the bundle");

    let p = Creator::build_from_parts(parts).map_err(|e| anyhow!("pczt: {e:?}"))?;
    let p = IoFinalizer::new(p).finalize_io(rng()).map_err(|e| anyhow!("io: {e:?}"))?;
    let pk = cached_orchard_proving_key(orchard::circuit::OrchardCircuitVersion::PostNu6_3);
    let p = Prover::new(p).map_err(|e| anyhow!("{e:?}"))?.create_ironwood_proof(rng(), pk).map_err(|e| anyhow!("proof: {e:?}"))?.finish();
    let mut s = Signer::new(p, net.network_type()).map_err(|e| anyhow!("signer: {e:?}"))?;
    for (i, alpha) in todo {
        let h = s.ironwood_sighash(i).map_err(|e| anyhow!("{e:?}"))?;
        s.apply_ironwood_signature(i, ask.randomize(&alpha).sign(rng(), &h)).map_err(|e| anyhow!("signature: {e:?}"))?;
    }
    let tx = TransactionExtractor::new(s.finish()).extract(rng()).map_err(|e| anyhow!("extract: {e:?}"))?;
    let mut raw = vec![];
    tx.write(&mut raw)?;
    Ok((raw, tx.txid().to_string(), sent))
}

pub async fn send(c: &mut Client, raw: Vec<u8>) -> Result<()> {
    let r = c.send_transaction(RawTransaction { data: raw, height: 0 }).await?.into_inner();
    ensure!(r.error_code == 0, "node refused the transaction: {} {}", r.error_code, r.error_message);
    Ok(())
}
