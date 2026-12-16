import { describe, it, expect } from 'vitest';
import { parseEther, type Address } from 'viem';
import {
  computeMarketCap, computeMarketId, ignoredSeedWarnings, markets, parseMarketMode, validateBandsMarkets,
  validateBpsMarkets, validateSeeds, type MarketConfig,
} from './market-config.js';

const LLTV_86_PERCENT = 860000000000000000n;

/**
 * A cbBTC/USDS-shaped STEERED market with no bands-mode caps; tests add capUsds/capBps
 * (or a different mode) per scenario.
 */
function market(name: string, overrides: Partial<MarketConfig> = {}): MarketConfig {
  return {
    name,
    collateral: '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf' as Address,
    oracle: '0x0' as Address,
    lltv: LLTV_86_PERCENT,
    targetBps: 0,
    mode: 'STEERED',
    ...overrides,
  };
}

// Production-shaped caps: 5M absolute, 10% of totalAssets.
const CAPPED = { capUsds: parseEther('5000000'), capBps: 1000 };

describe('parseMarketMode', () => {
  it('returns the default only when the env var is unset', () => {
    expect(parseMarketMode(undefined, 'RETIRED', 'MODE_STUSDS')).toBe('RETIRED');
    expect(parseMarketMode(undefined, 'STEERED', 'MODE_CBBTC')).toBe('STEERED');
  });

  it('parses explicit STEERED and RETIRED, tolerating whitespace', () => {
    expect(parseMarketMode('STEERED', 'RETIRED', 'MODE_STUSDS')).toBe('STEERED');
    expect(parseMarketMode(' RETIRED ', 'STEERED', 'MODE_WETH')).toBe('RETIRED');
  });

  it('accepts PRIMARY', () => {
    expect(parseMarketMode('PRIMARY', 'STEERED', 'MODE_PTSUSDS')).toBe('PRIMARY');
  });

  it('accepts WINDING_DOWN', () => {
    expect(parseMarketMode('WINDING_DOWN', 'STEERED', 'MODE_PTSUSDS')).toBe('WINDING_DOWN');
  });

  it('refuses to start on SOUNDING and names the modes that do work', () => {
    expect(() => parseMarketMode('SOUNDING', 'STEERED', 'MODE_PTSUSDS'))
      .toThrow(/MODE_PTSUSDS=SOUNDING is not implemented — use STEERED, PRIMARY, WINDING_DOWN or RETIRED/);
  });

  it('throws on anything outside the mode enum instead of defaulting', () => {
    expect(() => parseMarketMode('steered', 'STEERED', 'MODE_CBBTC')).toThrow(/MODE_CBBTC/);
    expect(() => parseMarketMode('', 'STEERED', 'MODE_CBBTC')).toThrow(/MODE_CBBTC/);
    expect(() => parseMarketMode('RETIRD', 'STEERED', 'MODE_CBBTC')).toThrow(/MODE_CBBTC/);
  });
});

