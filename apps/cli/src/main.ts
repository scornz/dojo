#!/usr/bin/env node
import { buildProgram } from './cli/program.ts';
import { createContext } from './core/context.ts';

// Set by the Homebrew and npm launchers. Commands started from here never inherit it.
const packaged = process.env.DOJO_BOOTSTRAP === '1';
delete process.env.DOJO_BOOTSTRAP;
// Claude Code and Codex mark the shells they run with these. Dropping them keeps dojo, its daemon
// and the claude and codex processes it starts from acting as if nested inside that session.
const session =
  /^(CLAUDECODE|CLAUDE_CODE_\w+|CLAUDE_PID|CLAUDE_EFFORT|AI_AGENT|CODEX_SANDBOX\w*|CODEX_THREAD_ID|CODEX_SESSION_ID|CODEX_TOOL_CALL_ID|CODEX_CI)$/;
for (const key of Object.keys(process.env)) if (session.test(key)) delete process.env[key];
const context = createContext();
const cancel = () => context.cancel();
const interrupt = () => {
  if (context.interrupt) {
    context.interrupt();
    return;
  }
  process.off('SIGINT', interrupt);
  cancel();
};
process.on('SIGINT', interrupt);
process.once('SIGTERM', cancel);
try {
  if (packaged) await (await import('./core/install.ts')).handOff(context, process.argv.slice(2));
  await buildProgram(context).parseAsync(process.argv);
} catch (error) {
  context.stderr(`dojo: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = context.signal.aborted ? 130 : 1;
} finally {
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', cancel);
}
