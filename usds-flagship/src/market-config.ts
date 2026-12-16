/**
 * Shared market configuration for the usds-flagship bots.
 *
 * Single source of truth for the market table, Morpho addresses, the id/cap
 * derivation helpers and the bands-mode market-table validation, used by
 * allocator.ts (writes), optimize.ts (read-only) and fork-sim.ts.
 */
import { encodeFunctionData, encodeAbiParameters, keccak256, parseEther, type Address, type Hex } from 'viem';
import { parseTargetBps } from './allocation-logic.js';
import type { MarketMode } from './band-config.js';

export const USDS = '0xdC035D45d973E3EC169d2276DDab16f1e407384F' as Address;
export const IRM_ADAPTIVE = '0x870aC11D48B15DB9a138Cf899d20F13F79Ba00BC' as Address;
export const MORPHO_BLUE = '0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb' as Address;
// sUSDS (Sky Savings USDS). ssr() returns the per-second savings rate in RAY (1e27);
// APY = (ssr/1e27)^31536000 - 1. Read on-chain by the bands-mode allocator as the
// steering anchor (see band-config.ts computeSsrApy).
export const SUSDS = '0xa3931d71877C0E7a3148CB7Eb4463524FEc27fbD' as Address;

// Minimal sUSDS ABI fragment: the ssr() view (per-second rate, RAY-scaled uint256).
export const susdsAbi = [
  {
    name: 'ssr',
    type: 'function',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'uint256' }],
  },
] as const;

// Market configurations - loaded from environment
export interface MarketConfig {
  name: string;
  collateral: Address;
  oracle: Address;
  lltv: bigint;
  // Per-market target allocation in basis points (10000 = 100%).
  // Sum across all configured markets must equal config.targetAllocatedPercent.
  targetBps: number;
  // Optional absolute cap (in USDS) on this market's allocated amount, enforced off-chain by
  // the bot (not a market/vault param). bps mode: when the bps target exceeds this, the
  // market is held at the cap and the overflow is redistributed to overflowReceiver markets.
  // bands mode: the market's cap unless CAP_<MARKET>_USDS overrides it. Used by
  // PT-sUSDS/USDS (5M cap).
  absoluteCap?: bigint;
  // Bands-mode caps from CAP_<MARKET>_USDS (whole USDS) and CAP_<MARKET>_BPS (share of
  // totalAssets) — off-chain mirrors of the vault's caps, same semantics as the bps mode's
  // absoluteCap: the executor reads the on-chain absolute cap only as a live deposit
  // ceiling, and a breach of these (not of either on-chain cap) is what triggers a priority
  // withdrawal. Every STEERED / PRIMARY market must set at least one in bands mode
  // (validateBandsMarkets), so the breach line is always a conscious operator choice; a
  // RETIRED or WINDING_DOWN market may have neither (neither ever deposits, and a
  // wind-down ignores caps). 0 means "hold nothing" — drained down to the dust floor.
  capUsds?: bigint;
  capBps?: number;
  // Bands-mode seed from SEED_<MARKET>_USDS (whole USDS): the minimum position the bot
  // keeps in a STEERED or PRIMARY market whatever its borrow demand — it deposits up to
  // the seed and steering never withdraws below it. A rate target or a utilization floor
  // sizes a deposit off the market's borrow, so without a seed a market with no borrow
  // never gets its first dollar. Only a cap breach takes the position under the seed.
  // Unset or 0 = no seed. Ignored in RETIRED and WINDING_DOWN (ignoredSeedWarnings) and
  // in bps mode.
  seedUsds?: bigint;
  // When true, this market absorbs an equal share of overflow from absolute-capped markets on
  // top of its own bps target. Set on cbBTC/USDS and wstETH/USDS to soak up PT-sUSDS overflow.
  overflowReceiver?: boolean;
  // Optional max utilization (bps) for deallocations from this market. When set, withdrawals
  // are capped so post-withdraw utilization stays <= this (and skipped/waited once already
  // at/above it) instead of the flat supply-reserve cushion. Set on WETH/USDS (9300 = 93%).
  // Used by the bps mode only — bands mode derives the per-cycle utilization hold from the
  // band decision instead.
  maxUtilizationBps?: number;
  // Bands-mode role of this market (ALLOCATION_MODE=bands; bps mode rejects PRIMARY and
  // WINDING_DOWN):
  //   STEERED  — held where its borrow rate meets SSR + margin (rate-target steering)
  //   PRIMARY  — asks for deposits up to its cap (never under its own utilization
  //              floor), served ahead of every deposit but a seed (at most one)
  //   WINDING_DOWN — being exited: withdrawals only, up to WIND_DOWN_UTIL_BPS utilization
  //   SOUNDING — reserved; configuring it refuses to start (parseMarketMode throws)
  //   RETIRED  — the bot never touches the market
  // From MODE_* env vars, validated against the enum (parseMarketMode throws on anything else).
  mode: MarketMode;
  // Optional per-market rate-margin override (bps) for bands mode, from RATE_MARGIN_<MARKET>_BPS
  // env vars: the market is aimed at SSR + this instead of SSR + the global RATE_MARGIN_BPS.
  // Unset = global. Lets the bluechips carry different rate hurdles.
  rateMarginBps?: number;
  encodedParams?: Hex;
}

