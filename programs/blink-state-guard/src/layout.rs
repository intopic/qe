//! Formati binar i instruksionit `AssertPostState` (zero-copy, pa alokime).
//!
//! ```text
//! 0      u8   discriminator  = 0x01
//! 1      u8   global_flags   bit0 check_last_ix, bit1 check_user_sys_owner
//! 2..10  u64  min_post_lamports (LE)
//! 10     u8   num_token_checks (0..=16)
//! 11..   N * 10 B token_checks[]:
//!          +0 u8  account_idx   (indeks pas user + sysvar: accounts[2 + idx])
//!          +1 u64 min_post_amount (LE)
//!          +9 u8  token_flags   bit0 require_user_owner, bit1 require_no_delegate,
//!                               bit2 require_no_close_auth, bit3 allow_closed_if_zero
//! ```
//! Gjatësia duhet të jetë saktësisht `11 + 10 * N`; bajtët tepër refuzohen.

use crate::error::GuardError;

pub const IX_ASSERT_POST_STATE: u8 = 0x01;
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
