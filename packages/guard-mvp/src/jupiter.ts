// Lexon slippage-in që ka zgjedhur vetë Jupiter v6 nga instruksioni i swap-it, që kufiri i rojes
// të mos jetë më i ngushtë se mbrojtja e Jupiter-it (përndryshe roja do të kthente swap-e legjitime).
// Layout-et: IDL i Jupiter v6 (sevenlabs-hq/carbon jupiter-swap-decoder).
import { PublicKey } from '@solana/web3.js';

export const JUPITER_V6_PROGRAM_ID = new PublicKey('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4');

type Kind = { exactOut: boolean } & ({ v1: true } | { v1: false; slippageOffset: number });
const D = (b: number[]) => b.join(',');
const KINDS = new Map<string, Kind>([
  // v1: ... slippage_bps u16 | platform_fee_bps u8 në fund të të dhënave.
  [D([229, 23, 203, 151, 122, 227, 173, 42]), { v1: true, exactOut: false }], // route
  [D([150, 86, 71, 116, 167, 93, 14, 104]), { v1: true, exactOut: false }], // route_with_token_ledger
  [D([193, 32, 155, 51, 65, 214, 156, 129]), { v1: true, exactOut: false }], // shared_accounts_route
  [D([230, 121, 143, 80, 119, 159, 106, 170]), { v1: true, exactOut: false }], // shared_accounts_route_with_token_ledger
  [D([208, 51, 239, 151, 123, 43, 237, 92]), { v1: true, exactOut: true }], // exact_out_route
  [D([176, 209, 105, 168, 154, 125, 69, 62]), { v1: true, exactOut: true }], // shared_accounts_exact_out_route
  // v2: [id u8] | amount u64 | quoted u64 | slippage_bps u16 | ... (route_plan në fund).
  [D([187, 100, 250, 204, 49, 196, 175, 20]), { v1: false, slippageOffset: 24, exactOut: false }], // route_v2
  [D([209, 152, 83, 147, 124, 254, 216, 233]), { v1: false, slippageOffset: 25, exactOut: false }], // shared_accounts_route_v2
  [D([157, 138, 184, 82, 21, 244, 243, 36]), { v1: false, slippageOffset: 24, exactOut: true }], // exact_out_route_v2
  [D([53, 96, 229, 202, 216, 187, 250, 24]), { v1: false, slippageOffset: 25, exactOut: true }], // shared_accounts_exact_out_route_v2
]);

export interface JupiterSwapInfo {
  slippageBps: number;
  exactOut: boolean;
}

/** Slippage-i më i madh mes swap-eve Jupiter top-level; null nëse transaksioni s'ka swap Jupiter. */
export function jupiterSlippage(ixs: { programId: PublicKey; data: Uint8Array }[]): JupiterSwapInfo | null {
  let found = false;
  let maxBps = 0;
  let exactOut = false;
  for (const ix of ixs) {
    if (!ix.programId.equals(JUPITER_V6_PROGRAM_ID) || ix.data.length < 11) continue;
    const kind = KINDS.get(D(Array.from(ix.data.subarray(0, 8))));
    if (!kind) continue;
    const at = kind.v1 ? ix.data.length - 3 : kind.slippageOffset;
    if (at + 2 > ix.data.length) continue;
    const bps = ix.data[at]! | (ix.data[at + 1]! << 8);
    if (bps > 10_000) continue;
    found = true;
    maxBps = Math.max(maxBps, bps);
    exactOut ||= kind.exactOut;
  }
  return found ? { slippageBps: maxBps, exactOut } : null;
}
