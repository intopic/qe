//! Teste native të logjikës (pa SBF). Testet end-to-end me litesvm janë te `tests/litesvm.rs`.
use crate::{error::GuardError as E, layout::*, price::*, verify::*};
use std::vec::Vec;

const PROGRAM: [u8; 32] = [7u8; 32];
const USER: [u8; 32] = [1u8; 32];
const ATTACKER: [u8; 32] = [9u8; 32];
const OTHER_PROGRAM: [u8; 32] = [5u8; 32];
const TREASURY: [u8; 32] = [0x77; 32];
const ADMIN: [u8; 32] = [0x44; 32];
const FEE: u64 = 70_000;
const NOW: i64 = 1_765_000_000;
/// 1 cent në mikro-USD.
const CENT: u32 = 10_000;

#[derive(Clone)]
struct Mock {
    key: [u8; 32],
    owner: [u8; 32],
    signer: bool,
    lamports: u64,
    data: Vec<u8>,
}
impl Account for Mock {
    fn key(&self) -> &[u8; 32] { &self.key }
    fn owner(&self) -> [u8; 32] { self.owner }
    fn is_signer(&self) -> bool { self.signer }
    fn lamports(&self) -> u64 { self.lamports }
    fn data(&self) -> &[u8] { &self.data }
}

fn b58(s: &str) -> [u8; 32] {
    bs58::decode(s).into_vec().unwrap().try_into().unwrap()
}

/// Ndërton të dhënat e Sysvar Instructions si runtime-i: (program_id, numri i llogarive) për çdo ix.
fn sysvar_data(ixs: &[([u8; 32], usize)], current: u16) -> Vec<u8> {
    let mut body = Vec::new();
    let header_len = 2 + 2 * ixs.len();
    let mut offsets = Vec::new();
    for (pid, n) in ixs {
        offsets.push((header_len + body.len()) as u16);
        body.extend_from_slice(&(*n as u16).to_le_bytes());
        for k in 0..*n {
            body.push(0);
            body.extend_from_slice(&[k as u8; 32]);
        }
        body.extend_from_slice(pid);
        body.extend_from_slice(&3u16.to_le_bytes());
        body.extend_from_slice(&[1, 2, 3]);
    }
    let mut d = (ixs.len() as u16).to_le_bytes().to_vec();
    for o in offsets { d.extend_from_slice(&o.to_le_bytes()); }
    d.extend(body);
    d.extend_from_slice(&current.to_le_bytes());
    d
}

fn sysvar_acct(data: Vec<u8>) -> Mock {
    Mock { key: SYSVAR_INSTRUCTIONS_ID, owner: [0; 32], signer: false, lamports: 1, data }
}

fn user(lamports: u64) -> Mock {
    Mock { key: USER, owner: SYSTEM_PROGRAM_ID, signer: true, lamports, data: Vec::new() }
}

fn token_acct(program: [u8; 32], owner: [u8; 32], amount: u64) -> Mock {
    let mut d = vec![0u8; 165];
    d[0..32].copy_from_slice(&[3u8; 32]); // mint
    d[32..64].copy_from_slice(&owner);
    d[64..72].copy_from_slice(&amount.to_le_bytes());
    d[108] = 1; // Initialized
    Mock { key: [0xAA; 32], owner: program, signer: false, lamports: 2_039_280, data: d }
}

fn config_acct(fallback: u32, usd_micros: u32) -> Mock {
    let mut d = vec![0u8; CONFIG_LEN];
    write_config(&mut d, &Config { bump: 254, admin: ADMIN, treasury: TREASURY, fallback_fee_lamports: fallback, fee_usd_micros: usd_micros });
    Mock { key: [0xC0; 32], owner: PROGRAM, signer: false, lamports: 1_405_920, data: d }
}
fn treasury() -> Mock { Mock { key: TREASURY, owner: SYSTEM_PROGRAM_ID, signer: false, lamports: 1_000_000, data: Vec::new() } }
fn system() -> Mock { Mock { key: SYSTEM_PROGRAM_ID, owner: [0; 32], signer: false, lamports: 1, data: Vec::new() } }

