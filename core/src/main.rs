use anyhow::{Context, Result};
use halfkey::{chain, keys::*, net as lwd, swap::*};
use serde_json::{json, Value};
use std::fs;

fn json_file<T: serde::de::DeserializeOwned>(p: &str) -> Result<T> { Ok(serde_json::from_str(&fs::read_to_string(p).with_context(|| p.to_string())?)?) }

/// hello <seller|buyer> <session> <private-file>: creates a half key and prints the message for the other side.
fn hello(arg: &[String]) -> Result<()> {
    let [role, session, file] = arg else { anyhow::bail!("hello <seller|buyer> <session> <private-file>") };
    let p = Private::new(serde_json::from_value(json!(role))?, session);
    let f = fs::OpenOptions::new().write(true).create_new(true).open(file).context("file already exists")?;
    serde_json::to_writer(f, &p)?;
    println!("{}", serde_json::to_string(&p.hello()?)?);
    Ok(())
}

/// Plain test wallet: both halves in one file.
fn load(path: &str) -> Result<(Half, Half, orchard::keys::FullViewingKey, u32)> {
    let v: Value = serde_json::from_str(&fs::read_to_string(path)?)?;
    let h = |k: &str| -> Result<[u8; 32]> { Ok(hex::decode(v[k].as_str().context("field missing")?)?.try_into().ok().context("length")?) };
    let (a, b) = (Half::from_be(h("a")?)?, Half::from_be(h("b")?)?);
    let fvk = joint_fvk(&a.point_pallas(), &b.point_pallas(), &h("seedA")?, &h("seedB")?)?;
    Ok((a, b, fvk, v["birthday"].as_u64().context("birthday")? as u32))
}

#[tokio::main]
async fn main() -> Result<()> {
    let arg: Vec<String> = std::env::args().skip(1).collect();
    if arg.first().map(String::as_str) == Some("hello") { return hello(&arg[1..]); }
    let g = |i: usize| arg.get(i).map(String::as_str).context("argument missing, see README");
    let (net, url) = chain::network(g(0)?)?;
    let mut c = lwd::connect(&std::env::var("LIGHTWALLETD").unwrap_or(url.into())).await?;
    let out = match g(1)? {
        "info" => lwd::info(&mut c).await?,
        "new" => {
            let s = || hex::encode(Half::random().to_be());
            let birthday = lwd::tip(&mut c).await? - 1;
            fs::OpenOptions::new().write(true).create_new(true).open(g(2)?).context("file already exists")?;
            fs::write(g(2)?, json!({"a": s(), "b": s(), "seedA": s(), "seedB": s(), "birthday": birthday}).to_string())?;
            json!({"address": chain::encode(&net, address(&load(g(2)?)?.2)), "birthday": birthday})
        }
        "address" => json!({"address": chain::encode(&net, address(&load(g(2)?)?.2))}),
        "balance" => {
            let w = load(g(2)?)?;
            let s = lwd::scan(&mut c, &w.2, w.3).await?;
            json!({"tip": s.tip, "zatoshi": s.balance(1), "notes": s.notes.iter().map(|n| json!({"value": n.note.value().inner(), "height": n.height, "txid": n.txid, "spentIn": n.spent_in})).collect::<Vec<_>>()})
        }
        "send" => {
            let w = load(g(2)?)?;
            let s = lwd::scan(&mut c, &w.2, w.3).await?;
            let amount = match g(4)? { "all" => None, n => Some(n.parse()?) };
            let (raw, id, sent) = chain::spend(net, &s, 1, &w.2, &joint_ask(&w.0, &w.1, &w.2)?, chain::decode(&net, g(3)?)?, amount, arg.get(5).map_or("", |m| m))?;
            lwd::send(&mut c, raw).await?;
            json!({"txid": id, "sent": sent})
        }
        // lock <private> <their-hello> [from-height]: the shared address and what has arrived there
        "lock" => {
            let (me, them): (Private, Hello) = (json_file(g(2)?)?, json_file(g(3)?)?);
            let fvk = shared_view(&me, &them)?;
            let mut o = json!({"address": chain::encode(&net, address(&fvk)), "theirPoint": them.evm_point, "myPoint": me.hello()?.evm_point});
            if let Ok(from) = g(4) {
                let s = lwd::scan(&mut c, &fvk, from.parse()?).await?;
                o["tip"] = json!(s.tip);
                o["notes"] = json!(s.notes.iter().map(|n| json!({"value": n.note.value().inner(), "confirmations": s.tip + 1 - n.height, "height": n.height, "txid": n.txid, "spentIn": n.spent_in})).collect::<Vec<_>>());
            }
            o
        }
        // fetch <from-height> <file>: compact blocks for the browser wallet
        "fetch" => {
            let (data, tip) = lwd::fetch(&mut c, g(2)?.parse()?).await?;
            fs::write(g(3)?, &data)?;
            json!({"tip": tip, "bytes": data.len()})
        }
        // broadcast <hex transaction>
        "broadcast" => { lwd::send(&mut c, hex::decode(g(2)?)?).await?; json!({"ok": true}) }
        // sweep <private> <their-hello> <from-height> <revealed-secret> <to>
        "sweep" => {
            let (me, them): (Private, Hello) = (json_file(g(2)?)?, json_file(g(3)?)?);
            let (fvk, ask) = (shared_view(&me, &them)?, shared_spend(&me, &them, g(5)?)?);
            let s = lwd::scan(&mut c, &fvk, g(4)?.parse()?).await?;
            let (raw, id, sent) = chain::spend(net, &s, 1, &fvk, &ask, chain::decode(&net, g(6)?)?, None, "")?;
            lwd::send(&mut c, raw).await?;
            json!({"txid": id, "sent": sent})
        }
        x => anyhow::bail!("unknown command {x}"),
    };
    println!("{}", serde_json::to_string_pretty(&out)?);
    Ok(())
}
