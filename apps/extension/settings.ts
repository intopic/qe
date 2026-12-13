export type Network = 'mainnet' | 'devnet' | 'localnet';

export interface Settings {
  enabled: boolean;
  slippageBps: number;
  /** Rrjeti për portofolat legacy (window.solana) që nuk tregojnë chain-in. */
  defaultNetwork: Network;
  networks: Record<Network, { rpcUrl: string; guardProgramId: string }>;
  /** Vetëm në kohë ekzekutimi (nga background), nuk ruhet nga options. */
  solPrice?: { usd: number; ts: number };
}

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  slippageBps: 50,
  defaultNetwork: 'devnet',
  networks: {
    mainnet: { rpcUrl: 'https://api.mainnet-beta.solana.com', guardProgramId: '' },
    devnet: { rpcUrl: 'https://api.devnet.solana.com', guardProgramId: '9HNYzAc2znhQDuuN2zKvmhS9g6B8ByD4hnmq5yDJCrXV' },
    localnet: { rpcUrl: 'http://127.0.0.1:8899', guardProgramId: '' },
  },
};

export function mergeSettings(s: Partial<Settings> | undefined): Settings {
  return {
    ...DEFAULT_SETTINGS,
    ...s,
    networks: {
      mainnet: { ...DEFAULT_SETTINGS.networks.mainnet, ...s?.networks?.mainnet },
      devnet: { ...DEFAULT_SETTINGS.networks.devnet, ...s?.networks?.devnet },
      localnet: { ...DEFAULT_SETTINGS.networks.localnet, ...s?.networks?.localnet },
    },
  };
}

/** `solana:devnet` → 'devnet' etj.; chain i panjohur → undefined (përdoret defaultNetwork). */
export function networkFromChain(chain: string | undefined): Network | undefined {
  if (!chain) return undefined;
  if (chain.endsWith(':mainnet') || chain.endsWith(':mainnet-beta')) return 'mainnet';
  if (chain.endsWith(':devnet')) return 'devnet';
  if (chain.endsWith(':localnet')) return 'localnet';
  return undefined;
}

/** Validon një RPC URL: https kudo, http vetëm për localhost / 127.0.0.1. */
export function validateRpcUrl(v: string): string | null {
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return 'RPC URL i pavlefshëm';
  }
  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) return null;
  return 'RPC URL duhet të jetë https:// (http:// lejohet vetëm për localhost)';
}