/// Llogari `PriceUpdateV2` e Pyth: çmimi SOL/USD = price · 10^expo.
fn price_acct(price: i64, conf: u64, expo: i32, publish_time: i64) -> Mock {
    let mut d = vec![0u8; 134];
    d[..8].copy_from_slice(&PRICE_UPDATE_V2_DISCRIMINATOR);
    d[40] = 1;
    d[41..73].copy_from_slice(&SOL_USD_FEED_ID);
    d[73..81].copy_from_slice(&price.to_le_bytes());
    d[81..89].copy_from_slice(&conf.to_le_bytes());
    d[89..93].copy_from_slice(&expo.to_le_bytes());
    d[93..101].copy_from_slice(&publish_time.to_le_bytes());
    Mock { key: SOL_USD_PRICE_ACCOUNT, owner: PYTH_RECEIVER_ID, signer: false, lamports: 1, data: d }
}
/// SOL = $150.00, i freskët.
fn sol_150() -> Mock { price_acct(15_000_000_000, 5_000_000, -8, NOW - 10) }

/// [user, sysvar, tokens...] → [user, sysvar, config, treasury, system, price, tokens...].
fn full(accts: &[Mock]) -> Vec<Mock> {
    let mut v = accts[..2.min(accts.len())].to_vec();
    v.extend([config_acct(FEE as u32, 0), treasury(), system(), sol_150()]);
    v.extend_from_slice(accts.get(2..).unwrap_or(&[]));
    v
}

/// Transaksion tipik: [ComputeBudget, Swap, Guard] me rojën të fundit.
fn std_sysvar() -> Mock {
    sysvar_acct(sysvar_data(&[(OTHER_PROGRAM, 0), (OTHER_PROGRAM, 5), (PROGRAM, 4)], 2))
}

const ALL_TF: u8 = TF_REQUIRE_USER_OWNER | TF_REQUIRE_NO_DELEGATE | TF_REQUIRE_NO_CLOSE_AUTH;
const ALL_GF: u8 = GF_CHECK_LAST_IX | GF_CHECK_USER_SYS_OWNER;

fn tc(idx: u8, min: u64) -> TokenCheck { TokenCheck { account_idx: idx, min_post_amount: min, token_flags: ALL_TF } }

fn run(accts: &[Mock], data: &[u8]) -> Result<(), E> { verify(&PROGRAM, &full(accts), data, 1, NOW).map(|_| ()) }

#[test]
fn program_id_constants_match_base58() {
    assert_eq!(SPL_TOKEN_ID, b58("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"));
    assert_eq!(TOKEN_2022_ID, b58("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"));
    assert_eq!(SYSVAR_INSTRUCTIONS_ID, b58("Sysvar1nstructions1111111111111111111111111"));
}

#[test]
fn swap_payload_is_31_bytes() {
    let d = encode(ALL_GF, 0, &[tc(0, 1), tc(1, 1)]);
    assert_eq!(d.len(), 31);
    assert!(MAX_IX_LEN <= 256);
}

#[test]
fn happy_path_sol_spl_t22() {
    let accts = [user(1_000), std_sysvar(), token_acct(SPL_TOKEN_ID, USER, 500), token_acct(TOKEN_2022_ID, USER, 7)];
    assert_eq!(run(&accts, &encode(ALL_GF, 1_000, &[tc(0, 500), tc(1, 7)])), Ok(()));
}

// Kriteri 1: bait-and-switch SOL.
#[test]
fn sol_below_floor_reverts() {
    let accts = [user(999), std_sysvar()];
    assert_eq!(run(&accts, &encode(ALL_GF, 1_000, &[])), Err(E::SolBalanceBelowFloor));
}

// Kriteri 2: bait-and-switch SPL dhe Token-2022.
#[test]
fn token_below_floor_reverts_spl_and_t22() {
    for prog in [SPL_TOKEN_ID, TOKEN_2022_ID] {
        let accts = [user(1), std_sysvar(), token_acct(prog, USER, 499)];
        assert_eq!(run(&accts, &encode(ALL_GF, 0, &[tc(0, 500)])), Err(E::TokenBalanceBelowFloor));
    }
}

