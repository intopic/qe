//! Logjika e verifikimit, e ndarë nga runtime-i që të testohet edhe natively.
//! Nuk alokon në heap dhe nuk shkruan asgjë.

use crate::{error::GuardError, layout::*};

/// Sysvar1nstructions1111111111111111111111111
pub const SYSVAR_INSTRUCTIONS_ID: [u8; 32] = [
    0x06, 0xa7, 0xd5, 0x17, 0x18, 0x7b, 0xd1, 0x66, 0x35, 0xda, 0xd4, 0x04, 0x55, 0xfd, 0xc2, 0xc0,
    0xc1, 0x24, 0xc6, 0x8f, 0x21, 0x56, 0x75, 0xa5, 0xdb, 0xba, 0xcb, 0x5f, 0x08, 0x00, 0x00, 0x00,
];
/// 11111111111111111111111111111111
pub const SYSTEM_PROGRAM_ID: [u8; 32] = [0u8; 32];
/// TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA
pub const SPL_TOKEN_ID: [u8; 32] = [
    0x06, 0xdd, 0xf6, 0xe1, 0xd7, 0x65, 0xa1, 0x93, 0xd9, 0xcb, 0xe1, 0x46, 0xce, 0xeb, 0x79, 0xac,
    0x1c, 0xb4, 0x85, 0xed, 0x5f, 0x5b, 0x37, 0x91, 0x3a, 0x8c, 0xf5, 0x85, 0x7e, 0xff, 0x00, 0xa9,
];
/// TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb
pub const TOKEN_2022_ID: [u8; 32] = [
    0x06, 0xdd, 0xf6, 0xe1, 0xee, 0x75, 0x8f, 0xde, 0x18, 0x42, 0x5d, 0xbc, 0xe4, 0x6c, 0xcd, 0xda,
    0xb6, 0x1a, 0xfc, 0x4d, 0x83, 0xb9, 0x0d, 0x27, 0xfe, 0xbd, 0xf9, 0x28, 0xd8, 0xa1, 0x8b, 0xfc,
];

/// L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95 — Lighthouse (Phantom e shton pas transaksionit si assertion).
/// I vetmi program që lejohet pas rojes kur kërkohet GF_CHECK_LAST_IX: vetëm bën assert, s'lëviz fonde.
pub const LIGHTHOUSE_ID: [u8; 32] = [
    4, 223, 173, 121, 98, 255, 177, 221, 146, 93, 10, 159, 181, 230, 208, 12,
    230, 25, 91, 168, 187, 58, 145, 253, 7, 239, 152, 96, 197, 233, 123, 184,
];

/// BPFLoaderUpgradeab1e11111111111111111111111
pub const BPF_LOADER_UPGRADEABLE_ID: [u8; 32] = [
    0x02, 0xa8, 0xf6, 0x91, 0x4e, 0x88, 0xa1, 0xb0, 0xe2, 0x10, 0x15, 0x3e, 0xf7, 0x63, 0xae, 0x2b,
    0x00, 0xc2, 0xb9, 0x3d, 0x16, 0xc1, 0x24, 0xd2, 0xc0, 0x53, 0x7a, 0x10, 0x04, 0x80, 0x00, 0x00,
];

/// Stack height kur programi thirret direkt nga transaksioni (jo nga CPI).
pub const TRANSACTION_LEVEL_STACK_HEIGHT: u64 = 1;

// Offset-et standarde të llogarisë token (identike për SPL Token dhe bazën e Token-2022).
pub const TOKEN_ACCOUNT_LEN: usize = 165;
const OFF_OWNER: usize = 32;
const OFF_AMOUNT: usize = 64;
const OFF_DELEGATE_TAG: usize = 72;
const OFF_STATE: usize = 108;
const OFF_CLOSE_AUTH_TAG: usize = 129;
const OFF_CLOSE_AUTH_KEY: usize = 133;
/// Token-2022: bajti i llojit të llogarisë pas bazës 165 B (1 = Mint, 2 = Account).
const OFF_T22_ACCOUNT_TYPE: usize = 165;
const T22_ACCOUNT_TYPE_ACCOUNT: u8 = 2;

/// Pamje minimale e një llogarie: zbatohet nga `AccountView` on-chain dhe nga mock-et në teste.
pub trait Account {
    fn key(&self) -> &[u8; 32];
    fn owner(&self) -> [u8; 32];
    fn is_signer(&self) -> bool;
    fn lamports(&self) -> u64;
    fn data(&self) -> &[u8];
}

#[inline(always)]
fn u16_at(d: &[u8], at: usize) -> Result<u16, GuardError> {
    match d.get(at..at + 2) {
        Some(b) => Ok(u16::from_le_bytes([b[0], b[1]])),
        None => Err(GuardError::InvalidSysvarAccount),
    }
}

