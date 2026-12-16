/**
 * Pure wiring between the market table, the band controller and reconciliation,
 * shared by the executor (allocator.ts computeBandPlan) and the fork simulator so
 * both derive caps, wish flags and drop thresholds from one definition.
 * All amounts are 18-dec USDS.
 */

import type { BandConfig } from './band-config.js';
import { DUST_FLOOR_USDS, withCapHeadroom } from './allocation-logic.js';
import type { BandDecision, MarketObservation } from './band-controller.js';
import { computeMarketCap, type MarketConfig } from './market-config.js';
import { computeEffectiveMarketCap } from './optimizer-logic.js';
import type { ReconcileMarket } from './reconcile.js';

/**
 * The two caps a bands-mode observation carries, on one totalAssets snapshot:
 *   marketCap    — the env cap (computeMarketCap); the breach line. Undefined for a
 *                  market with no env cap.
 *   effectiveCap — the deposit ceiling: the smaller of marketCap and the on-chain
 *                  relative cap, each less CAP_HEADROOM_BPS; just the on-chain bound
 *                  when there is no env cap. The env cap needs the headroom too: it
 *                  mirrors an on-chain absolute cap, and the vault checks an allocate
 *                  against the position WITH the interest accrued since the pinned
 *                  block, so a fill to the exact cap lands over it and reverts every
 *                  cycle. The breach line stays at marketCap: 1 bps is far under the
 *                  priority-withdrawal minimum, so a fill never triggers a drain.
 */
export function bandsCaps(
  market: MarketConfig, totalAssets: bigint, relativeCapWad: bigint,
): { marketCap?: bigint; effectiveCap: bigint } {
  const marketCap = computeMarketCap(market, totalAssets);
  const depositCap = marketCap === undefined ? undefined : withCapHeadroom(marketCap);
  return { marketCap, effectiveCap: computeEffectiveMarketCap(totalAssets, relativeCapWad, depositCap) };
}

/**
 * Whether a decision drains a zero-cap market: such a drain must reach the executor
 * even below its dust floor (the market must end up holding nothing).
 */
export function isDrainToZero(decision: BandDecision, observation: MarketObservation): boolean {
  return decision.rule === 'R-PRIORITY-WITHDRAWAL' && observation.marketCap === 0n;
}

/**
 * Drop threshold for a priority withdrawal: minPriorityWithdrawalUsds, except that a
 * zero-cap drain may also pass as the whole wish (the controller already sized it
 * above the dust floor) — a floor cut that leaves only part of it still has to
 * clear the min.
 */
function priorityWithdrawalThreshold(decision: BandDecision, observation: MarketObservation, cfg: BandConfig): bigint {
  const wish = observation.vaultAssets - decision.targetAmount;
  return isDrainToZero(decision, observation) && wish < cfg.minPriorityWithdrawalUsds
    ? wish
    : cfg.minPriorityWithdrawalUsds;
}

/**
 * Drop threshold the market's final leg must clear, or undefined for the global min
 * action: priorityWithdrawalThreshold for a priority withdrawal, the dust floor for a
 * wind-down step (the controller sized it at or above that floor, and reconciliation
 * never cuts it).
 */
function dropThreshold(decision: BandDecision, observation: MarketObservation, cfg: BandConfig): bigint | undefined {
  if (decision.rule === 'R-PRIORITY-WITHDRAWAL') return priorityWithdrawalThreshold(decision, observation, cfg);
  if (decision.rule === 'R-WIND-DOWN') return DUST_FLOOR_USDS;
  return undefined;
}

/**
 * The reconciliation wish for one market: the decision's delta with its priority
 * flag, whether the market is the PRIMARY one or one being wound down (exempt from
 * the sleeve floor), whether the deposit restores the market's seed, the band tier of
 * an ordinary withdrawal, and the drop threshold the leg must clear (dropThreshold).
 */
export function toReconcileMarket(
  market: MarketConfig, observation: MarketObservation, decision: BandDecision, cfg: BandConfig,
): ReconcileMarket {
  return {
    index: observation.index,
    name: market.name,
    delta: decision.targetAmount - observation.vaultAssets,
    priority: decision.priority,
    primary: market.mode === 'PRIMARY',
    floorExempt: market.mode === 'WINDING_DOWN',
    seed: decision.rule === 'R-SEED',
    bandUtilBps: decision.bandUtilBps,
    minActionUsds: dropThreshold(decision, observation, cfg),
    totalSupplyAssets: observation.totalSupplyAssets,
    totalBorrowAssets: observation.totalBorrowAssets,
    anchorApy: observation.anchorApy,
  };
}
