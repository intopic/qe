//! Testet e pranimit 1–5 dhe buxheti i CU, end-to-end me litesvm mbi binarët SBF realë.
//!
//! Kërkon `cargo build-sbf` më parë (krijon `target/deploy/*.so`). Nëse binarët mungojnë,
//! testet shkruajnë një njoftim dhe kalojnë pa u ekzekutuar, që `cargo test` të mos bjerë në CI pa toolchain SBF.

use blink_state_guard::{error::GuardError, layout::*, price::*};
use litesvm::LiteSVM;
use solana_account::{Account, ReadableAccount};
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_instruction_error::InstructionError;
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;
use solana_transaction_error::TransactionError;
use solana_clock::Clock;
use std::path::PathBuf;

const GUARD_ID: Address = Address::new_from_array([0x5a; 32]);
const ATTACKER_ID: Address = Address::new_from_array([0xbe; 32]);
const SYSVAR_IX: Address = Address::from_str_const("Sysvar1nstructions1111111111111111111111111");
const SPL_TOKEN: Address = Address::from_str_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN_2022: Address = Address::from_str_const("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const SYSTEM: Address = Address::new_from_array([0; 32]);
const ATA_PROGRAM: Address = Address::from_str_const("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const SOL: u64 = 1_000_000_000;

fn deploy_dir() -> PathBuf {
    std::env::var("SBF_OUT_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target/deploy"))
}

struct Env {
    svm: LiteSVM,
    user: Keypair,
    attacker: Address,
    treasury: Address,
}

/// Tarifa në USD e testeve: 1 cent.
const CENT: u32 = 10_000;
/// SOL/USD i testeve: $125.00 (12_500_000_000 · 10^-8) → 1 cent = 80_000 lamports.
const SOL_PRICE: i64 = 12_500_000_000;
const FEE: u64 = 80_000;
/// Tarifa rezervë kur çmimi i Pyth s'përdoret dot.
const FALLBACK: u32 = 70_000;
const PYTH_PRICE: Address = Address::new_from_array(SOL_USD_PRICE_ACCOUNT);

/// Llogari `PriceUpdateV2` e Pyth për SOL/USD, e publikuar `age` sekonda para orës së litesvm.
fn put_price(svm: &mut LiteSVM, price: i64, age: i64) {
    let now = svm.get_sysvar::<Clock>().unix_timestamp;
    let mut d = vec![0u8; 134];
    d[..8].copy_from_slice(&PRICE_UPDATE_V2_DISCRIMINATOR);
    d[40] = 1;
    d[41..73].copy_from_slice(&SOL_USD_FEED_ID);
    d[73..81].copy_from_slice(&price.to_le_bytes());
    d[81..89].copy_from_slice(&(price as u64 / 1_000).to_le_bytes());
    d[89..93].copy_from_slice(&(-8i32).to_le_bytes());
    d[93..101].copy_from_slice(&(now - age).to_le_bytes());
    let lamports = svm.minimum_balance_for_rent_exemption(d.len());
    let owner = Address::new_from_array(PYTH_RECEIVER_ID);
    svm.set_account(PYTH_PRICE, Account { lamports, data: d, owner, executable: false, rent_epoch: 0 }).unwrap();
}

fn config_pda() -> Address {
    Address::find_program_address(&[CONFIG_SEED], &GUARD_ID).0
}

/// Konfigurimi i inicializuar (si pas InitConfig), me treasury rent-exempt.
fn put_config(svm: &mut LiteSVM, admin: Address, treasury: Address, fallback_fee_lamports: u32, fee_usd_micros: u32) {
    let (key, bump) = Address::find_program_address(&[CONFIG_SEED], &GUARD_ID);
    let mut d = vec![0u8; CONFIG_LEN];
    write_config(&mut d, &Config { bump, admin: admin.to_bytes(), treasury: treasury.to_bytes(), fallback_fee_lamports, fee_usd_micros });
    let lamports = svm.minimum_balance_for_rent_exemption(CONFIG_LEN);
    svm.set_account(key, Account { lamports, data: d, owner: GUARD_ID, executable: false, rent_epoch: 0 }).unwrap();
}

fn setup() -> Option<Env> {
    let mut env = setup_without_config()?;
    put_config(&mut env.svm, Address::new_unique(), env.treasury, FALLBACK, CENT);
    put_price(&mut env.svm, SOL_PRICE, 5);
    Some(env)
}

fn setup_without_config() -> Option<Env> {
    let dir = deploy_dir();
    let guard = dir.join("blink_state_guard.so");
    let attacker = dir.join("sol12_demo.so");
    if !guard.exists() || !attacker.exists() {
        // Në CI vendos SOL12_REQUIRE_SBF=1 që mungesa e binarëve të jetë gabim, jo SKIP i heshtur.
        assert!(std::env::var_os("SOL12_REQUIRE_SBF").is_none(), "mungojnë binarët SBF: {guard:?} / {attacker:?}");
        eprintln!("SKIP: mungojnë {guard:?} / {attacker:?} — ekzekuto `cargo build-sbf` më parë");
        return None;
    }
    let mut svm = LiteSVM::new();
    svm.add_program_from_file(GUARD_ID, guard).unwrap();
    svm.add_program_from_file(ATTACKER_ID, attacker).unwrap();
    let user = Keypair::new();
    svm.airdrop(&user.pubkey(), 10 * SOL).unwrap();
    let attacker = Address::new_unique();
    svm.airdrop(&attacker, SOL).unwrap();
    let treasury = Address::new_unique();
    svm.airdrop(&treasury, SOL / 100).unwrap();
    Some(Env { svm, user, attacker, treasury })
}

fn guard_ix(env: &Env, sysvar: &Address, data: Vec<u8>, tokens: &[Address]) -> Instruction {
    let mut accounts = vec![
        AccountMeta::new(env.user.pubkey(), true),
        AccountMeta::new_readonly(*sysvar, false),
        AccountMeta::new_readonly(config_pda(), false),
        AccountMeta::new(env.treasury, false),
        AccountMeta::new_readonly(SYSTEM, false),
        AccountMeta::new_readonly(PYTH_PRICE, false),
    ];
    accounts.extend(tokens.iter().map(|t| AccountMeta::new_readonly(*t, false)));
    Instruction { program_id: GUARD_ID, accounts, data }
}

fn send(env: &mut Env, ixs: &[Instruction]) -> Result<u64, TransactionError> {
    let tx = Transaction::new(
        &[&env.user],
        Message::new(ixs, Some(&env.user.pubkey())),
        env.svm.latest_blockhash(),
    );
    let r = env.svm.send_transaction(tx);
    env.svm.expire_blockhash();
    match r {
        Ok(m) => Ok(m.compute_units_consumed),
        Err(f) => {
            eprintln!("{}", f.meta.logs.join("\n"));
            Err(f.err)
        }
    }
}

fn expect_guard_err(r: Result<u64, TransactionError>, ix_index: u8, e: GuardError) {
    assert_eq!(
        r.unwrap_err(),
        TransactionError::InstructionError(ix_index, InstructionError::Custom(e as u32))
    );
}

fn drain_ix(env: &Env, lamports: u64) -> Instruction {
    let mut data = vec![0u8];
    data.extend_from_slice(&lamports.to_le_bytes());
    Instruction {
        program_id: ATTACKER_ID,
        accounts: vec![
            AccountMeta::new(env.user.pubkey(), true),
            AccountMeta::new(env.attacker, false),
            AccountMeta::new_readonly(SYSTEM, false),
        ],
        data,
    }
}

/// Llogari token 165 B e inicializuar, me pronar `owner`.
fn put_token_account(svm: &mut LiteSVM, program: Address, mint: Address, owner: Address, amount: u64) -> Address {
    let key = Address::new_unique();
    let mut d = vec![0u8; 165];
    d[0..32].copy_from_slice(mint.as_ref());
    d[32..64].copy_from_slice(owner.as_ref());
    d[64..72].copy_from_slice(&amount.to_le_bytes());
    d[108] = 1;
    let lamports = svm.minimum_balance_for_rent_exemption(165);
    svm.set_account(key, Account { lamports, data: d, owner: program, executable: false, rent_epoch: 0 }).unwrap();
    key
}

fn put_mint(svm: &mut LiteSVM, program: Address, authority: Address) -> Address {
    let key = Address::new_unique();
    let mut d = vec![0u8; 82];
    d[0..4].copy_from_slice(&1u32.to_le_bytes());
    d[4..36].copy_from_slice(authority.as_ref());
    d[36..44].copy_from_slice(&u64::MAX.to_le_bytes());
    d[44] = 6; // decimals
    d[45] = 1; // is_initialized
    let lamports = svm.minimum_balance_for_rent_exemption(82);
    svm.set_account(key, Account { lamports, data: d, owner: program, executable: false, rent_epoch: 0 }).unwrap();
    key
}

fn token_transfer_ix(program: Address, src: Address, dst: Address, owner: Address, amount: u64) -> Instruction {
    let mut data = vec![3u8];
    data.extend_from_slice(&amount.to_le_bytes());
    Instruction {
        program_id: program,
        accounts: vec![AccountMeta::new(src, false), AccountMeta::new(dst, false), AccountMeta::new_readonly(owner, true)],
        data,
    }
}

const GF: u8 = GF_CHECK_LAST_IX | GF_CHECK_USER_SYS_OWNER;
const TF: u8 = TF_REQUIRE_USER_OWNER | TF_REQUIRE_NO_DELEGATE | TF_REQUIRE_NO_CLOSE_AUTH;
const FEE_BUFFER: u64 = 50_000;

/// Kriteri 1: simulimi tregon -0.01 SOL, ekzekutimi real merr 0.5 SOL → revert.
#[test]
fn t1_bait_and_switch_sol() {
    let Some(mut env) = setup() else { return };
    let user = env.user.pubkey();
    let switch = Address::new_unique();
    env.svm
        .set_account(switch, Account { lamports: SOL, data: vec![0], owner: ATTACKER_ID, executable: false, rent_epoch: 0 })
        .unwrap();
    let mut data = vec![1u8];
    data.extend_from_slice(&(SOL / 100).to_le_bytes());
    data.extend_from_slice(&(SOL / 2).to_le_bytes());
    let bait = Instruction {
        program_id: ATTACKER_ID,
        accounts: vec![
            AccountMeta::new(user, true),
            AccountMeta::new(env.attacker, false),
            AccountMeta::new_readonly(SYSTEM, false),
            AccountMeta::new_readonly(switch, false),
        ],
        data,
    };

    // "Simulimi" që sheh portofoli: kufiri llogaritet nga gjendja pas simulimit, si në SDK.
    let pre = env.svm.get_balance(&user).unwrap();
    let post_sim = pre - SOL / 100 - 5_000;
    let floor = post_sim - FEE_BUFFER;
    let guard = guard_ix(&env, &SYSVAR_IX, encode(GF, floor, &[]), &[]);
    let tx = Transaction::new(&[&env.user], Message::new(&[bait.clone(), guard.clone()], Some(&user)), env.svm.latest_blockhash());
    let sim = env.svm.simulate_transaction(tx).expect("simulimi duhet të kalojë");
    assert!(sim.meta.compute_units_consumed > 0);

    // Sulmuesi e "arm"-on kontratën ndërmjet nënshkrimit dhe përfshirjes në bllok.
    env.svm
        .set_account(switch, Account { lamports: SOL, data: vec![1], owner: ATTACKER_ID, executable: false, rent_epoch: 0 })
        .unwrap();
    let t0 = env.svm.get_balance(&env.treasury).unwrap();
    expect_guard_err(send(&mut env, &[bait, guard]), 1, GuardError::SolBalanceBelowFloor);
    // Transaksioni u anulua: as tarifa e mbrojtjes nuk merret.
    assert_eq!(env.svm.get_balance(&env.treasury).unwrap(), t0);
    // Përdoruesi humb vetëm tarifën bazë, asnjë lamport te sulmuesi.
    assert_eq!(env.svm.get_balance(&env.attacker).unwrap(), SOL);
    assert!(env.svm.get_balance(&user).unwrap() >= pre - 5_000);
}

/// Kriteri 2: bait-and-switch për SPL Token dhe Token-2022.
#[test]
fn t2_bait_and_switch_tokens() {
    for program in [SPL_TOKEN, TOKEN_2022] {
        let Some(mut env) = setup() else { return };
        let user = env.user.pubkey();
        let mint = put_mint(&mut env.svm, program, env.attacker);
        let src = put_token_account(&mut env.svm, program, mint, user, 1_000_000);
        let dst = put_token_account(&mut env.svm, program, mint, env.attacker, 0);
        // Përdoruesi pranoi -10 njësi; ekzekutimi merr 900_000.
        let floor = 1_000_000 - 10;
        let guard = guard_ix(&env, &SYSVAR_IX, encode(GF, 0, &[TokenCheck { account_idx: 0, min_post_amount: floor, token_flags: TF }]), &[src]);
        let steal = token_transfer_ix(program, src, dst, user, 900_000);
        expect_guard_err(send(&mut env, &[steal, guard.clone()]), 1, GuardError::TokenBalanceBelowFloor);
        // Transferta e pranuar kalon.
        let ok = token_transfer_ix(program, src, dst, user, 10);
        send(&mut env, &[ok, guard]).expect("transferta brenda kufirit duhet të kalojë");
    }
}

/// Kriteri 3: roja si ix #0, vjedhja si ix #1.
#[test]
fn t3_guard_not_last() {
    let Some(mut env) = setup() else { return };
    let guard = guard_ix(&env, &SYSVAR_IX, encode(GF, 0, &[]), &[]);
    let drain = drain_ix(&env, SOL);
    expect_guard_err(send(&mut env, &[guard, drain]), 0, GuardError::GuardNotLastInstruction);
}

/// Kriteri 4: roja e thirrur përmes CPI.
#[test]
fn t4_cpi_forbidden() {
    let Some(mut env) = setup() else { return };
    let user = env.user.pubkey();
    let mut data = vec![2u8];
    data.extend(encode(GF, 0, &[]));
    let ix = Instruction {
        program_id: ATTACKER_ID,
        accounts: vec![
            AccountMeta::new_readonly(user, true),
            AccountMeta::new_readonly(SYSVAR_IX, false),
            AccountMeta::new_readonly(GUARD_ID, false),
        ],
        data,
    };
    expect_guard_err(send(&mut env, &[ix]), 0, GuardError::CpiInvocationForbidden);
}

/// Kriteri 5: llogari e rreme në vend të Sysvar Instructions.
#[test]
fn t5_fake_sysvar() {
    let Some(mut env) = setup() else { return };
    let fake = Address::new_unique();
    // Të dhëna që imitojnë një sysvar "të mirë" ku roja duket e fundit.
    let mut d = vec![1, 0, 4, 0, 0, 0];
    d.extend_from_slice(GUARD_ID.as_ref());
    d.extend_from_slice(&[0, 0, 0, 0]);
    env.svm.set_account(fake, Account { lamports: SOL, data: d, owner: ATTACKER_ID, executable: false, rent_epoch: 0 }).unwrap();
    let drain = drain_ix(&env, SOL);
    let guard = guard_ix(&env, &fake, encode(GF, 0, &[]), &[]);
    expect_guard_err(send(&mut env, &[drain, guard]), 1, GuardError::InvalidSysvarAccount);
}

/// Sulmi Assign: llogaria e përdoruesit i kalon një programi tjetër.
#[test]
fn assign_attack_reverts() {
    let Some(mut env) = setup() else { return };
    let user = env.user.pubkey();
    let assign = solana_system_interface::instruction::assign(&user, &ATTACKER_ID);
    let guard = guard_ix(&env, &SYSVAR_IX, encode(GF, 0, &[]), &[]);
    expect_guard_err(send(&mut env, &[assign, guard]), 1, GuardError::UserOwnerTampered);
}

/// Kriteri 10 (pjesa on-chain): ≤ 5,000 CU për 1 kontroll SOL + 2 kontrolle token.
#[test]
fn cu_budget_one_sol_two_tokens() {
    let Some(mut env) = setup() else { return };
    let user = env.user.pubkey();
    let mint_a = put_mint(&mut env.svm, SPL_TOKEN, env.attacker);
    let mint_b = put_mint(&mut env.svm, TOKEN_2022, env.attacker);
    let a = put_token_account(&mut env.svm, SPL_TOKEN, mint_a, user, 500);
    let b = put_token_account(&mut env.svm, TOKEN_2022, mint_b, user, 700);
    let data = encode(GF, SOL, &[
        TokenCheck { account_idx: 0, min_post_amount: 500, token_flags: TF },
        TokenCheck { account_idx: 1, min_post_amount: 700, token_flags: TF },
    ]);
    assert_eq!(data.len(), 31);
    let t0 = env.svm.get_balance(&env.treasury).unwrap();
    let guard = guard_ix(&env, &SYSVAR_IX, data, &[a, b]);
    let cu = send(&mut env, &[guard]).unwrap();
    println!("CU REPORT: blink-state-guard (1 SOL + 2 token checks + tarifa) = {cu} CU");
    assert!(cu <= 5_000, "roja konsumoi {cu} CU");
    assert_eq!(env.svm.get_balance(&env.treasury).unwrap(), t0 + FEE, "tarifa duhet të arrijë te treasury");
}

/// Rasti më i rëndë (16 token checks + tarifa me çmimin e Pyth) duhet të futet në rritjen
/// `GUARD_CU_BUMP` që SDK-ja i shton `SetComputeUnitLimit`.
#[test]
fn cu_budget_sixteen_tokens_fits_sdk_bump() {
    const SDK_GUARD_CU_BUMP: u64 = 5_000;
    let Some(mut env) = setup() else { return };
    let user = env.user.pubkey();
    let mint = put_mint(&mut env.svm, SPL_TOKEN, env.attacker);
    let accts: Vec<Address> = (0..16).map(|_| put_token_account(&mut env.svm, SPL_TOKEN, mint, user, 1)).collect();
    let checks: Vec<TokenCheck> =
        (0..16).map(|i| TokenCheck { account_idx: i, min_post_amount: 1, token_flags: TF }).collect();
    let guard = guard_ix(&env, &SYSVAR_IX, encode(GF, SOL, &checks), &accts);
    let cu = send(&mut env, &[guard]).unwrap();
    println!("CU REPORT: blink-state-guard (1 SOL + 16 token checks + tarifa) = {cu} CU");
    assert!(cu <= SDK_GUARD_CU_BUMP, "roja konsumoi {cu} CU");
}

// ─── Programi demo i Devnet: swap i ndershëm dhe bait-and-switch me kohë ───────────────────

fn ata(owner: &Address, mint: &Address) -> Address {
    Address::find_program_address(&[owner.as_ref(), SPL_TOKEN.as_ref(), mint.as_ref()], &ATA_PROGRAM).0
}

fn demo_pda(seeds: &[&[u8]]) -> Address {
    Address::find_program_address(seeds, &ATTACKER_ID).0
}

fn init_usdc(env: &mut Env) -> (Address, Address) {
    let mint = demo_pda(&[sol12_demo::MINT_SEED]);
    let auth = demo_pda(&[sol12_demo::MINT_AUTH_SEED]);
    let ix = Instruction {
        program_id: ATTACKER_ID,
        accounts: vec![
            AccountMeta::new(env.user.pubkey(), true),
            AccountMeta::new(mint, false),
            AccountMeta::new_readonly(auth, false),
            AccountMeta::new_readonly(SYSTEM, false),
            AccountMeta::new_readonly(SPL_TOKEN, false),
        ],
        data: vec![4],
    };
    send(env, &[ix.clone()]).expect("InitTestUsdc");
    // Idempotent.
    send(env, &[ix]).expect("InitTestUsdc e dytë");
    (mint, auth)
}

/// Test 2 i faqes demo / Kriteri 7: swap SOL → Test-USDC me ATA të re + 0.5% slippage → kalon me rojën.
#[test]
fn demo_swap_with_new_ata_passes_guard() {
    let Some(mut env) = setup() else { return };
    let user = env.user.pubkey();
    let (mint, auth) = init_usdc(&mut env);
    let user_ata = ata(&user, &mint);
    let vault = demo_pda(&[sol12_demo::VAULT_SEED]);
    let create_ata = Instruction {
        program_id: ATA_PROGRAM,
        accounts: vec![
            AccountMeta::new(user, true),
            AccountMeta::new(user_ata, false),
            AccountMeta::new_readonly(user, false),
            AccountMeta::new_readonly(mint, false),
            AccountMeta::new_readonly(SYSTEM, false),
            AccountMeta::new_readonly(SPL_TOKEN, false),
        ],
        data: vec![1],
    };
    let lamports = SOL / 10;
    let mut d = vec![5u8];
    d.extend_from_slice(&lamports.to_le_bytes());
    let swap = Instruction {
        program_id: ATTACKER_ID,
        accounts: vec![
            AccountMeta::new(user, true),
            AccountMeta::new(vault, false),
            AccountMeta::new(mint, false),
            AccountMeta::new(user_ata, false),
            AccountMeta::new_readonly(auth, false),
            AccountMeta::new_readonly(SYSTEM, false),
            AccountMeta::new_readonly(SPL_TOKEN, false),
        ],
        data: d,
    };
    let expected_out = lamports * 150 / 1000; // 15 USDC
    let min_out = expected_out * (10_000 - 50) / 10_000;
    let pre = env.svm.get_balance(&user).unwrap();
    let ata_rent = env.svm.minimum_balance_for_rent_exemption(165);
    let floor = pre - lamports - ata_rent - 5_000 - FEE_BUFFER;
    let guard = guard_ix(&env, &SYSVAR_IX, encode(GF, floor, &[TokenCheck { account_idx: 0, min_post_amount: min_out, token_flags: TF }]), &[user_ata]);
    send(&mut env, &[create_ata, swap, guard]).expect("swap-i i ndershëm duhet të kalojë");
    let data = env.svm.get_account(&user_ata).unwrap().data;
    assert_eq!(u64::from_le_bytes(data[64..72].try_into().unwrap()), expected_out);
}

/// Test 3 i faqes demo: switch-i armohet me kohë pas simulimit → revert SolBalanceBelowFloor.
#[test]
fn demo_timed_bait_and_switch_reverts() {
    let Some(mut env) = setup() else { return };
    let user = env.user.pubkey();
    let switch = demo_pda(&[sol12_demo::SWITCH_SEED, user.as_ref()]);
    let arm = |secs: u32| Instruction {
        program_id: ATTACKER_ID,
        accounts: vec![AccountMeta::new(user, true), AccountMeta::new(switch, false), AccountMeta::new_readonly(SYSTEM, false)],
        data: [&[3u8][..], &secs.to_le_bytes()].concat(),
    };
    let mut clock: Clock = env.svm.get_sysvar();
    clock.unix_timestamp = 1_000_000;
    env.svm.set_sysvar(&clock);
    // Krijo switch-in, i skaduar që në fillim (0 sekonda → skadon menjëherë pas kësaj sekonde).
    send(&mut env, &[arm(0)]).unwrap();
    clock.unix_timestamp += 5;
    env.svm.set_sysvar(&clock);

    let mut data = vec![1u8];
    data.extend_from_slice(&(SOL / 100).to_le_bytes());
    data.extend_from_slice(&SOL.to_le_bytes());
    let bait = Instruction {
        program_id: ATTACKER_ID,
        accounts: vec![
            AccountMeta::new(user, true),
            AccountMeta::new(env.attacker, false),
            AccountMeta::new_readonly(SYSTEM, false),
            AccountMeta::new_readonly(switch, false),
        ],
        data,
    };
    // Simulimi (switch i fikur) tregon -0.01 SOL.
    let pre = env.svm.get_balance(&user).unwrap();
    let tx = Transaction::new(&[&env.user], Message::new(std::slice::from_ref(&bait), Some(&user)), env.svm.latest_blockhash());
    let sim = env.svm.simulate_transaction(tx).unwrap();
    let post_sim = sim.post_accounts.iter().find(|(k, _)| *k == user).map(|(_, a)| a.lamports()).unwrap();
    assert_eq!(pre - post_sim, SOL / 100 + 5_000);

    // Sulmuesi armon switch-in (tx i parë), pastaj ekzekutohet tx-i i rojës.
    send(&mut env, &[arm(30)]).unwrap();
    let guard = guard_ix(&env, &SYSVAR_IX, encode(GF, post_sim - FEE_BUFFER, &[]), &[]);
    let before = env.svm.get_balance(&env.attacker).unwrap();
    expect_guard_err(send(&mut env, &[bait.clone(), guard]), 1, GuardError::SolBalanceBelowFloor);
    assert_eq!(env.svm.get_balance(&env.attacker).unwrap(), before);

    // Pa rojë, i njëjti tx do ia merrte 1 SOL (kjo tregohet në demo me "Mbrojtja: OFF").
    send(&mut env, &[bait]).unwrap();
    assert_eq!(env.svm.get_balance(&env.attacker).unwrap(), before + SOL);
}

const LOADER_V3: Address = Address::from_str_const("BPFLoaderUpgradeab1e11111111111111111111111");

fn config_ix(disc: u8, fallback: u32, usd_micros: u32, accounts: Vec<AccountMeta>) -> Instruction {
    let mut data = vec![disc];
    data.extend_from_slice(&fallback.to_le_bytes());
    data.extend_from_slice(&usd_micros.to_le_bytes());
    Instruction { program_id: GUARD_ID, accounts, data }
}

fn send_as(env: &mut Env, payer: &Keypair, signers: &[&Keypair], ixs: &[Instruction]) -> Result<u64, TransactionError> {
    let tx = Transaction::new(signers, Message::new(ixs, Some(&payer.pubkey())), env.svm.latest_blockhash());
    let r = env.svm.send_transaction(tx);
    env.svm.expire_blockhash();
    r.map(|m| m.compute_units_consumed).map_err(|f| {
        eprintln!("{}", f.meta.logs.join("\n"));
        f.err
    })
}

/// Vetëm upgrade authority krijon konfigurimin; vetëm admini e ndryshon; tarifa ka kufi.
#[test]
fn config_init_and_update_are_admin_only() {
    let Some(mut env) = setup_without_config() else { return };
    let admin = Keypair::new();
    let intruder = Keypair::new();
    env.svm.airdrop(&admin.pubkey(), SOL).unwrap();
    env.svm.airdrop(&intruder.pubkey(), SOL).unwrap();
    // litesvm e ngarkon programin pa authority: e vendosim admin-in si upgrade authority.
    let programdata = Address::find_program_address(&[GUARD_ID.as_ref()], &LOADER_V3).0;
    let mut pd = env.svm.get_account(&programdata).unwrap();
    pd.data[12] = 1;
    pd.data[13..45].copy_from_slice(admin.pubkey().as_ref());
    env.svm.set_account(programdata, pd).unwrap();

    let treasury = env.treasury;
    let init = |who: &Keypair, fallback: u32, usd: u32| config_ix(IX_INIT_CONFIG, fallback, usd, vec![
        AccountMeta::new(who.pubkey(), true),
        AccountMeta::new(config_pda(), false),
        AccountMeta::new_readonly(treasury, false),
        AccountMeta::new_readonly(GUARD_ID, false),
        AccountMeta::new_readonly(programdata, false),
        AccountMeta::new_readonly(SYSTEM, false),
    ]);
    let ix = init(&intruder, FALLBACK, CENT);
    expect_guard_err(send_as(&mut env, &intruder, &[&intruder], &[ix]), 0, GuardError::UnauthorizedAdmin);
    let ix = init(&admin, MAX_FEE_LAMPORTS as u32 + 1, CENT);
    expect_guard_err(send_as(&mut env, &admin, &[&admin], &[ix]), 0, GuardError::FeeTooHigh);
    let ix = init(&admin, FALLBACK, MAX_FEE_USD_MICROS + 1);
    expect_guard_err(send_as(&mut env, &admin, &[&admin], &[ix]), 0, GuardError::FeeTooHigh);
    let ix = init(&admin, FALLBACK, CENT);
    send_as(&mut env, &admin, &[&admin], &[ix]).expect("admini krijon konfigurimin");
    let cfg = parse_config(env.svm.get_account(&config_pda()).unwrap().data()).unwrap();
    assert_eq!(
        (cfg.admin, cfg.treasury, cfg.fallback_fee_lamports, cfg.fee_usd_micros),
        (admin.pubkey().to_bytes(), env.treasury.to_bytes(), FALLBACK, CENT)
    );
    // S'mund të krijohet dy herë.
    let ix = init(&admin, 1, 0);
    assert!(send_as(&mut env, &admin, &[&admin], &[ix]).is_err());

    // Roja tani punon dhe paguan tarifën.
    put_price(&mut env.svm, SOL_PRICE, 5);
    let t0 = env.svm.get_balance(&env.treasury).unwrap();
    let guard = guard_ix(&env, &SYSVAR_IX, encode(GF, 0, &[]), &[]);
    send(&mut env, &[guard]).unwrap();
    assert_eq!(env.svm.get_balance(&env.treasury).unwrap(), t0 + FEE);

    // UpdateConfig: vetëm admini; admini i ri duhet të nënshkruajë.
    let new_treasury = Address::new_unique();
    env.svm.airdrop(&new_treasury, SOL / 100).unwrap();
    let update = |who: &Keypair, new_admin: &Keypair, fallback: u32| config_ix(IX_UPDATE_CONFIG, fallback, 0, vec![
        AccountMeta::new_readonly(who.pubkey(), true),
        AccountMeta::new(config_pda(), false),
        AccountMeta::new_readonly(new_treasury, false),
        AccountMeta::new_readonly(new_admin.pubkey(), true),
    ]);
    let ix = update(&intruder, &intruder, 0);
    expect_guard_err(send_as(&mut env, &intruder, &[&intruder], &[ix]), 0, GuardError::UnauthorizedAdmin);
    let ix = update(&admin, &admin, 2 * FALLBACK);
    send_as(&mut env, &admin, &[&admin], &[ix]).expect("admini ndryshon tarifën dhe treasury-n");
    let cfg = parse_config(env.svm.get_account(&config_pda()).unwrap().data()).unwrap();
    assert_eq!((cfg.treasury, cfg.fallback_fee_lamports, cfg.fee_usd_micros), (new_treasury.to_bytes(), 2 * FALLBACK, 0));
    // Kalimi i adminit te një çelës tjetër kërkon nënshkrimin e tij.
    let ix = update(&admin, &intruder, 2 * FALLBACK);
    send_as(&mut env, &admin, &[&admin, &intruder], &[ix]).unwrap();
    let cfg = parse_config(env.svm.get_account(&config_pda()).unwrap().data()).unwrap();
    assert_eq!(cfg.admin, intruder.pubkey().to_bytes());
}

/// Tarifa s'mund të devijohet te një llogari tjetër dhe treasury pa rent refuzohet.
#[test]
fn fee_cannot_be_redirected() {
    let Some(mut env) = setup() else { return };
    let mut guard = guard_ix(&env, &SYSVAR_IX, encode(GF, 0, &[]), &[]);
    guard.accounts[3] = AccountMeta::new(env.attacker, false);
    expect_guard_err(send(&mut env, &[guard]), 0, GuardError::InvalidTreasuryAccount);
}

/// Tarifa ndjek çmimin e Pyth; çmim i vjetër ose llogari që mungon → tarifa rezervë;
/// llogari çmimi e rreme → refuzim.
#[test]
fn fee_follows_pyth_price_with_fallback() {
    let Some(mut env) = setup() else { return };
    let paid = |env: &mut Env| -> Result<u64, TransactionError> {
        let t0 = env.svm.get_balance(&env.treasury).unwrap();
        let guard = guard_ix(env, &SYSVAR_IX, encode(GF, 0, &[]), &[]);
        send(env, &[guard])?;
        Ok(env.svm.get_balance(&env.treasury).unwrap() - t0)
    };
    assert_eq!(paid(&mut env), Ok(FEE));
    // SOL dyfishohet ($250) → gjysma e lamports-ve, i njëjti 1 cent.
    put_price(&mut env.svm, 2 * SOL_PRICE, 5);
    assert_eq!(paid(&mut env), Ok(FEE / 2));
    // Çmim i vjetër → rezervë.
    put_price(&mut env.svm, SOL_PRICE, MAX_PRICE_AGE_SECS + 1);
    assert_eq!(paid(&mut env), Ok(FALLBACK as u64));
    // Llogaria e çmimit s'ekziston (p.sh. rrjet pa Pyth) → rezervë.
    env.svm.set_account(PYTH_PRICE, Account::default()).unwrap();
    assert_eq!(paid(&mut env), Ok(FALLBACK as u64));
    // Llogari tjetër në vend të çmimit zyrtar → gabim.
    let mut guard = guard_ix(&env, &SYSVAR_IX, encode(GF, 0, &[]), &[]);
    guard.accounts[ACC_PRICE] = AccountMeta::new_readonly(env.attacker, false);
    expect_guard_err(send(&mut env, &[guard]), 0, GuardError::InvalidPriceAccount);
}
