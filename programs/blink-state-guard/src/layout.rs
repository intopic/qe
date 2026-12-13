//! Formati binar i instruksioneve dhe i llogarisë së konfigurimit (zero-copy, pa alokime).
//!
//! ## `AssertPostState` (0x01)
//!
//! Llogaritë: `[0]` user (signer, writable), `[1]` Sysvar Instructions, `[2]` config PDA `["config"]`,
//! `[3]` treasury (writable), `[4]` System Program, `[5]` çmimi SOL/USD i Pyth, `[6..]` llogaritë token.
//!
//! ```text
//! 0      u8   discriminator  = 0x01
//! 1      u8   global_flags   bit0 check_last_ix, bit1 check_user_sys_owner
//! 2..10  u64  min_post_lamports (LE)
//! 10     u8   num_token_checks (0..=16)
//! 11..   N * 10 B token_checks[]:
//!          +0 u8  account_idx   (accounts[TOKEN_ACCOUNTS_BASE + idx])
//!          +1 u64 min_post_amount (LE)
//!          +9 u8  token_flags   bit0 require_user_owner, bit1 require_no_delegate,
//!                               bit2 require_no_close_auth, bit3 allow_closed_if_zero
//! ```
//! Gjatësia duhet të jetë saktësisht `11 + 10 * N`; bajtët tepër refuzohen.
//!
//! ## `InitConfig` (0x02) dhe `UpdateConfig` (0x03)
//!
//! ```text
//! 0     u8   discriminator
//! 1..5  u32  fallback_fee_lamports (LE), maksimumi MAX_FEE_LAMPORTS
//! 5..9  u32  fee_usd_micros (LE; 10_000 = 1 cent), maksimumi MAX_FEE_USD_MICROS; 0 = vetëm tarifa fikse
//! ```
//! InitConfig: `[0]` upgrade authority (signer, writable), `[1]` config PDA (writable), `[2]` treasury,
//! `[3]` ky program, `[4]` ProgramData i tij, `[5]` System Program.
//! UpdateConfig: `[0]` admini aktual (signer), `[1]` config PDA (writable), `[2]` treasury i ri,
//! `[3]` admini i ri (signer; mund të jetë i njëjti).
//!
//! ## Llogaria e konfigurimit (`CONFIG_LEN` = 74 B)
//!
//! ```text
//! 0       u8   CONFIG_DISCRIMINATOR
//! 1       u8   bump
//! 2..34   [32] admin
//! 34..66  [32] treasury
//! 66..70  u32  fallback_fee_lamports (LE): tarifa fikse kur çmimi i Pyth s'përdoret dot
//! 70..74  u32  fee_usd_micros (LE): tarifa në USD, e konvertuar me çmimin SOL/USD të Pyth
//! ```

use crate::error::GuardError;

pub const IX_ASSERT_POST_STATE: u8 = 0x01;
pub const IX_INIT_CONFIG: u8 = 0x02;
pub const IX_UPDATE_CONFIG: u8 = 0x03;
pub const CONFIG_IX_LEN: usize = 9;

// Pozicionet e llogarive të AssertPostState.
pub const ACC_USER: usize = 0;
pub const ACC_SYSVAR: usize = 1;
pub const ACC_CONFIG: usize = 2;
pub const ACC_TREASURY: usize = 3;
pub const ACC_SYSTEM: usize = 4;
pub const ACC_PRICE: usize = 5;
pub const TOKEN_ACCOUNTS_BASE: usize = 6;

pub const CONFIG_SEED: &[u8] = b"config";
pub const CONFIG_DISCRIMINATOR: u8 = 0xC0;
pub const CONFIG_LEN: usize = 74;
/// Kufi i sipërm i tarifës (0.01 SOL): edhe një admin i komprometuar s'mund të marrë më shumë.
pub const MAX_FEE_LAMPORTS: u64 = 10_000_000;
/// Kufi i sipërm i tarifës në USD ($0.10).
pub const MAX_FEE_USD_MICROS: u32 = 100_000;
pub const HEADER_LEN: usize = 11;
pub const TOKEN_CHECK_LEN: usize = 10;
pub const MAX_TOKEN_CHECKS: usize = 16;
pub const MAX_IX_LEN: usize = HEADER_LEN + MAX_TOKEN_CHECKS * TOKEN_CHECK_LEN; // 171

pub const GF_CHECK_LAST_IX: u8 = 1 << 0;
pub const GF_CHECK_USER_SYS_OWNER: u8 = 1 << 1;
pub const GF_KNOWN: u8 = GF_CHECK_LAST_IX | GF_CHECK_USER_SYS_OWNER;

