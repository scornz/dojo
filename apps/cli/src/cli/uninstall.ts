import { createInterface } from 'node:readline/promises';
import type { Command } from 'commander';
import type { Context } from '../core/context.ts';

async function confirmed(context: Context): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stderr.isTTY || context.json)
    throw new Error('Run dojo uninstall --yes to confirm.');
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await reader.question(
      "This stops dojo's daemon and the Claude and Codex servers it runs, then removes dojo from this machine. Continue? [y/N] ",
      { signal: context.signal },
    );
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    reader.close();
  }
}

export function registerUninstall(program: Command, context: Context): void {
  program
    .command('uninstall')
    .description('Remove dojo from this machine')
    .option('--yes', 'Uninstall without asking')
    .action(async (options: { yes?: boolean }) => {
      if (!options.yes && !(await confirmed(context))) {
        context.stdout('Uninstall canceled.');
        return;
      }
      const { uninstall } = await import('../core/install.ts');
      await uninstall(context);
      const kept = context.paths.config;
      if (context.json) {
        context.stdout(JSON.stringify({ uninstalled: true, kept }));
        return;
      }
      context.stdout(
        `Removed dojo. Your settings and the sign-ins for accounts you added stay in ${kept}; delete that folder to remove them.`,
      );
      context.stdout(
        'If you installed dojo with Homebrew or npm, also run `brew uninstall dojo` or `npm rm -g @scornz/dojo`, or dojo installs itself again the next time it runs.',
      );
    });
}