describe('validateBandsMarkets', () => {
  it('throws on two PRIMARY markets, naming both', () => {
    const table = [
      market('PT-sUSDS/USDS', { mode: 'PRIMARY', ...CAPPED }),
      market('cbBTC/USDS', { mode: 'PRIMARY', ...CAPPED }),
    ];
    expect(() => validateBandsMarkets(table)).toThrow(/PT-sUSDS\/USDS, cbBTC\/USDS.*at most one/);
  });

  it('throws on a STEERED or PRIMARY market with neither cap, naming every such market', () => {
    const table = [
      market('cbBTC/USDS'),
      market('wstETH/USDS', CAPPED),
      market('PT-sUSDS/USDS', { mode: 'PRIMARY' }),
    ];
    expect(() => validateBandsMarkets(table)).toThrow(/cbBTC\/USDS, PT-sUSDS\/USDS.*no cap configured/);
  });

  it('does not count the PT-sUSDS absoluteCap fallback as a configured cap', () => {
    const table = [market('PT-sUSDS/USDS', { mode: 'PRIMARY', absoluteCap: parseEther('5000000') })];
    expect(() => validateBandsMarkets(table)).toThrow(/PT-sUSDS\/USDS.*no cap configured/);
  });

  it('accepts either cap alone, including a zero cap', () => {
    const table = [
      market('cbBTC/USDS', { capBps: 1000 }),
      market('wstETH/USDS', { capUsds: parseEther('4000000') }),
      market('WETH/USDS', { capUsds: 0n }),
    ];
    expect(() => validateBandsMarkets(table)).not.toThrow();
  });

  it('lets a RETIRED market go without any cap', () => {
    const table = [
      market('stUSDS/USDS', { mode: 'RETIRED' }),
      market('cbBTC/USDS', CAPPED),
    ];
    expect(() => validateBandsMarkets(table)).not.toThrow();
  });

  it('lets a WINDING_DOWN market go without any cap', () => {
    const table = [
      market('PT-sUSDS/USDS', { mode: 'WINDING_DOWN' }),
      market('cbBTC/USDS', CAPPED),
    ];
    expect(() => validateBandsMarkets(table)).not.toThrow();
  });

  it('accepts a PRIMARY market next to the WINDING_DOWN market it replaces', () => {
    const table = [
      market('PT-sUSDS/USDS', { mode: 'WINDING_DOWN' }),
      market('PT-sUSDS-27MAY2027/USDS', { mode: 'PRIMARY', ...CAPPED }),
    ];
    expect(() => validateBandsMarkets(table)).not.toThrow();
  });

  it('passes with exactly one PRIMARY market among capped STEERED markets', () => {
    const table = [
      market('cbBTC/USDS', CAPPED),
      market('wstETH/USDS', CAPPED),
      market('PT-sUSDS/USDS', { mode: 'PRIMARY', ...CAPPED }),
    ];
    expect(() => validateBandsMarkets(table)).not.toThrow();
  });
});

