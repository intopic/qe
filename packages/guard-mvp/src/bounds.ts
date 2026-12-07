import { PublicKey } from '@solana/web3.js';
import { MAX_TOKEN_CHECKS } from './constants.js';
import { TokenAccountState } from './accounts.js';
import {
  GF_CHECK_LAST_IX,
  GF_CHECK_USER_SYS_OWNER,
  TF_ALLOW_CLOSED_IF_ZERO,
  TF_REQUIRE_NO_CLOSE_AUTH,
  TF_REQUIRE_NO_DELEGATE,
  TF_REQUIRE_USER_OWNER,
  AssertPostState,
  TokenCheck,
} from './encode.js';

export interface TokenDiff {
  account: string;
  mint: string;
  programId: string;
  pre: bigint;
  post: bigint;
  delta: bigint;
  closed: boolean;
}

export interface BoundsInput {
  user: PublicKey;
  preLamports: bigint;
  postLamports: bigint;
  userOwnedBySystem: boolean;
  /** Llogaritë token të përdoruesit: gjendja para (null = s'ekzistonte) dhe pas simulimit (null = u mbyll). */
  tokens: { account: PublicKey; pre: TokenAccountState | null; post: TokenAccountState | null }[];
  slippageBps: number;
  /** Marzhi për tarifat (base + priority + rritja e CU). */
  feeBuffer: bigint;
}

export interface BoundsResult {
  assert: AssertPostState;
  diffs: TokenDiff[];
  /** Llogari që s'u futën dot (> 16 kontrolle). */
  skipped: string[];
}

/** min_post_B = pre + floor(Δ · (10000 - bps) / 10000); për Δ ≤ 0 kufiri është vetë post_sim. */
export function receivedFloor(pre: bigint, post: bigint, slippageBps: number): bigint {
  if (post <= pre) return post;
  const bps = BigInt(Math.min(10_000, Math.max(0, Math.floor(slippageBps))));
  return pre + ((post - pre) * (10_000n - bps)) / 10_000n;
}

export function computeBounds(i: BoundsInput): BoundsResult {
  const minPostLamports = i.postLamports > i.feeBuffer ? i.postLamports - i.feeBuffer : 0n;
  const diffs: TokenDiff[] = [];
  const checks: (TokenCheck & { changed: boolean })[] = [];

  for (const t of i.tokens) {
    const ref = t.post ?? t.pre;
    if (!ref) continue;
    const pre = t.pre?.amount ?? 0n;
    const post = t.post?.amount ?? 0n;
    diffs.push({
      account: t.account.toBase58(),
      mint: ref.mint.toBase58(),
      programId: ref.programId.toBase58(),
      pre,
      post,
      delta: post - pre,
      closed: !!t.pre && !t.post,
    });

    if (!t.post) {
      // U mbyll në simulim (p.sh. WSOL pas swap-it): lejohet vetëm mbyllja. Nëse në ekzekutimin real
      // llogaria mbetet e hapur (bait-and-switch), ajo duhet të jetë ende e përdoruesit, pa delegate
      // dhe pa close authority të huaj.
      checks.push({
        account: t.account,
        minPostAmount: 0n,
        flags: TF_ALLOW_CLOSED_IF_ZERO | TF_REQUIRE_USER_OWNER | TF_REQUIRE_NO_DELEGATE | TF_REQUIRE_NO_CLOSE_AUTH,
        changed: true,
      });
      continue;
    }
    // Llogaria duhet të mbetet e përdoruesit; flamujt vendosen vetëm nëse simulimi i plotëson,
    // që roja të mos prishë asnjë transaksion legjitim (p.sh. delegate ekzistues).
    let flags = TF_REQUIRE_USER_OWNER;
    if (!t.post.delegate) flags |= TF_REQUIRE_NO_DELEGATE;
    if (!t.post.closeAuthority || t.post.closeAuthority.equals(i.user)) flags |= TF_REQUIRE_NO_CLOSE_AUTH;
    checks.push({
      account: t.account,
      minPostAmount: receivedFloor(pre, post, i.slippageBps),
      flags,
      changed: pre !== post || !t.pre,
    });
  }

  // Më shumë se 16? Përparësi llogarive që ndryshojnë.
  checks.sort((a, b) => Number(b.changed) - Number(a.changed));
  const kept = checks.slice(0, MAX_TOKEN_CHECKS);
  const skipped = checks.slice(MAX_TOKEN_CHECKS).map((c) => c.account.toBase58());

  return {
    assert: {
      globalFlags: GF_CHECK_LAST_IX | (i.userOwnedBySystem ? GF_CHECK_USER_SYS_OWNER : 0),
      minPostLamports,
      tokenChecks: kept.map(({ account, minPostAmount, flags }) => ({ account, minPostAmount, flags })),
    },
    diffs,
    skipped,
  };
}