// The bands-mode market roles. Kept as a value list (not just the MarketMode type) so env
// input can be validated against it at startup.
const MARKET_MODES: readonly MarketMode[] = ['STEERED', 'PRIMARY', 'WINDING_DOWN', 'SOUNDING', 'RETIRED'];

/**
 * Parse a bands-mode market mode from a raw MODE_* env value.
 *
 * Returns `defaultMode` ONLY when the value is unset (undefined). Any present value must
 * be exactly one of the MarketMode enum members (after trimming) — anything else throws,
 * following the fail-loud posture of parseTargetBps: a typo'd mode must never silently
 * fall back to a default that steers real funds differently than intended.
 *
 * SOUNDING is a recognized name with no implementation behind it, so configuring it
 * also throws — the bot must refuse to start rather than run a market on a strategy
 * that does not exist.
 */
export function parseMarketMode(raw: string | undefined, defaultMode: MarketMode, label: string): MarketMode {
  if (raw === undefined) return defaultMode;
  const trimmed = raw.trim() as MarketMode;
  if (!MARKET_MODES.includes(trimmed)) {
    throw new Error(`${label} must be one of ${MARKET_MODES.join(', ')}, got "${raw}"`);
  }
  if (trimmed === 'SOUNDING') {
    throw new Error(`${label}=SOUNDING is not implemented — use STEERED, PRIMARY, WINDING_DOWN or RETIRED`);
  }
  return trimmed;
}

/**
 * Parse an optional per-market bps env (RATE_MARGIN_<MARKET>_BPS, CAP_<MARKET>_BPS).
 * Unset -> undefined, which each consumer resolves its own way (global margin fallback;
 * no share cap). Present values get the same strict whole-number [0, 10000] validation
 * as every other bps env (parseTargetBps); 0 is valid.
 */
function parseOptionalBps(raw: string | undefined, label: string): number | undefined {
  return raw === undefined ? undefined : parseTargetBps(raw, 0, label);
}

/**
 * Parse an optional bands-mode amount env (CAP_<MARKET>_USDS, SEED_<MARKET>_USDS; whole
 * USDS -> 18-dec). Unset -> undefined; any present value must be a canonical
 * non-negative whole number (0 allowed).
 */