describe('validateSeeds', () => {
  // The default MIN_BAND_ACTION_USDS.
  const MIN_ACTION = parseEther('10000');

  it('accepts the production shape: a 1M seed on the PRIMARY market under its 5M cap', () => {
    const table = [
      market('cbBTC/USDS', CAPPED),
      market('PT-sUSDS-27MAY2027/USDS', { mode: 'PRIMARY', ...CAPPED, seedUsds: parseEther('1000000') }),
    ];
    expect(() => validateSeeds(table, MIN_ACTION)).not.toThrow();
  });

  it('accepts a seed on a STEERED market', () => {
    const table = [market('cbBTC/USDS', { ...CAPPED, seedUsds: parseEther('250000') })];
    expect(() => validateSeeds(table, MIN_ACTION)).not.toThrow();
  });

  it('accepts a seed exactly on the amount cap', () => {
    const table = [market('cbBTC/USDS', { ...CAPPED, seedUsds: parseEther('5000000') })];
    expect(() => validateSeeds(table, MIN_ACTION)).not.toThrow();
  });

  it('throws on a seed 1 USDS above the amount cap, naming the market', () => {
    const table = [market('cbBTC/USDS', { ...CAPPED, seedUsds: parseEther('5000001') })];
    expect(() => validateSeeds(table, MIN_ACTION)).toThrow(/cbBTC\/USDS.*above the market's amount cap/);
  });

  it('checks the seed against the bps-mode absoluteCap when CAP_<MARKET>_USDS is unset', () => {
    const table = [market('PT-sUSDS/USDS', { absoluteCap: parseEther('5000000'), capBps: 1000, seedUsds: parseEther('6000000') })];
    expect(() => validateSeeds(table, MIN_ACTION)).toThrow(/PT-sUSDS\/USDS.*above the market's amount cap/);
  });

  it('does not check a seed against a share cap, which moves with totalAssets', () => {
    const table = [market('cbBTC/USDS', { capBps: 1000, seedUsds: parseEther('9000000') })];
    expect(() => validateSeeds(table, MIN_ACTION)).not.toThrow();
  });

  it('accepts a seed of exactly the min action', () => {
    const table = [market('cbBTC/USDS', { ...CAPPED, seedUsds: parseEther('10000') })];
    expect(() => validateSeeds(table, MIN_ACTION)).not.toThrow();
  });

  it('throws on a seed just under the min action — it could never be deposited', () => {
    const table = [market('cbBTC/USDS', { ...CAPPED, seedUsds: parseEther('9999') })];
    expect(() => validateSeeds(table, MIN_ACTION)).toThrow(/cbBTC\/USDS.*under MIN_BAND_ACTION_USDS \(10000 USDS\)/);
  });

  it('treats a zero seed as no seed', () => {
    const table = [market('cbBTC/USDS', { ...CAPPED, seedUsds: 0n })];
    expect(() => validateSeeds(table, MIN_ACTION)).not.toThrow();
  });

  it('does not validate a seed on a market that ignores it', () => {
    // 6M on a 5M cap would throw on a STEERED market; a WINDING_DOWN one never deposits.
    const table = [market('PT-sUSDS/USDS', { mode: 'WINDING_DOWN', ...CAPPED, seedUsds: parseEther('6000000') })];
    expect(() => validateSeeds(table, MIN_ACTION)).not.toThrow();
  });
});

describe('ignoredSeedWarnings', () => {
  it('warns about a seed left on a WINDING_DOWN market', () => {
    const table = [market('PT-sUSDS/USDS', { mode: 'WINDING_DOWN', seedUsds: parseEther('1000000') })];
    expect(ignoredSeedWarnings(table)).toEqual([
      'PT-sUSDS/USDS: SEED_<MARKET>_USDS is set but the market is WINDING_DOWN — ignored ' +
      '(a seed is kept in STEERED and PRIMARY markets only)',
    ]);
  });

  it('warns about a seed on a RETIRED market', () => {
    const table = [market('WETH/USDS', { mode: 'RETIRED', seedUsds: parseEther('1000000') })];
    expect(ignoredSeedWarnings(table)).toHaveLength(1);
  });

  it('is silent for seeded STEERED and PRIMARY markets', () => {
    const table = [
      market('cbBTC/USDS', { ...CAPPED, seedUsds: parseEther('250000') }),
      market('PT-sUSDS-27MAY2027/USDS', { mode: 'PRIMARY', ...CAPPED, seedUsds: parseEther('1000000') }),
    ];
    expect(ignoredSeedWarnings(table)).toEqual([]);
  });

  it('is silent for a zero or unset seed in any mode', () => {
    const table = [
      market('stUSDS/USDS', { mode: 'RETIRED' }),
      market('PT-sUSDS/USDS', { mode: 'WINDING_DOWN', seedUsds: 0n }),
    ];
    expect(ignoredSeedWarnings(table)).toEqual([]);
  });
});

describe('validateBpsMarkets', () => {
  it('throws on any PRIMARY market, naming it', () => {
    const table = [
      market('cbBTC/USDS'),
      market('PT-sUSDS/USDS', { mode: 'PRIMARY' }),
    ];
    expect(() => validateBpsMarkets(table)).toThrow(/PT-sUSDS\/USDS.*PRIMARY/);
  });

  it('throws on a WINDING_DOWN market, naming it', () => {
    const table = [
      market('cbBTC/USDS'),
      market('PT-sUSDS/USDS', { mode: 'WINDING_DOWN' }),
    ];
    expect(() => validateBpsMarkets(table)).toThrow(/PT-sUSDS\/USDS \(WINDING_DOWN\).*bands mode/);
  });

  it('passes with only STEERED and RETIRED markets', () => {
    const table = [
      market('stUSDS/USDS', { mode: 'RETIRED' }),
      market('cbBTC/USDS'),
    ];
    expect(() => validateBpsMarkets(table)).not.toThrow();
  });
});

describe('computeMarketCap', () => {
  it('binds on the relative cap when capBps x totalAssets is below capUsds', () => {
    // 10% of a 40.4M vault = 4.04M < 5M.
    const cap = computeMarketCap(market('PT-sUSDS/USDS', CAPPED), parseEther('40400000'));
    expect(cap).toBe(parseEther('4040000'));
  });

  it('binds on the absolute cap when capBps x totalAssets exceeds capUsds', () => {
    // 10% of a 60M vault = 6M > 5M.
    const cap = computeMarketCap(market('PT-sUSDS/USDS', CAPPED), parseEther('60000000'));
    expect(cap).toBe(parseEther('5000000'));
  });

  it('returns 0 for a zero absolute cap (the market must hold nothing)', () => {
    const cap = computeMarketCap(market('WETH/USDS', { capUsds: 0n, capBps: 1000 }), parseEther('40400000'));
    expect(cap).toBe(0n);
  });

  it('is the share cap alone when only capBps is set', () => {
    expect(computeMarketCap(market('cbBTC/USDS', { capBps: 1000 }), parseEther('40400000')))
      .toBe(parseEther('4040000'));
  });

  it('is the amount cap alone when only capUsds is set', () => {
    expect(computeMarketCap(market('cbBTC/USDS', { capUsds: parseEther('5000000') }), parseEther('40400000')))
      .toBe(parseEther('5000000'));
  });

  it('falls back to the bps-mode absoluteCap when capUsds is unset (PT-sUSDS keeps its 5M)', () => {
    const pt = market('PT-sUSDS/USDS', { absoluteCap: parseEther('5000000'), capBps: 1000 });
    expect(computeMarketCap(pt, parseEther('60000000'))).toBe(parseEther('5000000'));
  });

  it('prefers an explicit capUsds over the absoluteCap fallback', () => {
    const pt = market('PT-sUSDS/USDS', { absoluteCap: parseEther('5000000'), capUsds: parseEther('3000000') });
    expect(computeMarketCap(pt, parseEther('60000000'))).toBe(parseEther('3000000'));
  });

  it('is undefined for a market with no cap at all (bounded by the on-chain cap only)', () => {
    expect(computeMarketCap(market('cbBTC/USDS'), parseEther('40400000'))).toBeUndefined();
  });
});

describe('the market table', () => {
  /** The table row with this name; throws when the row is missing. */
  function row(name: string): MarketConfig {
    const found = markets.find(m => m.name === name);
    if (found === undefined) throw new Error(`no market named ${name}`);
    return found;
  }

  it('addresses the matured PT-sUSDS-26NOV2026 market by its Morpho Blue id', () => {
    expect(computeMarketId(row('PT-sUSDS/USDS')))
      .toBe('0x9a8dab6de1059e6dc66c34b358764b70effb289e514e237f3161ffb09eaaf24f');
  });

  it('addresses the PT-sUSDS-27MAY2027 market by its Morpho Blue id', () => {
    expect(computeMarketId(row('PT-sUSDS-27MAY2027/USDS')))
      .toBe('0x1cc8ed31fe833b929e4ece4061a0a5378cef5269bbd4310ce7a7b13874b9b87f');
  });

  it('ships the PT-sUSDS-27MAY2027 row switched off: RETIRED, zero bps target, no cap', () => {
    const market = row('PT-sUSDS-27MAY2027/USDS');

    expect(market.mode).toBe('RETIRED');
    expect(market.targetBps).toBe(0);
    expect(market.capUsds).toBeUndefined();
    expect(market.capBps).toBeUndefined();
  });

  it('ships every market without a seed until SEED_<MARKET>_USDS is set', () => {
    expect(markets.map(m => m.seedUsds)).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);
  });

  it('keeps the existing markets at their trace indices by appending the new row last', () => {
    expect(markets.map(m => m.name)).toEqual([
      'stUSDS/USDS', 'cbBTC/USDS', 'wstETH/USDS', 'PT-sUSDS/USDS', 'WETH/USDS', 'PT-sUSDS-27MAY2027/USDS',
    ]);
  });
});
