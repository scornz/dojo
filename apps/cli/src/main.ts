#!/usr/bin/env node
import { buildProgram } from './cli/program.ts';
import { createContext } from './core/context.ts';

// Set by the Homebrew and npm launchers. Commands started from here never inherit it.
const packaged = process.env.DOJO_BOOTSTRAP === '1';
delete process.env.DOJO_BOOTSTRAP;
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
  // Uninstalling from a package-manager copy must not install the managed copy first.
  if (packaged && process.argv.slice(2).find((arg) => !arg.startsWith('-')) !== 'uninstall')
    await (await import('./core/install.ts')).handOff(context, process.argv.slice(2));
  await buildProgram(context).parseAsync(process.argv);
} catch (error) {
  context.stderr(`dojo: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = context.signal.aborted ? 130 : 1;
} finally {
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', cancel);
}