function parseOptionalUsds(raw: string | undefined, label: string): bigint | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${label} must be a whole number of USDS (18-dec conversion is internal), got "${raw}"`);
  }
  return parseEther(trimmed);
}

/**
 * Bands-mode cap of a market in USDS on the given totalAssets snapshot: the smaller of
 * the amount cap (CAP_<MARKET>_USDS, else the bps-mode absoluteCap) and the share cap
 * (CAP_<MARKET>_BPS x totalAssets), over whichever of the two is configured.
 * Undefined when the market has neither (only a RETIRED market may, see
 * validateBandsMarkets) — it is then bounded only by the on-chain relative cap.
 */
export function computeMarketCap(market: MarketConfig, totalAssets: bigint): bigint | undefined {
  const capUsds = market.capUsds ?? market.absoluteCap;
  const fromShare = market.capBps === undefined ? undefined : (totalAssets * BigInt(market.capBps)) / 10000n;
  if (capUsds === undefined) return fromShare;
  if (fromShare === undefined) return capUsds;
  return fromShare < capUsds ? fromShare : capUsds;
}

/**
 * Startup validation of the market table for bands mode. Throws (refuses to start) when:
 *   - more than one market is PRIMARY — the priority carve is defined for one market;
 *   - a STEERED or PRIMARY market sets neither CAP_<MARKET>_USDS nor CAP_<MARKET>_BPS —
 *     without a cap the market has no breach line, so the priority-withdrawal safety net
 *     would be silently unarmed while the operator believes it is on. The PT-sUSDS
 *     fallback to PT_SUSDS_ABSOLUTE_CAP_USDS does not count: the cap must be set
 *     explicitly. RETIRED and WINDING_DOWN markets need none: neither ever deposits.
 */
export function validateBandsMarkets(marketTable: readonly MarketConfig[]): void {
  const primaries = marketTable.filter(m => m.mode === 'PRIMARY');
  if (primaries.length > 1) {
    throw new Error(
      `${primaries.map(m => m.name).join(', ')} are all PRIMARY — at most one market may be PRIMARY`
    );
  }
  const uncapped = marketTable.filter(
    m => (m.mode === 'STEERED' || m.mode === 'PRIMARY') && m.capUsds === undefined && m.capBps === undefined);
  if (uncapped.length > 0) {
    throw new Error(
      `${uncapped.map(m => m.name).join(', ')}: STEERED/PRIMARY but no cap configured — ` +
      `set CAP_<MARKET>_USDS and/or CAP_<MARKET>_BPS (at least one; 0 = hold nothing) ` +
      `or set MODE_<MARKET>=RETIRED.`
    );
  }
}

/** Whether the bot keeps a seed in the market: a positive seed on a STEERED or PRIMARY market. */
function isSeeded(market: MarketConfig): boolean {
  return (market.mode === 'STEERED' || market.mode === 'PRIMARY')
    && market.seedUsds !== undefined && market.seedUsds > 0n;
}

/**
 * Startup validation of the bands-mode seeds. Throws (refuses to start) when a seeded
 * market's SEED_<MARKET>_USDS is:
 *   - above its amount cap (CAP_<MARKET>_USDS, else the bps-mode absoluteCap) — the
 *     seed could never be reached, and a mistyped seed (an extra zero) would fill the
 *     market to its cap instead of to the amount the operator meant;
 *   - under `minBandActionUsds` — the gap from an empty market would never clear the
 *     min action, so the seed would sit in the config and never be deposited.
 * A share cap (CAP_<MARKET>_BPS) moves with totalAssets and is not checked here: when
 * it falls under the seed, the cap wins at run time.
 */
export function validateSeeds(marketTable: readonly MarketConfig[], minBandActionUsds: bigint): void {
  const seeded = marketTable.filter(isSeeded);
  const overCap = seeded.filter(m => {
    const amountCap = m.capUsds ?? m.absoluteCap;
    return amountCap !== undefined && m.seedUsds! > amountCap;
  });
  if (overCap.length > 0) {
    throw new Error(
      `${overCap.map(m => m.name).join(', ')}: SEED_<MARKET>_USDS is above the market's amount cap — ` +
      `the seed could never be reached. Lower the seed or raise CAP_<MARKET>_USDS.`
    );
  }
  const unreachable = seeded.filter(m => m.seedUsds! < minBandActionUsds);
  if (unreachable.length > 0) {
    throw new Error(
      `${unreachable.map(m => m.name).join(', ')}: SEED_<MARKET>_USDS is under MIN_BAND_ACTION_USDS ` +
      `(${minBandActionUsds / 10n ** 18n} USDS) — the deposit that opens the market would never clear ` +
      `the min action. Raise the seed or set it to 0.`
    );
  }
}

/**
 * One warning line per market whose seed is set but has no effect in its mode, for
 * the executor to log at startup: a RETIRED market is never touched and a WINDING_DOWN
 * one is only withdrawn from, so neither is seeded. Ignoring the seed (rather than
 * refusing to start) lets a market move to WINDING_DOWN with a single env change. Pure:
 * the caller decides how to surface the lines.
 */
export function ignoredSeedWarnings(marketTable: readonly MarketConfig[]): string[] {
  return marketTable
    .filter(m => m.seedUsds !== undefined && m.seedUsds > 0n && !isSeeded(m))
    .map(m => `${m.name}: SEED_<MARKET>_USDS is set but the market is ${m.mode} — ignored (a seed is kept in STEERED and PRIMARY markets only)`);
}

/**
 * Startup validation of the market table for bps mode: PRIMARY and WINDING_DOWN have
 * no meaning there, so a market configured as either is a misdirected bands-mode
 * config — refuse to start rather than silently steer it by static bps.
 */
