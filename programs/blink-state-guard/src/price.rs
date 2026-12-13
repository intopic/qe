//! Tarifa e mbrojtjes në USD: konvertohet në lamports me çmimin SOL/USD të Pyth (llogaria "sponsored"
//! e push oracle-it, e njëjta adresë në Mainnet dhe Devnet). Nëse çmimi mungon, është i vjetër ose
//! i pasigurt, përdoret tarifa rezervë në lamports nga konfigurimi, që mbrojtja të mos ndalet kurrë.
//!
//! Formati `PriceUpdateV2` (Anchor, Borsh) me `VerificationLevel::Full`:
//! ```text
//! 0..8    discriminator  sha256("account:PriceUpdateV2")[..8]
//! 8..40   write_authority
//! 40      verification_level = 1 (Full)
//! 41..73  feed_id
//! 73..81  price i64 · 81..89 conf u64 · 89..93 exponent i32 · 93..101 publish_time i64
//! ```

use crate::{error::GuardError, layout::Config, verify::Account};

/// rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ — Pyth Solana Receiver (pronari i llogarive të çmimit).
pub const PYTH_RECEIVER_ID: [u8; 32] = [
    0x0c, 0xb7, 0xfa, 0xbb, 0x52, 0xf7, 0xa6, 0x48, 0xbb, 0x5b, 0x31, 0x7d, 0x9a, 0x01, 0x8b, 0x90,
    0x57, 0xcb, 0x02, 0x47, 0x74, 0xfa, 0xfe, 0x01, 0xe6, 0xc4, 0xdf, 0x98, 0xcc, 0x38, 0x58, 0x81,
];
/// 7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE — PDA e push oracle-it (shard 0, feed SOL/USD).
pub const SOL_USD_PRICE_ACCOUNT: [u8; 32] = [
    0x60, 0x31, 0x47, 0x04, 0x34, 0x0d, 0xed, 0xdf, 0x37, 0x1f, 0xd4, 0x24, 0x72, 0x14, 0x8f, 0x24,
    0x8e, 0x9d, 0x1a, 0x6d, 0x1a, 0x5e, 0xb2, 0xac, 0x3a, 0xcd, 0x8b, 0x7f, 0xd5, 0xd6, 0xb2, 0x43,
];
/// Feed ID i Pyth për SOL/USD.
pub const SOL_USD_FEED_ID: [u8; 32] = [
    0xef, 0x0d, 0x8b, 0x6f, 0xda, 0x2c, 0xeb, 0xa4, 0x1d, 0xa1, 0x5d, 0x40, 0x95, 0xd1, 0xda, 0x39,
    0x2a, 0x0d, 0x2f, 0x8e, 0xd0, 0xc6, 0xc7, 0xbc, 0x0f, 0x4c, 0xfa, 0xc8, 0xc2, 0x80, 0xb5, 0x6d,
];
pub const PRICE_UPDATE_V2_DISCRIMINATOR: [u8; 8] = [34, 241, 35, 99, 157, 126, 244, 205];
const VERIFICATION_FULL: u8 = 1;
const PRICE_DATA_MIN_LEN: usize = 101;

/// Çmimi më i vjetër se kaq nuk përdoret (sekonda).
pub const MAX_PRICE_AGE_SECS: i64 = 300;
/// Pasiguria (conf / price) mbi këtë kufi → tarifa rezervë (bps).
pub const MAX_CONF_BPS: u128 = 200;

/// Çmimi SOL/USD si `price · 10^exponent`, nëse llogaria është e vlefshme, e freskët dhe e sigurt.
fn sol_usd<A: Account>(price_account: &A, now: i64) -> Option<(u128, u32)> {
    let d = price_account.data();
    if price_account.owner() != PYTH_RECEIVER_ID
        || d.len() < PRICE_DATA_MIN_LEN
        || d[..8] != PRICE_UPDATE_V2_DISCRIMINATOR
        || d[40] != VERIFICATION_FULL
        || d[41..73] != SOL_USD_FEED_ID
    {
        return None;
    }
    let price = i64::from_le_bytes(d[73..81].try_into().ok()?);
    let conf = u64::from_le_bytes(d[81..89].try_into().ok()?);
    let exponent = i32::from_le_bytes(d[89..93].try_into().ok()?);
    let publish_time = i64::from_le_bytes(d[93..101].try_into().ok()?);
    if price <= 0 || !(-18..=0).contains(&exponent) || now.saturating_sub(publish_time) > MAX_PRICE_AGE_SECS {
        return None;
    }
    let price = price as u128;
    if (conf as u128) * 10_000 > price * MAX_CONF_BPS {
        return None;
    }
    Some((price, exponent.unsigned_abs()))
}

/// Tarifa në lamports për këtë transaksion. Llogaria e çmimit duhet të jetë adresa zyrtare
/// (ndryshe gabim); përmbajtja e saj e pavlefshme ose e vjetër çon te tarifa rezervë.
pub fn protection_fee<A: Account>(cfg: &Config, price_account: &A, now: i64) -> Result<u64, GuardError> {
    if price_account.key() != &SOL_USD_PRICE_ACCOUNT {
        return Err(GuardError::InvalidPriceAccount);
    }
    if cfg.fee_usd_micros == 0 {
        return Ok(cfg.fallback_fee_lamports as u64);
    }
    let Some((price, neg_exp)) = sol_usd(price_account, now) else {
        return Ok(cfg.fallback_fee_lamports as u64);
    };
    // lamports = USD · 1e9 / (price · 10^-e) = fee_usd_micros · 1e3 · 10^e / price
    let lamports = (cfg.fee_usd_micros as u128) * 1_000 * 10u128.pow(neg_exp) / price;
    Ok(lamports.min(crate::layout::MAX_FEE_LAMPORTS as u128) as u64)
}
