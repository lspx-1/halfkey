//! What the two sides exchange, and what each side checks before it moves money.
use crate::{dleq, keys::*};
use anyhow::{ensure, Context, Result};
use group::GroupEncoding;
use orchard::keys::FullViewingKey;
use pasta_curves::pallas;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, PartialEq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role { Seller, Buyer }

impl Role {
    pub fn other(self) -> Role { if self == Role::Seller { Role::Buyer } else { Role::Seller } }
}

/// Stays on the owner's machine.
#[derive(Serialize, Deserialize)]
pub struct Private { pub role: Role, pub session: String, pub secret: String, pub seed: String }

/// Sent to the other side. The seed gives access to the viewing key, so the channel should be private.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Hello { pub role: Role, pub session: String, pub pallas: String, pub secp: String, pub evm_point: String, pub seed: String, pub proof: String }

fn arr<const N: usize>(s: &str) -> Result<[u8; N]> {
    hex::decode(s.trim_start_matches("0x"))?.try_into().ok().context("wrong length")
}
fn context(role: Role, session: &str) -> Vec<u8> { format!("{role:?}/{session}").into_bytes() }

impl Private {
    pub fn new(role: Role, session: &str) -> Self {
        Private { role, session: session.into(), secret: hex::encode(Half::random().to_be()), seed: hex::encode(Half::random().0) }
    }
    pub fn half(&self) -> Result<Half> { Half::from_be(arr(&self.secret)?) }
    /// The point the contract compares my secret with.
    pub fn hello_point(&self) -> Result<String> { Ok(format!("0x{}", hex::encode(evm_address(&self.half()?.point_secp())))) }
    pub fn hello(&self) -> Result<Hello> {
        let h = self.half()?;
        let secp = h.point_secp();
        Ok(Hello {
            role: self.role, session: self.session.clone(),
            pallas: hex::encode(h.point_pallas().to_bytes()),
            secp: hex::encode(k256::elliptic_curve::group::GroupEncoding::to_bytes(&secp)),
            evm_point: format!("0x{}", hex::encode(evm_address(&secp))),
            seed: self.seed.clone(),
            proof: hex::encode(dleq::prove(&h, &context(self.role, &self.session))),
        })
    }
}

impl Hello {
    /// Checks that the point on BNB Chain and the point in the Zcash key hide the same secret.
    pub fn verify(&self, role: Role, session: &str) -> Result<pallas::Point> {
        ensure!(self.role == role && self.session == session, "message belongs to another swap or role");
        let x = Option::<pallas::Point>::from(pallas::Point::from_bytes(&arr(&self.pallas)?)).context("bad Pallas point")?;
        let raw: [u8; 33] = arr(&self.secp)?;
        let y = Option::<k256::ProjectivePoint>::from(<k256::ProjectivePoint as k256::elliptic_curve::group::GroupEncoding>::from_bytes(&raw.into())).context("bad secp256k1 point")?;
        ensure!(self.evm_point.eq_ignore_ascii_case(&format!("0x{}", hex::encode(evm_address(&y)))), "contract point does not match");
        dleq::verify(&x, &y, &context(role, session), &hex::decode(&self.proof)?)?;
        Ok(x)
    }
}

/// The shared viewing key, after checking the other side's proof.
pub fn shared_view(me: &Private, them: &Hello) -> Result<FullViewingKey> {
    let theirs = them.verify(me.role.other(), &me.session)?;
    let mine = me.half()?.point_pallas();
    let (s, t) = (arr(&me.seed)?, arr(&them.seed)?);
    match me.role {
        Role::Seller => joint_fvk(&mine, &theirs, &s, &t),
        Role::Buyer => joint_fvk(&theirs, &mine, &t, &s),
    }
}

/// Once the other secret is public on BNB Chain, one side holds the whole spend key.
pub fn shared_spend(me: &Private, them: &Hello, revealed: &str) -> Result<orchard::primitives::redpallas::SigningKey<orchard::primitives::redpallas::SpendAuth>> {
    let r = Half::from_be(arr(revealed)?)?;
    joint_ask(&me.half()?, &r, &shared_view(me, them)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn both_sides_see_one_address_and_either_reveal_unlocks_it() {
        let (s, b) = (Private::new(Role::Seller, "x"), Private::new(Role::Buyer, "x"));
        let (hs, hb) = (s.hello().unwrap(), b.hello().unwrap());
        let v = shared_view(&s, &hb).unwrap();
        assert_eq!(v.to_bytes(), shared_view(&b, &hs).unwrap().to_bytes());
        shared_spend(&b, &hs, &s.secret).unwrap();
        shared_spend(&s, &hb, &b.secret).unwrap();
        assert!(shared_spend(&s, &hb, &s.secret).is_err());
    }
    #[test]
    fn rejects_mixed_up_messages() {
        let s = Private::new(Role::Seller, "x");
        let (b, c) = (Private::new(Role::Buyer, "x"), Private::new(Role::Buyer, "x"));
        let (hb, hc) = (b.hello().unwrap(), c.hello().unwrap());
        assert!(shared_view(&s, &Hello { evm_point: hc.evm_point.clone(), ..hb.clone() }).is_err());
        assert!(shared_view(&s, &Hello { pallas: hc.pallas, ..hb.clone() }).is_err());
        assert!(shared_view(&s, &Hello { session: "y".into(), ..hb.clone() }).is_err());
        assert!(shared_view(&s, &Hello { role: Role::Seller, ..hb }).is_err());
        assert!(shared_view(&s, &s.hello().unwrap()).is_err());
    }
}