// Kriteri 3: roja si ix #1, vjedhja si ix #2.
#[test]
fn guard_not_last_reverts() {
    let sys = sysvar_acct(sysvar_data(&[(PROGRAM, 2), (ATTACKER, 3)], 0));
    assert_eq!(run(&[user(10), sys], &encode(ALL_GF, 0, &[])), Err(E::GuardNotLastInstruction));
}

// Phantom shton Lighthouse pas rojes: lejohet. Çdo program tjetër pas Lighthouse jo.
#[test]
fn lighthouse_after_guard_allowed_others_not() {
    assert_eq!(LIGHTHOUSE_ID, b58("L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95"));
    let ok = sysvar_acct(sysvar_data(&[(OTHER_PROGRAM, 0), (PROGRAM, 2), (LIGHTHOUSE_ID, 3), (LIGHTHOUSE_ID, 1)], 1));
    assert_eq!(run(&[user(10), ok], &encode(ALL_GF, 0, &[])), Ok(()));
    let bad = sysvar_acct(sysvar_data(&[(PROGRAM, 2), (LIGHTHOUSE_ID, 3), (ATTACKER, 3)], 0));
    assert_eq!(run(&[user(10), bad], &encode(ALL_GF, 0, &[])), Err(E::GuardNotLastInstruction));
}

// Kriteri 4: roja e thirrur brenda CPI (stack height 2), edhe kur top-level ix i fundit është i sulmuesit.
#[test]
fn cpi_invocation_reverts() {
    let sys = sysvar_acct(sysvar_data(&[(OTHER_PROGRAM, 0), (ATTACKER, 3)], 1));
    assert_eq!(verify(&PROGRAM, &full(&[user(10), sys.clone()]), &encode(ALL_GF, 0, &[]), 2, NOW), Err(E::CpiInvocationForbidden));
    // Edhe nëse stack height do raportohej 1, program id-ja në sysvar e kap.
    assert_eq!(verify(&PROGRAM, &full(&[user(10), sys]), &encode(ALL_GF, 0, &[]), 1, NOW), Err(E::CpiInvocationForbidden));
}

// Kriteri 5: sysvar fals.
#[test]
fn fake_sysvar_reverts() {
    let mut fake = std_sysvar();
    fake.key = ATTACKER;
    assert_eq!(run(&[user(10), fake], &encode(ALL_GF, 0, &[])), Err(E::InvalidSysvarAccount));
}

#[test]
fn corrupted_sysvar_data_does_not_panic() {
    for data in [vec![], vec![1], vec![1, 0, 0, 0], vec![5, 0, 0xff, 0xff, 4, 0], vec![1, 0, 4, 0, 0xff, 0xff, 0, 0]] {
        let r = run(&[user(10), sysvar_acct(data)], &encode(ALL_GF, 0, &[]));
        assert!(r.is_err());
    }
}

#[test]
fn missing_signature_reverts() {
    let mut u = user(10);
    u.signer = false;
    assert_eq!(run(&[u, std_sysvar()], &encode(ALL_GF, 0, &[])), Err(E::MissingUserSignature));
}

#[test]
fn assign_attack_reverts() {
    let mut u = user(10);
    u.owner = ATTACKER;
    assert_eq!(run(&[u.clone(), std_sysvar()], &encode(ALL_GF, 0, &[])), Err(E::UserOwnerTampered));
    // Pa flag-un, nuk kontrollohet.
    assert_eq!(run(&[u, std_sysvar()], &encode(GF_CHECK_LAST_IX, 0, &[])), Ok(()));
}

#[test]
fn token_owner_changed_reverts() {
    let accts = [user(1), std_sysvar(), token_acct(SPL_TOKEN_ID, ATTACKER, 500)];
    assert_eq!(run(&accts, &encode(ALL_GF, 0, &[tc(0, 0)])), Err(E::TokenOwnerChanged));
}

#[test]
fn delegate_set_reverts() {
    let mut t = token_acct(SPL_TOKEN_ID, USER, 500);
    t.data[72] = 1;
    t.data[76..108].copy_from_slice(&ATTACKER);
    assert_eq!(run(&[user(1), std_sysvar(), t], &encode(ALL_GF, 0, &[tc(0, 0)])), Err(E::UnexpectedDelegateSet));
}

