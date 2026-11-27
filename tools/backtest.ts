// Offline backtest of strategy.ts on the kit's dev window (local engine port).
//
//   node tools/backtest.ts <kit dir> ['{"takeProfitBps":14000}'] [--trips]
//
// Prints net PnL, fills, coins, round trips, wins and drawdown, plus the same
// run without failed txs and at 2x fees, so a win that only survives on one
// lucky failed-tx draw stands out.

import { createStrategy, DEFAULT_PARAMS, type Params } from '../strategy.ts';
import { loadDataset, makeHello, phaseSeed, simulate } from './sim.ts';

const kit = process.argv[2];
if (kit === undefined) {
  console.error('usage: node tools/backtest.ts <kit dir> [params json] [--trips]');
  process.exit(2);
}
const overrides =
  process.argv[3] !== undefined && process.argv[3].startsWith('{')
    ? (JSON.parse(process.argv[3]) as Partial<Params>)
    : {};
// JSON has no bigints: a *Lamports override arrives as a number — convert it.
for (const [k, v] of Object.entries(overrides)) {
  if (k.endsWith('Lamports') && typeof v === 'number') (overrides as Record<string, unknown>)[k] = BigInt(v);
}
const ds = loadDataset(kit);
const hello = makeHello(phaseSeed('pilot-pumpfun-replay', 'dev', ds.sha256));
const params = { ...DEFAULT_PARAMS, ...overrides };
const sol = (x: bigint) => (Number(x) / 1e9).toFixed(6);
const r = simulate(ds, hello, createStrategy(params));
console.log(
  `net ${sol(r.netPnl)} SOL  fills ${r.fills}  coins ${r.mints}  trips ${r.trips.length}  ` +
    `wins ${r.trips.filter((t) => t.pnl > 0n).length}  dd ${r.maxDrawdown.toFixed(4)}  ` +
    `rejected ${r.rejected} ${JSON.stringify(r.rejectReasons)}  failed ${r.failed}`,
);
const noFail = simulate(ds, hello, createStrategy(params), { failKey: null });
const twoX = simulate(ds, hello, createStrategy(params), { feeMultiplier: 2n });
console.log(`without failed txs ${sol(noFail.netPnl)}  at 2x fees ${sol(twoX.netPnl)}`);
if (process.argv.includes('--trips')) {
  for (const t of r.trips) console.log(t.mint, `open@${t.open}`, `hold ${t.close - t.open} slots`, sol(t.pnl));
}