export function validateBpsMarkets(marketTable: readonly MarketConfig[]): void {
  const bandsOnly = marketTable.filter(m => m.mode === 'PRIMARY' || m.mode === 'WINDING_DOWN');
  if (bandsOnly.length > 0) {
    throw new Error(
      `${bandsOnly.map(m => `${m.name} (${m.mode})`).join(', ')}: PRIMARY and WINDING_DOWN only exist in ` +
      `bands mode — set ALLOCATION_MODE=bands or MODE_<MARKET>=STEERED`
    );
  }
}

// Most markets use 86% LLTV per BA Labs recommendation (02/02/2026). Both PT-sUSDS markets use 91.5%.
const LLTV_86_PERCENT = '860000000000000000';
const LLTV_91_5_PERCENT = '915000000000000000';

// Existing stUSDS oracle from USDS vault deployment
const EXISTING_STUSDS_ORACLE = '0x0A976226d113B67Bd42D672Ac9f83f92B44b454C';
// PT-sUSDS/USDS market oracle (MorphoChainlinkOracleV2). See soterlabs/morpho-market-pt-susds.
const PT_SUSDS_ORACLE = '0xda5901EF31ecAFa6561B2e56B4997FAdd3dB4646';
// PT-sUSDS-27MAY2027/USDS market oracle (MorphoChainlinkOracleV2), the market that
// succeeds PT-sUSDS/USDS (PT-sUSDS-26NOV2026, matured).
const PT_SUSDS_27MAY2027_ORACLE = '0x9b41aF43AdBeBf0370b0C0c9b157d5bc80432E84';

// PT-sUSDS/USDS absolute allocation cap (5M USDS), enforced off-chain by the bot. When the
// market's bps target exceeds this, PT-sUSDS is held at 5M and the overflow is split equally
// between cbBTC/USDS and wstETH/USDS. Override via env PT_SUSDS_ABSOLUTE_CAP_USDS.
const PT_SUSDS_ABSOLUTE_CAP = parseEther(process.env.PT_SUSDS_ABSOLUTE_CAP_USDS || '5000000');

// Max utilization (bps) the bot will push a drained market to when withdrawing. WETH/USDS is
// being retired to 0%; we withdraw only up to 93% utilization and wait above it. Override via
// env WETH_MAX_UTILIZATION_BPS.
const WETH_MAX_UTILIZATION_BPS = parseTargetBps(process.env.WETH_MAX_UTILIZATION_BPS, 9300, 'WETH_MAX_UTILIZATION_BPS');

