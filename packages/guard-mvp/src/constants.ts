import { PublicKey } from '@solana/web3.js';

export const SYSTEM_PROGRAM_ID = new PublicKey('11111111111111111111111111111111');
export const SPL_TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
export const TOKEN_2022_PROGRAM_ID = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
export const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
export const STAKE_PROGRAM_ID = new PublicKey('Stake11111111111111111111111111111111111111');
export const COMPUTE_BUDGET_PROGRAM_ID = new PublicKey('ComputeBudget111111111111111111111111111111');
export const SYSVAR_INSTRUCTIONS_ID = new PublicKey('Sysvar1nstructions1111111111111111111111111');
export const WSOL_MINT = new PublicKey('So11111111111111111111111111111111111111112');

/**
 * ID-ja e programit blink-state-guard. Vendoset pas deploy-it në Devnet/Mainnet;
 * deri atëherë kalohet me `guardProgramId` te `guardTransaction`.
 */
export const DEFAULT_GUARD_PROGRAM_ID: PublicKey | null = null;

export const PACKET_DATA_SIZE = 1232;
/** Roja + tarifa me çmimin e Pyth konsumon ~2,600 CU me 2 token checks dhe ~4,100 me 16 (litesvm). */
export const GUARD_CU_BUMP = 5_000;
export const MAX_CU_LIMIT = 1_400_000;
export const DEFAULT_CU_PER_IX = 200_000;
export const DEFAULT_FEE_SAFETY_BUFFER = 50_000n;
export const DEFAULT_SLIPPAGE_BPS = 50;
export const MAX_TOKEN_CHECKS = 16;
export const TOKEN_ACCOUNT_LEN = 165;
export const U64_MAX = 0xffff_ffff_ffff_ffffn;

/** Kodet e gabimeve të programit (ProgramError::Custom). Duhet të përputhen me `error.rs`. */
export const GuardErrorCode = {
  InvalidInstructionData: 0x1200,
  NotEnoughAccounts: 0x1201,
  MissingUserSignature: 0x1202,
  InvalidSysvarAccount: 0x1203,
  GuardNotLastInstruction: 0x1204,
  CpiInvocationForbidden: 0x1205,
  SolBalanceBelowFloor: 0x1206,
  UserOwnerTampered: 0x1207,
  TokenAccountClosedUnexpectedly: 0x1208,
  InvalidTokenAccount: 0x1209,
  TokenBalanceBelowFloor: 0x120a,
  TokenOwnerChanged: 0x120b,
  UnexpectedDelegateSet: 0x120c,
  UnexpectedCloseAuthority: 0x120d,
  InvalidAccountIndex: 0x120e,
  InvalidConfigAccount: 0x120f,
  InvalidTreasuryAccount: 0x1210,
  InvalidSystemProgram: 0x1211,
  UnauthorizedAdmin: 0x1212,
  FeeTooHigh: 0x1213,
  InvalidPriceAccount: 0x1214,
} as const;
export type GuardErrorName = keyof typeof GuardErrorCode;

export function guardErrorName(code: number): GuardErrorName | undefined {
  return (Object.keys(GuardErrorCode) as GuardErrorName[]).find((k) => GuardErrorCode[k] === code);
}