pub const TF_REQUIRE_USER_OWNER: u8 = 1 << 0;
pub const TF_REQUIRE_NO_DELEGATE: u8 = 1 << 1;
pub const TF_REQUIRE_NO_CLOSE_AUTH: u8 = 1 << 2;
pub const TF_ALLOW_CLOSED_IF_ZERO: u8 = 1 << 3;
pub const TF_KNOWN: u8 =
    TF_REQUIRE_USER_OWNER | TF_REQUIRE_NO_DELEGATE | TF_REQUIRE_NO_CLOSE_AUTH | TF_ALLOW_CLOSED_IF_ZERO;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Header {
    pub global_flags: u8,
    pub min_post_lamports: u64,
    pub num_token_checks: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TokenCheck {
    pub account_idx: u8,
    pub min_post_amount: u64,
    pub token_flags: u8,
}

#[inline(always)]
fn read_u64(d: &[u8], at: usize) -> u64 {
    let mut b = [0u8; 8];
    b.copy_from_slice(&d[at..at + 8]);
    u64::from_le_bytes(b)
}

/// Validon dhe lexon header-in. Pas suksesit, `token_check(data, i)` është i sigurt për `i < N`.
#[inline(always)]
pub fn parse_header(data: &[u8]) -> Result<Header, GuardError> {
    if data.len() < HEADER_LEN || data[0] != IX_ASSERT_POST_STATE {
        return Err(GuardError::InvalidInstructionData);
    }
    let global_flags = data[1];
    // Bitet e panjohura refuzohen: një version i ardhshëm nuk duhet të interpretohet gabim si "pa kontroll".
    if global_flags & !GF_KNOWN != 0 {
        return Err(GuardError::InvalidInstructionData);
    }
    let n = data[10] as usize;
    if n > MAX_TOKEN_CHECKS || data.len() != HEADER_LEN + n * TOKEN_CHECK_LEN {
        return Err(GuardError::InvalidInstructionData);
    }
    Ok(Header { global_flags, min_post_lamports: read_u64(data, 2), num_token_checks: n })
}

#[inline(always)]
pub fn token_check(data: &[u8], i: usize) -> Result<TokenCheck, GuardError> {
    let o = HEADER_LEN + i * TOKEN_CHECK_LEN;
    let token_flags = data[o + 9];
    if token_flags & !TF_KNOWN != 0 {
        return Err(GuardError::InvalidInstructionData);
    }
    Ok(TokenCheck { account_idx: data[o], min_post_amount: read_u64(data, o + 1), token_flags })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Config {
    pub bump: u8,
    pub admin: [u8; 32],
    pub treasury: [u8; 32],
    pub fallback_fee_lamports: u32,
    pub fee_usd_micros: u32,
}

#[inline(always)]
fn read_u32(d: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([d[at], d[at + 1], d[at + 2], d[at + 3]])
}

pub fn parse_config(d: &[u8]) -> Result<Config, GuardError> {
    if d.len() != CONFIG_LEN || d[0] != CONFIG_DISCRIMINATOR {
        return Err(GuardError::InvalidConfigAccount);
    }
    let mut admin = [0u8; 32];
    let mut treasury = [0u8; 32];
    admin.copy_from_slice(&d[2..34]);
    treasury.copy_from_slice(&d[34..66]);
    Ok(Config { bump: d[1], admin, treasury, fallback_fee_lamports: read_u32(d, 66), fee_usd_micros: read_u32(d, 70) })
}

pub fn write_config(d: &mut [u8], c: &Config) {
    d[0] = CONFIG_DISCRIMINATOR;
    d[1] = c.bump;
    d[2..34].copy_from_slice(&c.admin);
    d[34..66].copy_from_slice(&c.treasury);
    d[66..70].copy_from_slice(&c.fallback_fee_lamports.to_le_bytes());
    d[70..74].copy_from_slice(&c.fee_usd_micros.to_le_bytes());
}

/// Lexon (fallback_fee_lamports, fee_usd_micros) nga InitConfig / UpdateConfig dhe zbaton kufijtë.
pub fn parse_fee_ix(data: &[u8], discriminator: u8) -> Result<(u32, u32), GuardError> {
    if data.len() != CONFIG_IX_LEN || data[0] != discriminator {
        return Err(GuardError::InvalidInstructionData);
    }
    let (fallback, usd) = (read_u32(data, 1), read_u32(data, 5));
    if fallback as u64 > MAX_FEE_LAMPORTS || usd > MAX_FEE_USD_MICROS {
        return Err(GuardError::FeeTooHigh);
    }
    Ok((fallback, usd))
}

/// Ndërton të dhënat e instruksionit (përdoret nga testet; SDK-ja TS ka ekuivalentin e saj).
#[cfg(any(test, feature = "std-helpers"))]
pub fn encode(global_flags: u8, min_post_lamports: u64, checks: &[TokenCheck]) -> std::vec::Vec<u8> {
    let mut v = std::vec![IX_ASSERT_POST_STATE, global_flags];
    v.extend_from_slice(&min_post_lamports.to_le_bytes());
    v.push(checks.len() as u8);
    for c in checks {
        v.push(c.account_idx);
        v.extend_from_slice(&c.min_post_amount.to_le_bytes());
        v.push(c.token_flags);
    }
    v
}
