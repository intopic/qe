import { describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import { JUPITER_V6_PROGRAM_ID, jupiterSlippage } from '../src/jupiter';
import { computeBounds, receivedFloor, spentFloor } from '../src/bounds';

const u64 = (n: number) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n), true); return [...b]; };
const u16 = (n: number) => [n & 0xff, n >> 8];
const ix = (data: number[]) => ({ programId: JUPITER_V6_PROGRAM_ID, data: Uint8Array.from(data) });

describe('Jupiter slippage', () => {
  it('lexon route v1 (slippage në fund)', () => {
    const d = [229, 23, 203, 151, 122, 227, 173, 42, 1, 0, 0, 0, 9, 9, 9, ...u64(1e9), ...u64(150e6), ...u16(300), 0];
    expect(jupiterSlippage([ix(d)])).toEqual({ slippageBps: 300, exactOut: false });
  });
  it('lexon shared_accounts_route_v2 (offset 25)', () => {
    const d = [209, 152, 83, 147, 124, 254, 216, 233, 7, ...u64(1e9), ...u64(150e6), ...u16(150), ...u16(0), ...u16(0), 0, 0, 0, 0];
    expect(jupiterSlippage([ix(d)])).toEqual({ slippageBps: 150, exactOut: false });
  });
  it('njeh exact_out dhe injoron programe të tjera', () => {
    const d = [208, 51, 239, 151, 123, 43, 237, 92, 0, 0, 0, 0, ...u64(1), ...u64(2), ...u16(50), 0];
    expect(jupiterSlippage([ix(d)])?.exactOut).toBe(true);
    expect(jupiterSlippage([{ programId: Keypair.generate().publicKey, data: Uint8Array.from(d) }])).toBeNull();
  });
  it('kufijtë: marrja ul me slippage, exact-out lejon pagesë më të madhe', () => {
    expect(receivedFloor(0n, 150_000_000n, 300)).toBe(145_500_000n);
    expect(spentFloor(10_000n, 9_000n, 100)).toBe(8_990n);
    const user = Keypair.generate().publicKey;
    const b = computeBounds({ user, preLamports: 2_000_000_000n, postLamports: 1_000_000_000n, userOwnedBySystem: true, tokens: [], slippageBps: 100, exactOut: true, feeBuffer: 0n });
    expect(b.assert.minPostLamports).toBe(990_000_000n);
  });
});
