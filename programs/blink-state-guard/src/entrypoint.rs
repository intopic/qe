use crate::{
    error::GuardError,
    layout::*,
    verify::{upgrade_authority, verify, Account},
};
use pinocchio::{
    cpi::{Seed, Signer},
    no_allocator, nostd_panic_handler, program_entrypoint,
    sysvars::{clock::Clock, rent::Rent, Sysvar},
    AccountView, Address, ProgramResult,
};
use pinocchio_system::instructions::{CreateAccount, Transfer};

const MAX_ACCOUNTS: usize = TOKEN_ACCOUNTS_BASE + MAX_TOKEN_CHECKS;

// Çdo llogari pas MAX_ACCOUNTS injorohet nga entrypoint-i.
program_entrypoint!(process_instruction, MAX_ACCOUNTS);
no_allocator!();
nostd_panic_handler!();

struct View<'a>(&'a AccountView);

impl Account for View<'_> {
    #[inline(always)]
    fn key(&self) -> &[u8; 32] {
        self.0.address().as_array()
    }
    #[inline(always)]
    fn owner(&self) -> [u8; 32] {
        self.0.owner().to_bytes()
    }
    #[inline(always)]
    fn is_signer(&self) -> bool {
        self.0.is_signer()
    }
    #[inline(always)]
    fn lamports(&self) -> u64 {
        self.0.lamports()
    }
    #[inline(always)]
    fn data(&self) -> &[u8] {
        // SAFETY: këto referenca përdoren vetëm brenda `verify` / `upgrade_authority`, para çdo CPI
        // dhe para çdo borrow mutable, kështu që asnjë referencë mutable s'ekziston njëkohësisht.
        unsafe { self.0.borrow_unchecked() }
    }
}

#[cfg(target_os = "solana")]
#[inline(always)]
fn stack_height() -> u64 {
    unsafe { pinocchio::syscalls::sol_get_stack_height() }
}

/// Vetëm për `cargo check --features entry-check` në host (jo për prodhim).
#[cfg(not(target_os = "solana"))]
fn stack_height() -> u64 {
    1
}

#[inline(never)]
fn process_instruction(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    match data.first() {
        Some(&IX_ASSERT_POST_STATE) => assert_post_state(program_id, accounts, data),
        Some(&IX_INIT_CONFIG) => init_config(program_id, accounts, data),
        Some(&IX_UPDATE_CONFIG) => update_config(program_id, accounts, data),
        _ => Err(GuardError::InvalidInstructionData.into()),
    }
}

fn assert_post_state(program_id: &Address, accounts: &[AccountView], data: &[u8]) -> ProgramResult {
    // Kopje e vogël në stack (pa heap): maksimumi MAX_ACCOUNTS referenca.
    let mut views: [core::mem::MaybeUninit<View>; MAX_ACCOUNTS] = [const { core::mem::MaybeUninit::uninit() }; MAX_ACCOUNTS];
    let n = accounts.len().min(MAX_ACCOUNTS);
    for i in 0..n {
        views[i].write(View(&accounts[i]));
    }
    // SAFETY: elementet 0..n janë inicializuar më sipër.
    let views: &[View] = unsafe { core::slice::from_raw_parts(views.as_ptr() as *const View, n) };
    let fee = verify(program_id.as_array(), views, data, stack_height(), Clock::get()?.unix_timestamp)?;

    // Tarifa merret vetëm pasi kontrollet kanë kaluar; nëse transaksioni anulohet, s'merret as ajo.
    if fee > 0 {
        Transfer { from: &accounts[ACC_USER], to: &accounts[ACC_TREASURY], lamports: fee }.invoke()?;
    }
    Ok(())
}

/// Treasury duhet të mbetet rent-exempt pas çdo tarife të vogël, përndryshe çdo roje do dështonte.
fn check_treasury(treasury: &AccountView) -> ProgramResult {
    if !Rent::get()?.is_exempt(treasury.lamports(), treasury.data_len()) {
        return Err(GuardError::InvalidTreasuryAccount.into());
    }
    Ok(())
}

fn init_config(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [authority, config, treasury, program, program_data, system, ..] = &mut *accounts else {
        return Err(GuardError::NotEnoughAccounts.into());
    };
    let (fallback_fee_lamports, fee_usd_micros) = parse_fee_ix(data, IX_INIT_CONFIG)?;
    if system.address().as_array() != &crate::verify::SYSTEM_PROGRAM_ID {
        return Err(GuardError::InvalidSystemProgram.into());
    }
    let program_data_view = View(program_data);
    let expected = upgrade_authority(program_id.as_array(), &View(program), &program_data_view)?;
    if !authority.is_signer() || expected != authority.address().as_ref() {
        return Err(GuardError::UnauthorizedAdmin.into());
    }
    check_treasury(treasury)?;

    let (pda, bump) = pda_config(program_id);
    if &pda != config.address() {
        return Err(GuardError::InvalidConfigAccount.into());
    }
    let bump_seed = [bump];
    let seeds = [Seed::from(CONFIG_SEED), Seed::from(&bump_seed)];
    // Dështon vetë nëse konfigurimi ekziston tashmë (CreateAccount mbi llogari me lamports).
    CreateAccount {
        from: authority,
        to: config,
        lamports: Rent::get()?.try_minimum_balance(CONFIG_LEN)?,
        space: CONFIG_LEN as u64,
        owner: program_id,
    }
    .invoke_signed(&[Signer::from(&seeds)])?;

    let cfg = Config {
        bump,
        admin: authority.address().to_bytes(),
        treasury: treasury.address().to_bytes(),
        fallback_fee_lamports,
        fee_usd_micros,
    };
    write_config(&mut config.try_borrow_mut()?, &cfg);
    Ok(())
}

fn update_config(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [admin, config, treasury, new_admin, ..] = &mut *accounts else {
        return Err(GuardError::NotEnoughAccounts.into());
    };
    let (fallback_fee_lamports, fee_usd_micros) = parse_fee_ix(data, IX_UPDATE_CONFIG)?;
    if !config.owned_by(program_id) {
        return Err(GuardError::InvalidConfigAccount.into());
    }
    let mut cfg = parse_config(&*config.try_borrow()?)?;
    // Admini i ri duhet të nënshkruajë: s'mund të kalohet kontrolli te një çelës i gabuar.
    if !admin.is_signer() || admin.address().as_array() != &cfg.admin || !new_admin.is_signer() {
        return Err(GuardError::UnauthorizedAdmin.into());
    }
    check_treasury(treasury)?;
    cfg.admin = new_admin.address().to_bytes();
    cfg.treasury = treasury.address().to_bytes();
    cfg.fallback_fee_lamports = fallback_fee_lamports;
    cfg.fee_usd_micros = fee_usd_micros;
    write_config(&mut config.try_borrow_mut()?, &cfg);
    Ok(())
}

#[cfg(target_os = "solana")]
fn pda_config(program_id: &Address) -> (Address, u8) {
    Address::find_program_address(&[CONFIG_SEED], program_id)
}

#[cfg(not(target_os = "solana"))]
fn pda_config(_: &Address) -> (Address, u8) {
    unimplemented!("vetëm on-chain")
}