#[inline(always)]
fn u32_at(d: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([d[at], d[at + 1], d[at + 2], d[at + 3]])
}

#[inline(always)]
fn u64_at(d: &[u8], at: usize) -> u64 {
    let mut b = [0u8; 8];
    b.copy_from_slice(&d[at..at + 8]);
    u64::from_le_bytes(b)
}

/// Kontrollon pozicionin e rojes duke lexuar Sysvar Instructions.
/// Formati: u16 num_ix | u16 offsets[num_ix] | ... | u16 current_idx (2 bajtët e fundit).
/// Çdo instruksion: u16 num_accounts | (u8 flags + 32 B key) * n | 32 B program_id | u16 len | data.
fn check_position(sysvar_data: &[u8], program_id: &[u8; 32], require_last: bool) -> Result<(), GuardError> {
    let len = sysvar_data.len();
    if len < 4 {
        return Err(GuardError::InvalidSysvarAccount);
    }
    let total = u16_at(sysvar_data, 0)? as usize;
    let current = u16_at(sysvar_data, len - 2)? as usize;
    if current >= total {
        return Err(GuardError::InvalidSysvarAccount);
    }
    if require_last {
        // Pas rojes lejohen vetëm instruksione Lighthouse (assertion të wallet-it, p.sh. Phantom).
        for i in current + 1..total {
            if ix_program_id(sysvar_data, i)? != &LIGHTHOUSE_ID {
                return Err(GuardError::GuardNotLastInstruction);
            }
        }
    }
    // Program id i instruksionit top-level aktual duhet të jetë vetë roja.
    if ix_program_id(sysvar_data, current)? == program_id {
        Ok(())
    } else {
        Err(GuardError::CpiInvocationForbidden)
    }
}

/// Program id i instruksionit top-level `i` nga Sysvar Instructions.
fn ix_program_id(sysvar_data: &[u8], i: usize) -> Result<&[u8; 32], GuardError> {
    let ix_off = u16_at(sysvar_data, 2 + i * 2)? as usize;
    let n_accts = u16_at(sysvar_data, ix_off)? as usize;
    let pid_off = ix_off + 2 + n_accts * 33;
    sysvar_data
        .get(pid_off..pid_off + 32)
        .and_then(|b| b.try_into().ok())
        .ok_or(GuardError::InvalidSysvarAccount)
}

/// Verifikimi i plotë i `AssertPostState`. Kthen tarifën (lamports) që entrypoint-i transferon
/// nga user te treasury pasi të gjitha kontrollet kanë kaluar. Renditja e llogarive: shih `layout`.
///
/// * `stack_height` vjen nga syscall-i `sol_get_stack_height` (1 = top-level).
/// * `now` është `Clock::unix_timestamp`, për freskinë e çmimit të Pyth.
pub fn verify<A: Account>(
    program_id: &[u8; 32],
    accounts: &[A],
    data: &[u8],
    stack_height: u64,
    now: i64,
) -> Result<u64, GuardError> {
    let header = parse_header(data)?;
    // Mbrojtja kundër CPI vjen e para: vetëm stack height garanton që nuk jemi brenda CPI
    // (sysvar-i tregon vetëm instruksionin top-level, jo thirrjet e brendshme).
    if stack_height != TRANSACTION_LEVEL_STACK_HEIGHT {
        return Err(GuardError::CpiInvocationForbidden);
    }
    if accounts.len() < TOKEN_ACCOUNTS_BASE {
        return Err(GuardError::NotEnoughAccounts);
    }
    let user = &accounts[ACC_USER];
    let sysvar = &accounts[ACC_SYSVAR];

    // 1. Nënshkruesi.
    if !user.is_signer() {
        return Err(GuardError::MissingUserSignature);
    }

    // 1b. Konfigurimi i tarifës: vetëm llogaria e këtij programi, treasury-ja e saj dhe System Program.
    let config = &accounts[ACC_CONFIG];
    if &config.owner() != program_id {
        return Err(GuardError::InvalidConfigAccount);
    }
    let cfg = parse_config(config.data())?;
    if accounts[ACC_TREASURY].key() != &cfg.treasury {
        return Err(GuardError::InvalidTreasuryAccount);
    }
    if accounts[ACC_SYSTEM].key() != &SYSTEM_PROGRAM_ID {
        return Err(GuardError::InvalidSystemProgram);
    }
    let fee = crate::price::protection_fee(&cfg, &accounts[ACC_PRICE], now)?;

    // 2. Pozicioni i rojes në transaksion (sysvar i vërtetë, e fundit, program id i saj).
    if sysvar.key() != &SYSVAR_INSTRUCTIONS_ID {
        return Err(GuardError::InvalidSysvarAccount);
    }
    check_position(sysvar.data(), program_id, header.global_flags & GF_CHECK_LAST_IX != 0)?;

    // 3. Llogaria SOL e përdoruesit.
    if user.lamports() < header.min_post_lamports {
        return Err(GuardError::SolBalanceBelowFloor);
    }
    if header.global_flags & GF_CHECK_USER_SYS_OWNER != 0 && user.owner() != SYSTEM_PROGRAM_ID {
        return Err(GuardError::UserOwnerTampered);
    }

    // 4. Llogaritë SPL / Token-2022.
    let user_key = user.key();
    for i in 0..header.num_token_checks {
        let c = token_check(data, i)?;
        let acct = accounts
            .get(TOKEN_ACCOUNTS_BASE + c.account_idx as usize)
            .ok_or(GuardError::InvalidAccountIndex)?;
        check_token_account(acct, user_key, &c)?;
    }
    Ok(fee)
}

