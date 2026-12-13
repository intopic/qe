//! Kodet e gabimeve të rojes. Kthehen si `ProgramError::Custom(code)`.
//! Numrat janë pjesë e ABI-së publike (SDK-ja dhe portofolat i lexojnë): MOS i ndrysho.

use pinocchio::error::ProgramError;

#[repr(u32)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GuardError {
    /// Instruksioni ka format të pavlefshëm (diskriminues, gjatësi, N > 16, bajtë tepër).
    InvalidInstructionData = 0x1200,
    /// Mungojnë llogaritë e kërkuara (user, sysvar ose token accounts).
    NotEnoughAccounts = 0x1201,
    /// accounts[0] nuk është nënshkrues.
    MissingUserSignature = 0x1202,
    /// accounts[1] nuk është Sysvar1nstructions1111111111111111111111111.
    InvalidSysvarAccount = 0x1203,
    /// Roja nuk është instruksioni i fundit i transaksionit.
    GuardNotLastInstruction = 0x1204,
    /// Roja u thirr brenda një CPI (stack height != 1 ose program id i ndryshëm në sysvar).
    CpiInvocationForbidden = 0x1205,
    /// Bilanci SOL i përdoruesit ra nën kufirin e pranuar.
    SolBalanceBelowFloor = 0x1206,
    /// Llogaria e përdoruesit nuk është më pronë e System Program (Assign).
    UserOwnerTampered = 0x1207,
    /// Llogaria token u mbyll, por kjo nuk ishte e lejuar.
    TokenAccountClosedUnexpectedly = 0x1208,
    /// Llogaria nuk është llogari token e vlefshme (owner program, gjatësi, lloj, gjendje).
    InvalidTokenAccount = 0x1209,
    /// Bilanci i tokenit ra nën kufirin e pranuar.
    TokenBalanceBelowFloor = 0x120A,
    /// Pronari i llogarisë token nuk është më përdoruesi (SetAuthority AccountOwner).
    TokenOwnerChanged = 0x120B,
    /// U vendos një delegate në llogarinë token (Approve).
    UnexpectedDelegateSet = 0x120C,
    /// U vendos një close authority e huaj (SetAuthority CloseAccount).
    UnexpectedCloseAuthority = 0x120D,
    /// account_idx tregon jashtë listës së llogarive.
    InvalidAccountIndex = 0x120E,
    /// Llogaria e konfigurimit nuk është e këtij programi ose ka format të pavlefshëm.
    InvalidConfigAccount = 0x120F,
    /// Llogaria e tarifave nuk përputhet me konfigurimin ose s'është rent-exempt.
    InvalidTreasuryAccount = 0x1210,
    /// Llogaria e System Program mungon ose është e gabuar.
    InvalidSystemProgram = 0x1211,
    /// Nënshkruesi nuk është admini (ose upgrade authority për inicializimin).
    UnauthorizedAdmin = 0x1212,
    /// Tarifa e kërkuar është mbi `MAX_FEE_LAMPORTS` ose `MAX_FEE_USD_MICROS`.
    FeeTooHigh = 0x1213,
    /// Llogaria e çmimit nuk është llogaria zyrtare SOL/USD e Pyth.
    InvalidPriceAccount = 0x1214,
}

impl From<GuardError> for ProgramError {
    #[inline(always)]
    fn from(e: GuardError) -> Self {
        ProgramError::Custom(e as u32)
    }
}
