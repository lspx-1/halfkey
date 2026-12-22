//! Split spend authority: ask = ±(a + b) on Pallas, with a and b also living on secp256k1.
use anyhow::{ensure, Context, Result};
use ff::{Field, FromUniformBytes, PrimeField};
use group::{Group, GroupEncoding};
use k256::elliptic_curve::{ff::PrimeField as _, sec1::ToEncodedPoint};
use orchard::keys::{FullViewingKey, Scope};
use orchard::primitives::redpallas::{SigningKey, SpendAuth, VerificationKey};
use pasta_curves::pallas;
use rand::{rand_core::UnwrapErr, rngs::SysRng, Rng};
use sha3::{Digest, Keccak256};

pub type SysRand = UnwrapErr<SysRng>;
pub fn rng() -> SysRand { UnwrapErr(SysRng) }

/// Bits of a secret. 2^252 is below both group orders, so one integer serves both curves.
pub const BITS: usize = 252;

/// The Orchard SpendAuth base point: ak = [ask] G.
pub fn base_pallas() -> pallas::Point {
    let one = SigningKey::<SpendAuth>::try_from(pallas::Scalar::ONE.to_repr()).expect("1 is valid");
    let bytes: [u8; 32] = (&VerificationKey::from(&one)).into();
    pallas::Point::from_bytes(&bytes).unwrap()
}

/// One party's half of the spend key. Little-endian, below 2^252, never zero.
#[derive(Clone)]
pub struct Half(pub [u8; 32]);

impl Half {
    pub fn random() -> Self {
        let mut b = [0u8; 32];
        rng().fill_bytes(&mut b);
        b[31] &= 0x0f;
        Self::from_le(b).unwrap_or_else(|_| Self::random())
    }
    pub fn from_le(b: [u8; 32]) -> Result<Self> {
        ensure!(b[31] < 16 && b != [0; 32], "secret out of range");
        Ok(Half(b))
    }
    /// The form used in the contract: big-endian integer.
    pub fn to_be(&self) -> [u8; 32] { let mut b = self.0; b.reverse(); b }
    pub fn from_be(mut b: [u8; 32]) -> Result<Self> { b.reverse(); Self::from_le(b) }
    pub fn pallas(&self) -> pallas::Scalar { pallas::Scalar::from_repr(self.0).unwrap() }
    pub fn secp(&self) -> k256::Scalar { k256::Scalar::from_repr(self.to_be().into()).unwrap() }
    pub fn point_pallas(&self) -> pallas::Point { base_pallas() * self.pallas() }
    pub fn point_secp(&self) -> k256::ProjectivePoint { k256::ProjectivePoint::GENERATOR * self.secp() }
}

/// Ethereum address of a secp256k1 point, as `HalfkeySwap.pointOf` computes it.
pub fn evm_address(p: &k256::ProjectivePoint) -> [u8; 20] {
    let enc = p.to_affine().to_encoded_point(false);
    Keccak256::digest(&enc.as_bytes()[1..])[12..].try_into().unwrap()
}

/// The shared viewing key. Both parties contribute a seed, so both can watch the address.
/// Watching is all it allows.
pub fn joint_fvk(a: &pallas::Point, b: &pallas::Point, seed_a: &[u8; 32], seed_b: &[u8; 32]) -> Result<FullViewingKey> {
    let mut ak = a + b;
    ensure!(!bool::from(ak.is_identity()), "points cancel out");
    // Orchard wants the sign bit of ak clear. Negating ak just negates ask.
    if ak.to_bytes()[31] >> 7 == 1 { ak = -ak; }
    let wide = |tag: &[u8]| -> [u8; 64] {
        let mut h = blake2b_simd::Params::new().hash_length(64).personal(b"Halfkey_ViewKey_").to_state();
        h.update(tag).update(&ak.to_bytes()).update(seed_a).update(seed_b);
        *h.finalize().as_array()
    };
    let mut raw = [0u8; 96];
    raw[..32].copy_from_slice(&ak.to_bytes());
    raw[32..64].copy_from_slice(&pallas::Base::from_uniform_bytes(&wide(b"nk")).to_repr());
    raw[64..].copy_from_slice(&pallas::Scalar::from_uniform_bytes(&wide(b"rivk")).to_repr());
    FullViewingKey::from_bytes(&raw).context("viewing key rejected")
}

/// Recombines the halves. Fails unless they really open `fvk`.
pub fn joint_ask(a: &Half, b: &Half, fvk: &FullViewingKey) -> Result<SigningKey<SpendAuth>> {
    let sum = a.pallas() + b.pallas();
    for s in [sum, -sum] {
        let Ok(sk) = SigningKey::<SpendAuth>::try_from(s.to_repr()) else { continue };
        let ak: [u8; 32] = (&VerificationKey::from(&sk)).into();
        if ak == fvk.to_bytes()[..32] { return Ok(sk); }
    }
    anyhow::bail!("halves do not match the shared address")
}

pub fn address(fvk: &FullViewingKey) -> orchard::Address { fvk.address_at(0u32, Scope::External) }
