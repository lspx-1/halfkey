//! Talks to lightwalletd directly.
use crate::chain::Scan;
use anyhow::{ensure, Context, Result};
use orchard::keys::FullViewingKey;
use prost::Message;
use tonic::transport::{Channel, ClientTlsConfig, Endpoint};
use zcash_client_backend::proto::{compact_formats::CompactBlock, service::{compact_tx_streamer_client::CompactTxStreamerClient, BlockId, BlockRange, ChainSpec, Empty, RawTransaction, TreeState}};

pub type Client = CompactTxStreamerClient<Channel>;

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

/// Tree state after `from` and all later blocks, as length-prefixed protobuf messages.
///
/// With HALFKEY_CACHE set to a directory, blocks at least 100 deep are kept there, so a
/// wallet that has been open for weeks does not download them again.
pub async fn fetch(c: &mut Client, from: u32) -> Result<(Vec<u8>, u32)> {
    let tip = tip(c).await?;
    let file = std::env::var_os("HALFKEY_CACHE").map(|d| std::path::Path::new(&d).join(format!("{from}.blocks")));
    let (mut out, mut last) = (vec![], from);
    if let Some((data, height)) = file.as_ref().and_then(|f| std::fs::read(f).ok()).and_then(|d| last_height(&d).map(|h| (d, h))) {
        if height <= tip { (out, last) = (data, height); }
    }
    if out.is_empty() { out = c.get_tree_state(BlockId { height: from as u64, hash: vec![] }).await?.into_inner().encode_length_delimited_to_vec(); }
    let (cached, stable) = (last, tip.saturating_sub(100));
    let mut keep = out.len();
    if last < tip {
        let range = BlockRange {
            start: Some(BlockId { height: last as u64 + 1, hash: vec![] }),
            end: Some(BlockId { height: tip as u64, hash: vec![] }),
            ..Default::default()
        };
        let mut stream = c.get_block_range(range).await?.into_inner();
        while let Some(b) = stream.message().await? {
            b.encode_length_delimited(&mut out)?;
            if b.height as u32 <= stable { (keep, last) = (out.len(), b.height as u32); }
        }
    }
    if let Some(f) = file.filter(|_| last >= cached + 100) {
        let part = f.with_extension(std::process::id().to_string());
        std::fs::write(&part, &out[..keep])?;
        std::fs::rename(part, f)?;
    }
    Ok((out, tip))
}

/// Height of the last block in a cache file, None if it is damaged.
fn last_height(mut data: &[u8]) -> Option<u32> {
    let mut h = TreeState::decode_length_delimited(&mut data).ok()?.height;
    while !data.is_empty() { h = CompactBlock::decode_length_delimited(&mut data).ok()?.height; }
    Some(h as u32)
}

/// Reads every block after `from` and returns the notes that `fvk` received.
pub async fn scan(c: &mut Client, fvk: &FullViewingKey, from: u32) -> Result<Scan> {
    let (data, tip) = fetch(c, from).await?;
    let s = crate::chain::scan_bytes(fvk, &data)?;
    ensure!(s.tip >= tip.max(from), "server stopped before the tip");
    Ok(s)
}

pub async fn send(c: &mut Client, raw: Vec<u8>) -> Result<()> {
    let r = c.send_transaction(RawTransaction { data: raw, height: 0 }).await?.into_inner();
    ensure!(r.error_code == 0, "node refused the transaction: {} {}", r.error_code, r.error_message);
    Ok(())
}