// Per-market target defaults (basis points). Override via env vars. Current scheme retires
// stUSDS and WETH to 0% and splits the 20% allocated target across cbBTC/wstETH/PT-sUSDS
// (~6.66% each: 667/667/666, so the table's sum is exactly 2000; PT-sUSDS-27MAY2027
// defaults to 0). PT-sUSDS is additionally bounded by its 5M absolute cap, with overflow
// going to cbBTC and wstETH.
export const markets: MarketConfig[] = [
  {
    name: 'stUSDS/USDS',
    collateral: '0x99CD4Ec3f88A45940936F469E4bB72A2A701EEB9' as Address,
    oracle: (process.env.ORACLE_STUSDS || EXISTING_STUSDS_ORACLE) as Address,
    lltv: BigInt(process.env.LLTV_STUSDS || LLTV_86_PERCENT),
    targetBps: parseTargetBps(process.env.TARGET_STUSDS_BPS, 0, 'TARGET_STUSDS_BPS'),
    mode: parseMarketMode(process.env.MODE_STUSDS, 'RETIRED', 'MODE_STUSDS'),
    rateMarginBps: parseOptionalBps(process.env.RATE_MARGIN_STUSDS_BPS, 'RATE_MARGIN_STUSDS_BPS'),
    capUsds: parseOptionalUsds(process.env.CAP_STUSDS_USDS, 'CAP_STUSDS_USDS'),
    capBps: parseOptionalBps(process.env.CAP_STUSDS_BPS, 'CAP_STUSDS_BPS'),
    seedUsds: parseOptionalUsds(process.env.SEED_STUSDS_USDS, 'SEED_STUSDS_USDS'),
  },
  {
    name: 'cbBTC/USDS',
    collateral: '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf' as Address,
    oracle: (process.env.ORACLE_CBBTC || '0x0') as Address,
    lltv: BigInt(process.env.LLTV_CBBTC || LLTV_86_PERCENT),
    targetBps: parseTargetBps(process.env.TARGET_CBBTC_BPS, 667, 'TARGET_CBBTC_BPS'),
    overflowReceiver: true,
    mode: parseMarketMode(process.env.MODE_CBBTC, 'STEERED', 'MODE_CBBTC'),
    rateMarginBps: parseOptionalBps(process.env.RATE_MARGIN_CBBTC_BPS, 'RATE_MARGIN_CBBTC_BPS'),
    capUsds: parseOptionalUsds(process.env.CAP_CBBTC_USDS, 'CAP_CBBTC_USDS'),
    capBps: parseOptionalBps(process.env.CAP_CBBTC_BPS, 'CAP_CBBTC_BPS'),
    seedUsds: parseOptionalUsds(process.env.SEED_CBBTC_USDS, 'SEED_CBBTC_USDS'),
  },
  {
    name: 'wstETH/USDS',
    collateral: '0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0' as Address,
    oracle: (process.env.ORACLE_WSTETH || '0x0') as Address,
    lltv: BigInt(process.env.LLTV_WSTETH || LLTV_86_PERCENT),
    targetBps: parseTargetBps(process.env.TARGET_WSTETH_BPS, 667, 'TARGET_WSTETH_BPS'),
    overflowReceiver: true,
    mode: parseMarketMode(process.env.MODE_WSTETH, 'STEERED', 'MODE_WSTETH'),
    rateMarginBps: parseOptionalBps(process.env.RATE_MARGIN_WSTETH_BPS, 'RATE_MARGIN_WSTETH_BPS'),
    capUsds: parseOptionalUsds(process.env.CAP_WSTETH_USDS, 'CAP_WSTETH_USDS'),
    capBps: parseOptionalBps(process.env.CAP_WSTETH_BPS, 'CAP_WSTETH_BPS'),
    seedUsds: parseOptionalUsds(process.env.SEED_WSTETH_USDS, 'SEED_WSTETH_USDS'),
  },
  {
    name: 'PT-sUSDS/USDS',
    collateral: '0xdC169AbE56461A2E0c034Da431Ac2a3ebf596094' as Address,
    oracle: (process.env.ORACLE_PTSUSDS || PT_SUSDS_ORACLE) as Address,
    lltv: BigInt(process.env.LLTV_PTSUSDS || LLTV_91_5_PERCENT),
    targetBps: parseTargetBps(process.env.TARGET_PTSUSDS_BPS, 666, 'TARGET_PTSUSDS_BPS'),
    absoluteCap: PT_SUSDS_ABSOLUTE_CAP,
    mode: parseMarketMode(process.env.MODE_PTSUSDS, 'STEERED', 'MODE_PTSUSDS'),
    rateMarginBps: parseOptionalBps(process.env.RATE_MARGIN_PTSUSDS_BPS, 'RATE_MARGIN_PTSUSDS_BPS'),
    capUsds: parseOptionalUsds(process.env.CAP_PTSUSDS_USDS, 'CAP_PTSUSDS_USDS'),
    capBps: parseOptionalBps(process.env.CAP_PTSUSDS_BPS, 'CAP_PTSUSDS_BPS'),
    seedUsds: parseOptionalUsds(process.env.SEED_PTSUSDS_USDS, 'SEED_PTSUSDS_USDS'),
  },
  {
    name: 'WETH/USDS',
    collateral: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2' as Address,
    oracle: (process.env.ORACLE_WETH || '0x0') as Address,
    lltv: BigInt(process.env.LLTV_WETH || LLTV_86_PERCENT),
    targetBps: parseTargetBps(process.env.TARGET_WETH_BPS, 0, 'TARGET_WETH_BPS'),
    maxUtilizationBps: WETH_MAX_UTILIZATION_BPS,
    mode: parseMarketMode(process.env.MODE_WETH, 'RETIRED', 'MODE_WETH'),
    rateMarginBps: parseOptionalBps(process.env.RATE_MARGIN_WETH_BPS, 'RATE_MARGIN_WETH_BPS'),
    capUsds: parseOptionalUsds(process.env.CAP_WETH_USDS, 'CAP_WETH_USDS'),
    capBps: parseOptionalBps(process.env.CAP_WETH_BPS, 'CAP_WETH_BPS'),
    seedUsds: parseOptionalUsds(process.env.SEED_WETH_USDS, 'SEED_WETH_USDS'),
  },
  // Appended last so the existing markets keep their indices in traces. RETIRED and a
  // zero bps target until the operator opts in: shipping the row moves no funds.
  {
    name: 'PT-sUSDS-27MAY2027/USDS',
    collateral: '0x49080d5e26227B5c98e0662A7498A9Dd60c56b06' as Address,
    oracle: (process.env.ORACLE_PTSUSDS27MAY2027 || PT_SUSDS_27MAY2027_ORACLE) as Address,
    lltv: BigInt(process.env.LLTV_PTSUSDS27MAY2027 || LLTV_91_5_PERCENT),
    targetBps: parseTargetBps(process.env.TARGET_PTSUSDS27MAY2027_BPS, 0, 'TARGET_PTSUSDS27MAY2027_BPS'),
    mode: parseMarketMode(process.env.MODE_PTSUSDS27MAY2027, 'RETIRED', 'MODE_PTSUSDS27MAY2027'),
    rateMarginBps: parseOptionalBps(process.env.RATE_MARGIN_PTSUSDS27MAY2027_BPS, 'RATE_MARGIN_PTSUSDS27MAY2027_BPS'),
    capUsds: parseOptionalUsds(process.env.CAP_PTSUSDS27MAY2027_USDS, 'CAP_PTSUSDS27MAY2027_USDS'),
    capBps: parseOptionalBps(process.env.CAP_PTSUSDS27MAY2027_BPS, 'CAP_PTSUSDS27MAY2027_BPS'),
    seedUsds: parseOptionalUsds(process.env.SEED_PTSUSDS27MAY2027_USDS, 'SEED_PTSUSDS27MAY2027_USDS'),
  },
];

