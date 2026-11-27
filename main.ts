// Cleanest Sharpe bot — entrypoint. Run by the grader as `node /bot/main.ts`.
// The strategy lives in strategy.ts; the protocol in the vendored SDK shim
// (vendor/makefun-bot.ts, a byte-identical copy of the kit's sdk/ts file).

import { runBot } from './vendor/makefun-bot.ts';
import { DEFAULT_PARAMS, createSharpeBot } from './strategy.ts';

const bot = createSharpeBot(DEFAULT_PARAMS);

await runBot({
  onBatch: (state, batch) => bot.onBatch(state, batch),
});