#[test]
fn close_authority_foreign_reverts_user_ok() {
    let mut t = token_acct(SPL_TOKEN_ID, USER, 500);
    t.data[129] = 1;
    t.data[133..165].copy_from_slice(&ATTACKER);
    assert_eq!(run(&[user(1), std_sysvar(), t.clone()], &encode(ALL_GF, 0, &[tc(0, 0)])), Err(E::UnexpectedCloseAuthority));
    t.data[133..165].copy_from_slice(&USER);
    assert_eq!(run(&[user(1), std_sysvar(), t], &encode(ALL_GF, 0, &[tc(0, 0)])), Ok(()));
}

#[test]
fn closed_account_rules() {
    let closed = Mock { key: [0xAA; 32], owner: SYSTEM_PROGRAM_ID, signer: false, lamports: 0, data: vec![] };
    let allow = TokenCheck { account_idx: 0, min_post_amount: 0, token_flags: ALL_TF | TF_ALLOW_CLOSED_IF_ZERO };
    assert_eq!(run(&[user(1), std_sysvar(), closed.clone()], &encode(ALL_GF, 0, &[allow])), Ok(()));
    // Pa flag ose me min > 0 → revert.
    assert_eq!(run(&[user(1), std_sysvar(), closed.clone()], &encode(ALL_GF, 0, &[tc(0, 0)])), Err(E::TokenAccountClosedUnexpectedly));
    let bad = TokenCheck { min_post_amount: 1, ..allow };
    assert_eq!(run(&[user(1), std_sysvar(), closed], &encode(ALL_GF, 0, &[bad])), Err(E::TokenAccountClosedUnexpectedly));
}

#[test]
fn invalid_token_accounts_rejected() {
    // Llogari jo-token (pronar i rremë).
    let fake = token_acct(ATTACKER, USER, u64::MAX);
    assert_eq!(run(&[user(1), std_sysvar(), fake], &encode(ALL_GF, 0, &[tc(0, 0)])), Err(E::InvalidTokenAccount));
    // Token-2022 Mint i maskuar si llogari (AccountType = 1).
    let mut mint = token_acct(TOKEN_2022_ID, USER, u64::MAX);
    mint.data.resize(170, 0);
    mint.data[165] = 1;
    assert_eq!(run(&[user(1), std_sysvar(), mint.clone()], &encode(ALL_GF, 0, &[tc(0, 0)])), Err(E::InvalidTokenAccount));
    mint.data[165] = 2; // llogari Token-2022 me extensions → OK
    assert_eq!(run(&[user(1), std_sysvar(), mint], &encode(ALL_GF, 0, &[tc(0, 0)])), Ok(()));
    // SPL Token me gjatësi > 165 nuk ekziston.
    let mut long = token_acct(SPL_TOKEN_ID, USER, 1);
    long.data.push(2);
    assert_eq!(run(&[user(1), std_sysvar(), long], &encode(ALL_GF, 0, &[tc(0, 0)])), Err(E::InvalidTokenAccount));
    // E pa-inicializuar.
    let mut un = token_acct(SPL_TOKEN_ID, USER, 1);
    un.data[108] = 0;
    assert_eq!(run(&[user(1), std_sysvar(), un], &encode(ALL_GF, 0, &[tc(0, 0)])), Err(E::InvalidTokenAccount));
    // E shkurtër.
    let mut short = token_acct(SPL_TOKEN_ID, USER, 1);
    short.data.truncate(100);
    assert_eq!(run(&[user(1), std_sysvar(), short], &encode(ALL_GF, 0, &[tc(0, 0)])), Err(E::InvalidTokenAccount));
}

#[test]
fn bad_account_index_and_missing_accounts() {
    assert_eq!(run(&[user(1), std_sysvar()], &encode(ALL_GF, 0, &[tc(0, 0)])), Err(E::InvalidAccountIndex));
    assert_eq!(run(&[user(1)], &encode(ALL_GF, 0, &[])), Err(E::NotEnoughAccounts));
}

