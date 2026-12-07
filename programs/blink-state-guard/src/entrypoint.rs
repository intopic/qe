use crate::verify::{verify, Account};
use pinocchio::{
    error::ProgramError, no_allocator, nostd_panic_handler, program_entrypoint, AccountView, Address,
    ProgramResult,
};

// Roja pranon maksimumi 2 + 16 llogari; çdo llogari tjetër injorohet nga entrypoint-i.
program_entrypoint!(process_instruction, { 2 + crate::layout::MAX_TOKEN_CHECKS });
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
        // SAFETY: roja nuk merr kurrë borrow mutable dhe nuk bën CPI, kështu që asnjë
        // referencë mutable ndaj këtyre të dhënave nuk ekziston gjatë ekzekutimit.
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
    // Kopje e vogël në stack (pa heap): maksimumi 18 referenca.
    let mut views: [core::mem::MaybeUninit<View>; 2 + crate::layout::MAX_TOKEN_CHECKS] =
        [const { core::mem::MaybeUninit::uninit() }; 2 + crate::layout::MAX_TOKEN_CHECKS];
    let n = accounts.len().min(views.len());
    for i in 0..n {
        views[i].write(View(&accounts[i]));
    }
    // SAFETY: elementet 0..n janë inicializuar më sipër.
    let views: &[View] = unsafe { core::slice::from_raw_parts(views.as_ptr() as *const View, n) };
    verify(program_id.as_array(), views, data, stack_height()).map_err(ProgramError::from)
}
