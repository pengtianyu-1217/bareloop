#!/usr/bin/env node
import { startRepl } from './repl.js';

startRepl().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
