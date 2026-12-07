//! # sol12-demo — VETËM për teste dhe demo në Devnet
//!
//! Instruksionet (bajti i parë = diskriminuesi):
//! * `0 DrainSol { amount u64 }` — merr `amount` lamports nga viktima (që ka nënshkruar).
//!   Accounts: `[victim (s,w), attacker (w), system]`
//! * `1 BaitAndSwitch { small u64, big u64 }` — merr `small` kur `switch` është i fikur (gjatë simulimit),
//!   por `big` kur sulmuesi e ka "armuar" para ekzekutimit real.
//!   Accounts: `[victim (s,w), attacker (w), system, switch]`. Switch-i që s'ekziston = i fikur; përndryshe është i armuar nëse
//!   `data[0] == 1` ose `clock.unix_timestamp <= i64(data[1..9])`.
//! * `2 CpiGuard { guard_data.. }` — thërret rojën përmes CPI (testi CpiInvocationForbidden).
//!   Accounts: `[victim (s), sysvar_instructions, guard_program]`
//! * `3 ArmSwitch { seconds u32 }` — krijon/arm-on PDA `["switch", user]` për `seconds` sekonda.
//!   Accounts: `[user (s,w), switch PDA (w), system]`
//! * `4 InitTestUsdc` — krijon (idempotent) mint-in Test-USDC (PDA `["test-usdc"]`, 6 decimale,
//!   autoritet PDA `["mint-auth"]`). Accounts: `[payer (s,w), mint PDA (w), mint_auth PDA, system, token]`
//! * `5 DemoSwap { lamports u64 }` — swap i ndershëm: `lamports` SOL → vault PDA `["vault"]`,
//!   mint `lamports * 150 / 1000` Test-USDC (1 SOL = 150 USDC) te ATA e përdoruesit.
//!   Accounts: `[user (s,w), vault PDA (w), mint PDA (w), user_ata (w), mint_auth PDA, system, token]`
#![cfg_attr(target_os = "solana", no_std)]

pub const SWITCH_SEED: &[u8] = b"switch";
pub const VAULT_SEED: &[u8] = b"vault";
pub const MINT_SEED: &[u8] = b"test-usdc";
pub const MINT_AUTH_SEED: &[u8] = b"mint-auth";
pub const SWITCH_LEN: usize = 9;
pub const USDC_PER_SOL_NUM: u64 = 150;
pub const USDC_PER_SOL_DEN: u64 = 1_000;

#[cfg(any(target_os = "solana", feature = "entry-check"))]
mod entrypoint {
    use super::*;
    use pinocchio::{
        cpi::{invoke, Seed, Signer},
        error::ProgramError,
        instruction::{InstructionAccount, InstructionView},
        no_allocator, nostd_panic_handler, program_entrypoint,
        sysvars::{clock::Clock, rent::Rent, Sysvar},
        AccountView, Address, ProgramResult,
    };
    use pinocchio_system::instructions::{CreateAccount, Transfer};
    use pinocchio_token::instructions::{InitializeMint2, MintTo};

    program_entrypoint!(process, 8);
    no_allocator!();
    nostd_panic_handler!();

    fn u64_at(d: &[u8], at: usize) -> Result<u64, ProgramError> {
        d.get(at..at + 8)
            .map(|b| u64::from_le_bytes(b.try_into().unwrap()))
            .ok_or(ProgramError::InvalidInstructionData)
    }

    #[cfg(not(target_os = "solana"))]
    fn pda(_: &[&[u8]], _: &Address, _: &AccountView) -> Result<u8, ProgramError> {
        unimplemented!("vetëm on-chain")
    }

    #[cfg(target_os = "solana")]
    fn pda(seeds: &[&[u8]], program_id: &Address, actual: &AccountView) -> Result<u8, ProgramError> {
        let (addr, bump) = Address::find_program_address(seeds, program_id);
        if &addr != actual.address() {
            return Err(ProgramError::InvalidSeeds);
        }
        Ok(bump)
    }

    fn is_armed(switch: &AccountView) -> Result<bool, ProgramError> {
        let d = unsafe { switch.borrow_unchecked() };
        if d.first() == Some(&1) {
            return Ok(true);
        }
        if d.len() >= SWITCH_LEN {
            let until = i64::from_le_bytes(d[1..9].try_into().unwrap());
            return Ok(Clock::get()?.unix_timestamp <= until);
        }
        Ok(false)
    }

