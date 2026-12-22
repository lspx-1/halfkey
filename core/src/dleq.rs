//! Proof that a Pallas point and a secp256k1 point hide the same integer below 2^252.
//!
//! The groups have different orders, so a plain Chaum-Pedersen proof does not apply. Instead the
//! integer is committed bit by bit on both curves. For every bit an OR proof shows that both
//! commitments hold the same value, 0 or 1. The blinding factors are chosen so that the weighted
//! sums collapse to the claimed points, and a Schnorr proof on each curve shows that nothing but
//! the base point is left in them. Follows the idea of MRL-0010, with both curves bound by one
//! challenge.
use crate::keys::{base_pallas, rng, Half, BITS};
use anyhow::{ensure, Context, Result};
use ff::{Field, PrimeField};
use group::{Group, GroupEncoding};
use k256::elliptic_curve::{ff::{Field as _, PrimeField as _}, group::{Group as _, GroupEncoding as _}, hash2curve::{ExpandMsgXmd, GroupDigest}};
use k256::{ProjectivePoint as S, Scalar as Ss, Secp256k1};
use pasta_curves::arithmetic::CurveExt;
use pasta_curves::pallas::{Point as P, Scalar as Ps};
use rand::Rng;

const DST: &str = "Halfkey-DLEQ-v1";
const BIT_LEN: usize = 32 + 33 + 16 + 4 * 32;
const HEAD: usize = 16 + 64;
pub const PROOF_LEN: usize = HEAD + BITS * BIT_LEN;

fn h_pallas() -> P { P::hash_to_curve(DST)(b"H") }
fn h_secp() -> S { Secp256k1::hash_from_bytes::<ExpandMsgXmd<sha2_010::Sha256>>(&[b"H"], &[DST.as_bytes()]).unwrap() }

fn ps(e: &[u8; 16]) -> Ps { Ps::from_u128(u128::from_le_bytes(*e)) }
fn ss(e: &[u8; 16]) -> Ss { Ss::from(u128::from_le_bytes(*e)) }
fn xor(a: &[u8; 16], b: &[u8; 16]) -> [u8; 16] { core::array::from_fn(|i| a[i] ^ b[i]) }
fn rand_p() -> Ps { Ps::random(&mut rng()) }
fn rand_s() -> Ss {
    loop {
        let mut b = [0u8; 32];
        rng().fill_bytes(&mut b);
        if let Some(s) = Option::<Ss>::from(Ss::from_repr(b.into())) { return s; }
    }
}
fn sb(p: &S) -> [u8; 33] { p.to_bytes().into() }

struct Transcript(blake2b_simd::State);
impl Transcript {
    fn new(context: &[u8], x: &P, y: &S) -> Self {
        let mut h = blake2b_simd::Params::new().hash_length(16).personal(b"Halfkey_DLEQ_v1_").to_state();
        h.update(&(context.len() as u64).to_le_bytes()).update(context).update(&x.to_bytes()).update(&sb(y));
        Transcript(h)
    }
    fn p(&mut self, p: &P) { self.0.update(&p.to_bytes()); }
    fn s(&mut self, p: &S) { self.0.update(&sb(p)); }
    fn end(self) -> [u8; 16] { self.0.finalize().as_bytes().try_into().unwrap() }
}

/// `context` ties the proof to one swap and one role, so it cannot be replayed by the other side.
pub fn prove(secret: &Half, context: &[u8]) -> Vec<u8> {
    let (g, h, g2, h2) = (base_pallas(), h_pallas(), S::GENERATOR, h_secp());
    let bit = |i: usize| secret.0[i / 8] >> (i % 8) & 1 == 1;

    // Blinding factors with sum(2^i * r_i) = 0: the first one absorbs the rest.
    let mut r: Vec<Ps> = (0..BITS).map(|_| rand_p()).collect();
    let mut q: Vec<Ss> = (0..BITS).map(|_| rand_s()).collect();
    let (mut wp, mut wq, mut sp, mut sq) = (Ps::ONE, Ss::ONE, Ps::ZERO, Ss::ZERO);
    for i in 1..BITS {
        wp = wp.double(); wq = wq.double();
        sp += wp * r[i]; sq += wq * q[i];
    }
    r[0] = -sp; q[0] = -sq;

    let mut t = Transcript::new(context, &secret.point_pallas(), &secret.point_secp());
    let (kx, ky) = (rand_p(), rand_s());
    t.p(&(g * kx)); t.s(&(g2 * ky));

    struct Bit { c: P, d: S, kp: Ps, ks: Ss, ef: [u8; 16], zp: Ps, zs: Ss }
    let bits: Vec<Bit> = (0..BITS).map(|i| {
        let b = bit(i);
        let (mut c, mut d) = (h * r[i], h2 * q[i]);
        if b { c += g; d += g2; }
        let (kp, ks, zp, zs) = (rand_p(), rand_s(), rand_p(), rand_s());
        let mut ef = [0u8; 16];
        rng().fill_bytes(&mut ef);
        // Statement of the branch that is false is simulated.
        let (cf, df) = if b { (c, d) } else { (c - g, d - g2) };
        let fake = (h * zp - cf * ps(&ef), h2 * zs - df * ss(&ef));
        let real = (h * kp, h2 * ks);
        let (a0, a1) = if b { (fake, real) } else { (real, fake) };
        t.p(&c); t.s(&d); t.p(&a0.0); t.s(&a0.1); t.p(&a1.0); t.s(&a1.1);
        Bit { c, d, kp, ks, ef, zp, zs }
    }).collect();
    let e = t.end();

    let mut out = Vec::with_capacity(PROOF_LEN);
    out.extend(e);
    out.extend((kx + ps(&e) * secret.pallas()).to_repr());
    out.extend((ky + ss(&e) * secret.secp()).to_repr());
    for (i, x) in bits.iter().enumerate() {
        let er = xor(&e, &x.ef);
        let real = (x.kp + ps(&er) * r[i], x.ks + ss(&er) * q[i]);
        let (e0, z0, z1) = if bit(i) { (x.ef, (x.zp, x.zs), real) } else { (er, real, (x.zp, x.zs)) };
        out.extend(x.c.to_bytes()); out.extend(sb(&x.d)); out.extend(e0);
        for z in [z0, z1] { out.extend(z.0.to_repr()); out.extend(z.1.to_repr()); }
    }
    out
}