/// Upgrade authority e programit, e lexuar nga llogaria e programit dhe ProgramData e saj
/// (BPF Loader Upgradeable). Vetëm ky çelës mund të krijojë konfigurimin.
pub fn upgrade_authority<'a, A: Account>(
    program_id: &[u8; 32],
    program: &A,
    program_data: &'a A,
) -> Result<&'a [u8], GuardError> {
    let p = program.data();
    // UpgradeableLoaderState::Program { programdata_address } = u32 tag 2 + 32 B.
    if program.key() != program_id
        || program.owner() != BPF_LOADER_UPGRADEABLE_ID
        || p.len() < 36
        || u32_at(p, 0) != 2
        || &p[4..36] != program_data.key()
    {
        return Err(GuardError::UnauthorizedAdmin);
    }
    // ProgramData { slot u64, upgrade_authority: Option<Pubkey> } = u32 tag 3 + 8 + 1 + 32.
    let d = program_data.data();
    if program_data.owner() != BPF_LOADER_UPGRADEABLE_ID || d.len() < 45 || u32_at(d, 0) != 3 || d[12] != 1 {
        return Err(GuardError::UnauthorizedAdmin);
    }
    Ok(&d[13..45])
}

#[inline(always)]
fn check_token_account<A: Account>(acct: &A, user_key: &[u8; 32], c: &TokenCheck) -> Result<(), GuardError> {
    let d = acct.data();
    if acct.lamports() == 0 || d.is_empty() {
        if c.min_post_amount == 0 && c.token_flags & TF_ALLOW_CLOSED_IF_ZERO != 0 {
            return Ok(());
        }
        return Err(GuardError::TokenAccountClosedUnexpectedly);
    }
    let owner = acct.owner();
    let is_t22 = owner == TOKEN_2022_ID;
    if !(is_t22 || owner == SPL_TOKEN_ID) || d.len() < TOKEN_ACCOUNT_LEN {
        return Err(GuardError::InvalidTokenAccount);
    }
    // Mbrojtje kundër ngatërrimit me Mint: SPL Token kërkon saktësisht 165 B;
    // Token-2022 me extensions duhet të ketë AccountType::Account në bajtin 165.
    if d.len() > TOKEN_ACCOUNT_LEN && !(is_t22 && d[OFF_T22_ACCOUNT_TYPE] == T22_ACCOUNT_TYPE_ACCOUNT) {
        return Err(GuardError::InvalidTokenAccount);
    }
    // state: 0 = Uninitialized, 1 = Initialized, 2 = Frozen.
    if d[OFF_STATE] == 0 || d[OFF_STATE] > 2 {
        return Err(GuardError::InvalidTokenAccount);
    }

    if u64_at(d, OFF_AMOUNT) < c.min_post_amount {
        return Err(GuardError::TokenBalanceBelowFloor);
    }
    if c.token_flags & TF_REQUIRE_USER_OWNER != 0 && &d[OFF_OWNER..OFF_OWNER + 32] != user_key {
        return Err(GuardError::TokenOwnerChanged);
    }
    if c.token_flags & TF_REQUIRE_NO_DELEGATE != 0 && u32_at(d, OFF_DELEGATE_TAG) != 0 {
        return Err(GuardError::UnexpectedDelegateSet);
    }
    if c.token_flags & TF_REQUIRE_NO_CLOSE_AUTH != 0
        && u32_at(d, OFF_CLOSE_AUTH_TAG) != 0
        && &d[OFF_CLOSE_AUTH_KEY..OFF_CLOSE_AUTH_KEY + 32] != user_key
    {
        return Err(GuardError::UnexpectedCloseAuthority);
    }
    Ok(())
}