    fn process(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
        match data.first() {
            Some(0) => {
                let [victim, attacker, _system, ..] = accounts else {
                    return Err(ProgramError::NotEnoughAccountKeys);
                };
                Transfer { from: victim, to: attacker, lamports: u64_at(data, 1)? }.invoke()
            }
            Some(1) => {
                let [victim, attacker, _system, switch, ..] = accounts else {
                    return Err(ProgramError::NotEnoughAccountKeys);
                };
                // Një switch që s'ekziston ende (PDA pa lamports) = i fikur.
                let armed = if switch.lamports() == 0 {
                    false
                } else if switch.owned_by(program_id) {
                    is_armed(switch)?
                } else {
                    return Err(ProgramError::IncorrectProgramId);
                };
                let amount = if armed { u64_at(data, 9)? } else { u64_at(data, 1)? };
                Transfer { from: victim, to: attacker, lamports: amount }.invoke()
            }
            Some(2) => {
                let [victim, sysvar, guard, ..] = accounts else {
                    return Err(ProgramError::NotEnoughAccountKeys);
                };
                let metas = [
                    InstructionAccount::readonly_signer(victim.address()),
                    InstructionAccount::readonly(sysvar.address()),
                ];
                let ix = InstructionView { program_id: guard.address(), data: &data[1..], accounts: &metas };
                invoke::<2, _>(&ix, &[&*victim, &*sysvar])
            }
            Some(3) => {
                let [user, switch, _system, ..] = accounts else {
                    return Err(ProgramError::NotEnoughAccountKeys);
                };
                if !user.is_signer() {
                    return Err(ProgramError::MissingRequiredSignature);
                }
                let secs = data.get(1..5).map(|b| u32::from_le_bytes(b.try_into().unwrap())).ok_or(ProgramError::InvalidInstructionData)?;
                let bump = [pda(&[SWITCH_SEED, user.address().as_ref()], program_id, switch)?];
                if switch.lamports() == 0 {
                    let seeds = [Seed::from(SWITCH_SEED), Seed::from(user.address().as_ref()), Seed::from(&bump)];
                    CreateAccount {
                        from: user,
                        to: switch,
                        lamports: Rent::get()?.try_minimum_balance(SWITCH_LEN)?,
                        space: SWITCH_LEN as u64,
                        owner: program_id,
                    }
                    .invoke_signed(&[Signer::from(&seeds)])?;
                }
                let until = Clock::get()?.unix_timestamp.saturating_add(secs as i64);
                let mut d = switch.try_borrow_mut()?;
                d[0] = 0;
                d[1..9].copy_from_slice(&until.to_le_bytes());
                Ok(())
            }
            Some(4) => {
                let [payer, mint, mint_auth, _system, _token, ..] = accounts else {
                    return Err(ProgramError::NotEnoughAccountKeys);
                };
                let bump = [pda(&[MINT_SEED], program_id, mint)?];
                pda(&[MINT_AUTH_SEED], program_id, mint_auth)?;
                if mint.lamports() > 0 {
                    return Ok(()); // tashmë ekziston
                }
                let seeds = [Seed::from(MINT_SEED), Seed::from(&bump)];
                CreateAccount {
                    from: payer,
                    to: mint,
                    lamports: Rent::get()?.try_minimum_balance(82)?,
                    space: 82,
                    owner: &pinocchio_token::ID,
                }
                .invoke_signed(&[Signer::from(&seeds)])?;
                InitializeMint2::new(mint, 6, mint_auth.address(), None).invoke()
            }
            Some(5) => {
                let [user, vault, mint, user_ata, mint_auth, _system, _token, ..] = accounts else {
                    return Err(ProgramError::NotEnoughAccountKeys);
                };
                let lamports = u64_at(data, 1)?;
                pda(&[VAULT_SEED], program_id, vault)?;
                pda(&[MINT_SEED], program_id, mint)?;
                let auth_bump = [pda(&[MINT_AUTH_SEED], program_id, mint_auth)?];
                Transfer { from: user, to: vault, lamports }.invoke()?;
                let out = lamports
                    .checked_mul(USDC_PER_SOL_NUM)
                    .ok_or(ProgramError::ArithmeticOverflow)?
                    / USDC_PER_SOL_DEN;
                let seeds = [Seed::from(MINT_AUTH_SEED), Seed::from(&auth_bump)];
                MintTo::<&AccountView>::new(mint, user_ata, mint_auth, out).invoke_signed(&[Signer::from(&seeds)])
            }
            _ => Err(ProgramError::InvalidInstructionData),
        }
    }
}