pub fn verify(x: &P, y: &S, context: &[u8], proof: &[u8]) -> Result<()> {
    ensure!(proof.len() == PROOF_LEN, "proof has the wrong length");
    ensure!(!bool::from(x.is_identity()) && !bool::from(y.is_identity()), "identity point");
    let (g, h, g2, h2) = (base_pallas(), h_pallas(), S::GENERATOR, h_secp());
    let pp = |b: &[u8]| Option::<P>::from(P::from_bytes(b.try_into().unwrap())).context("bad Pallas point");
    let sp = |b: &[u8]| { let a: [u8; 33] = b.try_into().unwrap(); Option::<S>::from(S::from_bytes(&a.into())).context("bad secp256k1 point") };
    let pz = |b: &[u8]| Option::<Ps>::from(Ps::from_repr(b.try_into().unwrap())).context("bad Pallas scalar");
    let sz = |b: &[u8]| { let a: [u8; 32] = b.try_into().unwrap(); Option::<Ss>::from(Ss::from_repr(a.into())).context("bad secp256k1 scalar") };

    let e: [u8; 16] = proof[..16].try_into().unwrap();
    let mut t = Transcript::new(context, x, y);
    t.p(&(g * pz(&proof[16..48])? - *x * ps(&e)));
    t.s(&(g2 * sz(&proof[48..80])? - *y * ss(&e)));
    let (mut sum_p, mut sum_s, mut wp, mut ws) = (P::identity(), S::IDENTITY, Ps::ONE, Ss::ONE);
    for b in proof[HEAD..].chunks_exact(BIT_LEN) {
        let (c, d) = (pp(&b[..32])?, sp(&b[32..65])?);
        let e0: [u8; 16] = b[65..81].try_into().unwrap();
        let e1 = xor(&e, &e0);
        t.p(&c); t.s(&d);
        t.p(&(h * pz(&b[81..113])? - c * ps(&e0)));
        t.s(&(h2 * sz(&b[113..145])? - d * ss(&e0)));
        t.p(&(h * pz(&b[145..177])? - (c - g) * ps(&e1)));
        t.s(&(h2 * sz(&b[177..209])? - (d - g2) * ss(&e1)));
        sum_p += c * wp; sum_s += d * ws;
        wp = wp.double(); ws = ws.double();
    }
    ensure!(sum_p == *x && sum_s == *y, "bits do not add up to the points");
    ensure!(t.end() == e, "challenge mismatch");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accepts_equal_and_rejects_everything_else() {
        let (a, b) = (Half::random(), Half::random());
        let p = prove(&a, b"seller");
        assert_eq!(p.len(), PROOF_LEN);
        verify(&a.point_pallas(), &a.point_secp(), b"seller", &p).unwrap();
        assert!(verify(&a.point_pallas(), &b.point_secp(), b"seller", &p).is_err());
        assert!(verify(&b.point_pallas(), &a.point_secp(), b"seller", &p).is_err());
        assert!(verify(&a.point_pallas(), &a.point_secp(), b"buyer", &p).is_err());
        for i in [0, 20, 50, 85, 120, 150, 170, 200, 230, PROOF_LEN - 1] {
            let mut q = p.clone();
            q[i] ^= 1;
            assert!(verify(&a.point_pallas(), &a.point_secp(), b"seller", &q).is_err(), "byte {i}");
        }
    }
    #[test]
    fn edge_values() {
        let mut one = [0u8; 32]; one[0] = 1;
        let mut max = [0xff; 32]; max[31] = 0x0f;
        for v in [one, max] {
            let a = Half::from_le(v).unwrap();
            verify(&a.point_pallas(), &a.point_secp(), b"", &prove(&a, b"")).unwrap();
        }
        assert!(Half::from_le([0xff; 32]).is_err() && Half::from_le([0; 32]).is_err());
    }
    #[test]
    fn evm_address_matches_known_vector() {
        // Private key 1 has a well known address.
        let mut one = [0u8; 32]; one[0] = 1;
        let a = Half::from_le(one).unwrap();
        assert_eq!(hex::encode(crate::keys::evm_address(&a.point_secp())), "7e5f4552091a69125d5dfcb7b8c2659029395bdf");
    }
}
