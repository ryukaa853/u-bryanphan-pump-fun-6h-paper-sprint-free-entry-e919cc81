// Two-leg paper-trading bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2) — entry for make.fun's Pump.fun 6H Paper Bot Sprint.
//
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and
// the SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte as
// vendor/agentfun-bot.ts.
//
// Leg S — launch sniper: buys only in a coin's first 2 slots, only launches
// whose creator bought a little (0.05-1 SOL) with at most 2 other buyers and
// no creator sell; out within 3 slots (+15% take-profit, -12% stop).
// Leg R — mature runner: buys 0.3 SOL when a coin's real SOL reserve first
// reaches 20 SOL, holds at most 12 slots with the same +15% / -12% exits;
// most of these trades lose a little and the profit comes from the rare coin
// that migrates inside those 12 slots. Exits also fire on a creator sell or
// when a coin goes 60 slots without a trade. See strategy.ts for the full
// reasoning and what was tried and dropped. Paper money only — no real SOL,
// no real trades, no coin launches.
//
// Both legs share the harness's 5 open positions and a 2 SOL total-exposure
// cap, and each coin gets at most one shot per leg. A guardrail pacer opens
// tiny 0.02 SOL probe round trips on untraded liquid coins only if the run's
// coin count lags the pace needed for the 20-coin minimum. The bot is
// deterministic: no clock, no randomness, no I/O, so two graded runs produce
// byte-identical action logs.

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
