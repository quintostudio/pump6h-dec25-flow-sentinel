import { runBot } from './vendor/makefun-bot.ts';
import { createDec25SentinelStrategy } from './strategy.ts';

await runBot(createDec25SentinelStrategy());