#[test]
fn malformed_instruction_data_rejected() {
    let good = encode(ALL_GF, 0, &[tc(0, 0)]);
    let accts = [user(1), std_sysvar(), token_acct(SPL_TOKEN_ID, USER, 1)];
    let mut cases: Vec<Vec<u8>> = vec![vec![], vec![1], good[..good.len() - 1].to_vec()];
    let mut trailing = good.clone(); trailing.push(0); cases.push(trailing);
    let mut disc = good.clone(); disc[0] = 2; cases.push(disc);
    let mut gflags = good.clone(); gflags[1] = 0x80; cases.push(gflags);
    let mut tflags = good.clone(); tflags[20] = 0x10; cases.push(tflags);
    let mut too_many = encode(ALL_GF, 0, &[]); too_many[10] = 17; too_many.resize(11 + 170, 0); cases.push(too_many);
    for c in cases {
        assert_eq!(run(&accts, &c), Err(E::InvalidInstructionData), "{c:?}");
    }
}

/// Fuzz i thjeshtë deterministik: inpute të rastësishme nuk duhet të shkaktojnë panic.
#[test]
fn fuzz_no_panics() {
    let mut s: u64 = 0x1234_5678_9abc_def0;
    let mut rnd = || { s ^= s << 13; s ^= s >> 7; s ^= s << 17; s };
    for _ in 0..20_000 {
        let n = (rnd() % 200) as usize;
        let mut data: Vec<u8> = (0..n).map(|_| rnd() as u8).collect();
        if n > 0 && rnd() % 2 == 0 { data[0] = 1; }
        let sn = (rnd() % 300) as usize;
        let sys: Vec<u8> = (0..sn).map(|_| rnd() as u8).collect();
        let mut t = token_acct(if rnd() % 2 == 0 { SPL_TOKEN_ID } else { TOKEN_2022_ID }, USER, rnd());
        let tl = 100 + (rnd() % 120) as usize;
        t.data.resize(tl, rnd() as u8);
        let mut cfg = config_acct(rnd() as u32, rnd() as u32);
        cfg.data.truncate((rnd() % 80) as usize);
        let mut px = price_acct(rnd() as i64, rnd(), (rnd() % 40) as i32 - 20, NOW - (rnd() % 600) as i64);
        px.data.truncate((rnd() % 140) as usize);
        let accts = [user(rnd()), sysvar_acct(sys), cfg, treasury(), system(), px, t.clone(), t];
        let _ = verify(&PROGRAM, &accts, &data, rnd() % 3, NOW);
    }
}

/// I njëjti vektor testohet në SDK-në TypeScript (`encodeAssertPostState`).
#[test]
fn golden_vector_matches_sdk() {
    let d = encode(ALL_GF, 1_000_000_000, &[
        TokenCheck { account_idx: 0, min_post_amount: 500, token_flags: ALL_TF },
        TokenCheck { account_idx: 1, min_post_amount: 149_250_000, token_flags: ALL_TF | TF_ALLOW_CLOSED_IF_ZERO },
    ]);
    let hex: std::string::String = d.iter().map(|b| std::format!("{b:02x}")).collect();
    assert_eq!(hex, "010300ca9a3b000000000200f40100000000000007" .to_owned() + "01d05fe508000000000f");
}

// ── Tarifa on-chain ─────────────────────────────────────────────────────────

#[test]
fn verify_returns_configured_fee() {
    let accts = full(&[user(10), std_sysvar()]);
    assert_eq!(verify(&PROGRAM, &accts, &encode(ALL_GF, 0, &[]), 1, NOW), Ok(FEE));
}

#[test]
fn fee_accounts_are_validated() {
    let data = encode(ALL_GF, 0, &[]);
    let base = || full(&[user(10), std_sysvar()]);
    // Konfigurim i rremë: pronar tjetër, format i gabuar.
    let mut a = base();
    a[ACC_CONFIG].owner = ATTACKER;
    assert_eq!(verify(&PROGRAM, &a, &data, 1, NOW), Err(E::InvalidConfigAccount));
    let mut a = base();
    a[ACC_CONFIG].data[0] = 0;
    assert_eq!(verify(&PROGRAM, &a, &data, 1, NOW), Err(E::InvalidConfigAccount));
    // Tarifa s'mund të devijohet te një llogari tjetër.
    let mut a = base();
    a[ACC_TREASURY].key = ATTACKER;
    assert_eq!(verify(&PROGRAM, &a, &data, 1, NOW), Err(E::InvalidTreasuryAccount));
    let mut a = base();
    a[ACC_SYSTEM].key = ATTACKER;
    assert_eq!(verify(&PROGRAM, &a, &data, 1, NOW), Err(E::InvalidSystemProgram));
    // Pa llogaritë e tarifës: s'ka roje.
    assert_eq!(verify(&PROGRAM, &[user(10), std_sysvar()], &data, 1, NOW), Err(E::NotEnoughAccounts));
}

