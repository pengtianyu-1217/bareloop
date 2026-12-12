#!/usr/bin/env node
import { startRepl } from './repl.js';
import { runSetup } from './setup.js';

// 还没配过就先把模型服务问齐（配好了这一步立刻返回）
const setup = await runSetup();
if (!setup.ok) {
  process.exitCode = 1;
} else {
  startRepl().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
