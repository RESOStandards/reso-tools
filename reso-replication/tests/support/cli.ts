import { type CliIo, runCli } from '../../src/cli/command.js';

/** Runs the command line with its output captured: every line, the JSON lines parsed, and the result line. */
export const cli = async (...argv: ReadonlyArray<string>) => {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { stdout: line => out.push(line), stderr: line => err.push(line), env: {} };
  const code = await runCli(argv, io);
  const lines = out.filter(line => line.startsWith('{')).map(line => JSON.parse(line) as Record<string, unknown>);
  return { code, out, err, lines, result: lines.find(line => line.type === 'result') };
};
