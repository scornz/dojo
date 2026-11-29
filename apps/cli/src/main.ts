#!/usr/bin/env node
import { buildProgram } from './cli/program.ts';
import { createContext } from './core/context.ts';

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
  await buildProgram(context).parseAsync(process.argv);
} catch (error) {
  context.stderr(`dojo: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = context.signal.aborted ? 130 : 1;
} finally {
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', cancel);
}