export const morphoBlueAbi = [
  {
    name: 'market',
    type: 'function',
    stateMutability: 'view',
    inputs: [{ name: 'id', type: 'bytes32' }],
    outputs: [
      { name: 'totalSupplyAssets', type: 'uint128' },
      { name: 'totalSupplyShares', type: 'uint128' },
      { name: 'totalBorrowAssets', type: 'uint128' },
      { name: 'totalBorrowShares', type: 'uint128' },
      { name: 'lastUpdate', type: 'uint128' },
      { name: 'fee', type: 'uint128' },
    ],
  },
] as const;

export function encodeMarketParams(market: MarketConfig): Hex {
  // MarketParams struct: (loanToken, collateralToken, oracle, irm, lltv)
  // This matches the Solidity struct encoding
  const encoded = encodeFunctionData({
    abi: [{
      name: 'encode',
      type: 'function',
      inputs: [{
        name: 'params',
        type: 'tuple',
        components: [
          { name: 'loanToken', type: 'address' },
          { name: 'collateralToken', type: 'address' },
          { name: 'oracle', type: 'address' },
          { name: 'irm', type: 'address' },
          { name: 'lltv', type: 'uint256' },
        ],
      }],
      outputs: [],
    }],
    functionName: 'encode',
    args: [{
      loanToken: USDS,
      collateralToken: market.collateral,
      oracle: market.oracle,
      irm: IRM_ADAPTIVE,
      lltv: market.lltv,
    }],
  });

  // Remove the function selector (first 4 bytes / 10 hex chars including 0x)
  return `0x${encoded.slice(10)}` as Hex;
}

export function computeMarketId(market: MarketConfig): Hex {
  const encoded = encodeAbiParameters(
    [
      { name: 'loanToken', type: 'address' },
      { name: 'collateralToken', type: 'address' },
      { name: 'oracle', type: 'address' },
      { name: 'irm', type: 'address' },
      { name: 'lltv', type: 'uint256' },
    ],
    [USDS, market.collateral, market.oracle, IRM_ADAPTIVE, market.lltv],
  );
  return keccak256(encoded);
}

/**
 * Compute the vault's relative-cap id for a market's collateral token.
 * Mirrors the on-chain derivation keccak256(abi.encode("collateralToken", collateral))
 * used when the caps were configured (see test/flagship/DeployFlagshipScript.t.sol).
 */
export function computeCollateralCapId(market: MarketConfig): Hex {
  const encoded = encodeAbiParameters(
    [{ type: 'string' }, { type: 'address' }],
    ['collateralToken', market.collateral],
  );
  return keccak256(encoded);
}

/**
 * Compute the vault's relative-cap id for the adapter itself (the aggregate cap covering
 * everything the adapter allocates). Mirrors keccak256(abi.encode("this", adapter)) used
 * at configuration time (see test/flagship/DeployFlagshipScript.t.sol).
 */
export function computeAdapterCapId(adapter: Address): Hex {
  return keccak256(encodeAbiParameters([{ type: 'string' }, { type: 'address' }], ['this', adapter]));
}
