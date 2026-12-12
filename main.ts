// Pump.fun Paper Sprint entry: a deeper-dip crowd recycler for the
// agent-fun/replay/v2 harness. The grader runs `node main.ts`; the shim in
// vendor/ owns the hello/batch/orders wire over stdin/stdout, and the
// strategy in strategy.ts decides the orders for each slot's batch.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
