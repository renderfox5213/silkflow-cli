#!/usr/bin/env node
import { main } from '../src/cli.js';

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    process.stderr.write(`silkflow: ${error && error.stack ? error.stack : error}\n`);
    process.exitCode = 1;
  });
