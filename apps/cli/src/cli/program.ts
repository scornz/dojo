import { releaseStage } from '../core/env.ts';
import { productId, guardAlternateService } from '../core/product.ts';
import { registerRc } from './rc.ts';
import { registerOpen } from './open.ts';
import { registerSession } from './session.ts';
import { registerAccountCommands } from './accounts.ts';
import { registerPairDevice } from './codex-control.ts';
import { registerDaemon } from './daemon.ts';
import { registerHost } from './host.ts';
import { registerUsage } from './usage.ts';
import { registerStatus } from './status.ts';
import { Command } from 'commander';
import type { Context } from '../core/context.ts';
import { checkForUpdate } from '../core/update.ts';

export function buildProgram(context: Context): Command {
  const program = new Command('dojo')
    .description('A local launcher for Claude and Codex accounts.')
    .option('--json', 'Print machine-readable output')
    .option('--no-update', 'Skip the automatic update check');
  program.hook('preAction', async (_parent, command) => {
    const options = command.optsWithGlobals<{ json?: boolean; update?: boolean }>();
    context.json = options.json ?? false;
    let top = command;
    while (top.parent && top.parent !== program) top = top.parent;
    if (
      top !== program &&
      ![
        'version',
        'bootstrap-install',
        'update',
        'status',
        'tui',
        '_usage-status-line',
        'host',
        'rc',
      ].includes(top.name()) &&
      !(top.name() === 'daemon' && command.name() === 'status') &&
      !(top.name() === 'session' && command.name() === 'list')
    )
      await guardAlternateService(context, top.name() === 'daemon' && command.name() === 'stop');
    if (
      top !== program &&
      ![
        'version',
        'bootstrap-install',
        'update',
        'daemon',
        '_usage-status-line',
        'pair',
        '_pair-display',
        'rc',
        'tui',
        'usage',
      ].includes(top.name()) &&
      !(command.parent?.name() === 'host' && command.name() === 'add') &&
      options.update !== false
    )
      await checkForUpdate(context);
  });
  program
    .command('version')
    .description('Print the installed version')
    .action(() =>
      context.stdout(
        context.json
          ? JSON.stringify({
              product: productId,
              version: context.version,
              stage: releaseStage,
            })
          : context.version,
      ),
    );
  program
    .command('bootstrap-install', { hidden: true })
    .option('--manifest <file>', 'Install the explicitly selected verified local bundle')
    .option('--replace-legacy', 'Intentionally replace a recognized earlier Dojo installation')
    .option('--remember-bundle', 'Keep the local archive folder for adding hosts')
    .action(
      async (options: { manifest?: string; rememberBundle?: boolean; replaceLegacy?: boolean }) => {
        const { installBootstrap } = await import('../core/install.ts');
        await installBootstrap(
          context,
          process.execPath,
          options.manifest,
          options.rememberBundle,
          options.replaceLegacy,
        );
      },
    );
  program
    .command('update')
    .description('Install a verified Dojo release')
    .option('--version <version>', 'Install and pin this version')
    .option('--latest', 'Remove a version pin and install the latest release')
    .action(async (options: { version?: string; latest?: boolean }) => {
      const result = await checkForUpdate(context, { force: true, reexec: false, ...options });
      const version = result.version ?? context.version;
      context.stdout(
        context.json
          ? JSON.stringify({ version, updated: result.updated })
          : `dojo ${version} ${result.updated ? 'installed' : 'is current'}.`,
      );
    });
  registerAccountCommands(program, context);
  registerDaemon(program, context);
  registerPairDevice(program, context);
  registerHost(program, context);
  registerStatus(program, context);
  registerUsage(program, context);
  registerSession(program, context);
  registerOpen(program, context);
  registerRc(program, context);
  const dashboard = async () => {
    if (
      !process.stdin.isTTY ||
      !process.stdout.isTTY ||
      context.json ||
      context.env.TERM === 'dumb'
    ) {
      program.outputHelp();
      return;
    }
    const { runTui } = await import('../tui/app.ts');
    await runTui(context);
  };
  program.command('tui').description('Open the interactive dashboard').action(dashboard);
  program.action(dashboard);
  return program;
}
