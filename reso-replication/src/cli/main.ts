#!/usr/bin/env node
/** The `reso-replicate` executable. The command line itself is `runCli`, in `command.ts`. */

import { runCli } from './command.js';

process.exitCode = await runCli(process.argv.slice(2), {
  stdout: line => process.stdout.write(`${line}\n`),
  stderr: line => process.stderr.write(`${line}\n`),
  env: process.env
});