#[test]
fn config_roundtrip_and_fee_cap() {
    let c = Config { bump: 7, admin: ADMIN, treasury: TREASURY, fallback_fee_lamports: 70_000, fee_usd_micros: CENT };
    let mut d = [0u8; CONFIG_LEN];
    write_config(&mut d, &c);
    assert_eq!(parse_config(&d), Ok(c));
    assert_eq!(parse_config(&d[..CONFIG_LEN - 1]), Err(E::InvalidConfigAccount));
    // Konfigurimi i vjetër (u64 fee = 70_000) lexohet si rezervë 70_000 dhe 0 USD: e njëjta sjellje.
    let mut old = d;
    old[66..74].copy_from_slice(&70_000u64.to_le_bytes());
    let o = parse_config(&old).unwrap();
    assert_eq!((o.fallback_fee_lamports, o.fee_usd_micros), (70_000, 0));
    let ix = |disc: u8, fallback: u32, usd: u32| {
        let mut v = std::vec![disc];
        v.extend_from_slice(&fallback.to_le_bytes());
        v.extend_from_slice(&usd.to_le_bytes());
        v
    };
    let max = MAX_FEE_LAMPORTS as u32;
    assert_eq!(parse_fee_ix(&ix(IX_INIT_CONFIG, max, MAX_FEE_USD_MICROS), IX_INIT_CONFIG), Ok((max, MAX_FEE_USD_MICROS)));
    assert_eq!(parse_fee_ix(&ix(IX_INIT_CONFIG, max + 1, CENT), IX_INIT_CONFIG), Err(E::FeeTooHigh));
    assert_eq!(parse_fee_ix(&ix(IX_INIT_CONFIG, 1, MAX_FEE_USD_MICROS + 1), IX_INIT_CONFIG), Err(E::FeeTooHigh));
    assert_eq!(parse_fee_ix(&ix(IX_UPDATE_CONFIG, 1, 1), IX_INIT_CONFIG), Err(E::InvalidInstructionData));
}

#[test]
fn upgrade_authority_is_read_from_program_data() {
    let pd_key = [0x50; 32];
    let mut p = std::vec![2, 0, 0, 0];
    p.extend_from_slice(&pd_key);
    let program = Mock { key: PROGRAM, owner: BPF_LOADER_UPGRADEABLE_ID, signer: false, lamports: 1, data: p };
    let mut d = std::vec![3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1];
    d.extend_from_slice(&ADMIN);
    let pdata = Mock { key: pd_key, owner: BPF_LOADER_UPGRADEABLE_ID, signer: false, lamports: 1, data: d };
    assert_eq!(upgrade_authority(&PROGRAM, &program, &pdata), Ok(&ADMIN[..]));
    // ProgramData i një programi tjetër (ku sulmuesi është authority) refuzohet.
    let mut other = pdata.clone();
    other.key = [0x51; 32];
    assert_eq!(upgrade_authority(&PROGRAM, &program, &other), Err(E::UnauthorizedAdmin));
    // Program i pandryshueshëm (pa authority): askush s'mund ta krijojë konfigurimin.
    let mut frozen = pdata.clone();
    frozen.data[12] = 0;
    assert_eq!(upgrade_authority(&PROGRAM, &program, &frozen), Err(E::UnauthorizedAdmin));
}

// ── Tarifa në USD me çmimin e Pyth ──────────────────────────────────────────

fn cfg(fallback: u32, usd: u32) -> Config {
    Config { bump: 1, admin: ADMIN, treasury: TREASURY, fallback_fee_lamports: fallback, fee_usd_micros: usd }
}

