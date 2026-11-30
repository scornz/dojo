#!/usr/bin/env node
import { buildProgram } from './cli/program.ts';
import { createContext } from './core/context.ts';

// Set by the Homebrew and npm launchers. Commands started from here never inherit it.
const packaged = process.env.DOJO_BOOTSTRAP === '1';
delete process.env.DOJO_BOOTSTRAP;
// Claude Code and Codex mark the shells they run with these. Dropping them keeps dojo, its daemon
// and the claude and codex processes it starts from acting as if nested inside that session.
// Settings a user chose, such as CLAUDE_CODE_USE_BEDROCK or CLAUDE_EFFORT, stay.
const session =
  /^(CLAUDECODE|CLAUDE_PID|AI_AGENT|CLAUDE_CODE_(ENTRYPOINT|SESSION_ID|CHILD_SESSION|SESSION_ATTENDED|LAUNCHED_BY_SESSION_IDS|BRIDGE_SESSION_ID|MESSAGING_SOCKET|MESSAGING_TOKEN|EXECPATH|CHILD_NOTES_DIR|SSE_PORT|STARTER_MAY_HOLD_CONNECTOR_FILE|INVOKED_SKILLS)|CODEX_SANDBOX\w*|CODEX_THREAD_ID|CODEX_SESSION_ID|CODEX_TOOL_CALL_ID|CODEX_CI)$/;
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
// A closed terminal or SSH session. Cancelling lets an unfinished sign-in clean up and unlock.
process.once('SIGHUP', cancel);
const argv = process.argv.slice(2);
// `dojo update --version <version>` rules out a top-level --version option, so map it here.
if (argv[0] === '--version' || argv[0] === '-v') argv[0] = 'version';
try {
  // Uninstalling from a package-manager copy must not install the managed copy first.
  if (packaged && argv.find((arg) => !arg.startsWith('-')) !== 'uninstall')
    await (await import('./core/install.ts')).handOff(context, argv);
  await buildProgram(context).parseAsync(argv, { from: 'user' });
} catch (error) {
  context.stderr(`dojo: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = context.signal.aborted ? 130 : 1;
} finally {
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', cancel);
  process.off('SIGHUP', cancel);
}