#[test]
fn one_cent_follows_the_sol_price() {
    // $0.01 / $150 = 66_666 lamports; $0.01 / $75 = 133_333; $0.01 / $300 = 33_333.
    assert_eq!(protection_fee(&cfg(70_000, CENT), &sol_150(), NOW), Ok(66_666));
    assert_eq!(protection_fee(&cfg(70_000, CENT), &price_acct(7_500_000_000, 0, -8, NOW), NOW), Ok(133_333));
    assert_eq!(protection_fee(&cfg(70_000, CENT), &price_acct(300_000, 0, -3, NOW), NOW), Ok(33_333));
    // Rruga e plotë: verify kthen tarifën e llogaritur nga çmimi.
    let mut a = full(&[user(10), std_sysvar()]);
    a[ACC_CONFIG] = config_acct(70_000, CENT);
    assert_eq!(verify(&PROGRAM, &a, &encode(ALL_GF, 0, &[]), 1, NOW), Ok(66_666));
    // Çmim absurd i ulët → kufiri i sipërm MAX_FEE_LAMPORTS.
    assert_eq!(protection_fee(&cfg(70_000, MAX_FEE_USD_MICROS), &price_acct(1, 0, -8, NOW), NOW), Ok(MAX_FEE_LAMPORTS));
}

#[test]
fn bad_price_data_uses_the_fallback() {
    let c = cfg(70_000, CENT);
    let fb = Ok(70_000);
    assert_eq!(protection_fee(&c, &price_acct(15_000_000_000, 0, -8, NOW - MAX_PRICE_AGE_SECS - 1), NOW), fb); // i vjetër
    assert_eq!(protection_fee(&c, &price_acct(15_000_000_000, 400_000_000, -8, NOW), NOW), fb); // conf > 2%
    assert_eq!(protection_fee(&c, &price_acct(0, 0, -8, NOW), NOW), fb);
    assert_eq!(protection_fee(&c, &price_acct(-5, 0, -8, NOW), NOW), fb);
    assert_eq!(protection_fee(&c, &price_acct(15, 0, 3, NOW), NOW), fb);
    let mut p = sol_150();
    p.owner = ATTACKER; // e njëjta adresë s'mund të ketë pronar tjetër, por kontrollohet gjithsesi
    assert_eq!(protection_fee(&c, &p, NOW), fb);
    let mut p = sol_150();
    p.data[40] = 0; // verifikim Partial
    assert_eq!(protection_fee(&c, &p, NOW), fb);
    let mut p = sol_150();
    p.data[41] ^= 1; // feed tjetër
    assert_eq!(protection_fee(&c, &p, NOW), fb);
    let mut p = sol_150();
    p.data.truncate(100);
    assert_eq!(protection_fee(&c, &p, NOW), fb);
    // Llogaria e çmimit që nuk ekziston ende: rezervë.
    let empty = Mock { key: SOL_USD_PRICE_ACCOUNT, owner: SYSTEM_PROGRAM_ID, signer: false, lamports: 0, data: Vec::new() };
    assert_eq!(protection_fee(&c, &empty, NOW), fb);
    // fee_usd_micros = 0: vetëm tarifa fikse, edhe me çmim të vlefshëm.
    assert_eq!(protection_fee(&cfg(5_000, 0), &sol_150(), NOW), Ok(5_000));
}

#[test]
fn price_account_cannot_be_swapped() {
    // Një llogari me të dhëna "të mira" por në adresë tjetër (p.sh. çmim i falsifikuar) refuzohet.
    let mut fake = price_acct(1_000_000_000_000_000, 0, -8, NOW);
    fake.key = ATTACKER;
    assert_eq!(protection_fee(&cfg(70_000, CENT), &fake, NOW), Err(E::InvalidPriceAccount));
    let mut a = full(&[user(10), std_sysvar()]);
    a[ACC_PRICE].key = ATTACKER;
    assert_eq!(verify(&PROGRAM, &a, &encode(ALL_GF, 0, &[]), 1, NOW), Err(E::InvalidPriceAccount));
}

#[test]
fn pyth_constants_match_base58() {
    assert_eq!(PYTH_RECEIVER_ID, b58("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ"));
    assert_eq!(SOL_USD_PRICE_ACCOUNT, b58("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE"));
}
