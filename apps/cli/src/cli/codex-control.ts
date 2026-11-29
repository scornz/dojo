import { createInterface } from 'node:readline/promises';
import { Option, type Command } from 'commander';
import { hostname } from 'node:os';
import { accountNameSchema } from '../accounts/config.ts';
import type { Context } from '../core/context.ts';
import { daemonRequest, daemonStatus } from '../daemon/control.ts';
import type { DaemonStatus } from '../daemon/supervisor.ts';
import { runRegisteredOnHost } from '../hosts/remote.ts';
import {
  localPairingCode,
  requestDashboardPairing,
  pairDeviceSchema,
  PairingIssue,
} from '../accounts/explicit-pairing.ts';
import { hostOption } from './host.ts';
import { restartResultSchema, restartSummary } from '../daemon/codex-runtime.ts';
import { parsePeerStatus } from '../hosts/peer-status.ts';

const revision = /^[a-f0-9]{64}$/;
async function confirmRestart(
  c: Context,
  account: string,
  host: string,
  serving?: string,
  target?: string,
) {
  if (!process.stdin.isTTY || !process.stderr.isTTY || c.json)
    throw new Error(
      'Restart requires confirmation. Use --yes to confirm the selected account and host.',
    );
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const reply = await prompt.question(
      'Restart Codex ' +
        account +
        ' on ' +
        host +
        ' (' +
        (serving ?? 'unknown') +
        ' → ' +
        (target ?? 'unknown') +
        ')? Active remote connections may disconnect. [y/N] ',
      { signal: AbortSignal.any([c.signal, AbortSignal.timeout(60000)]) },
    );
    return /^y(es)?$/i.test(reply.trim());
  } finally {
    prompt.close();
  }
}

export function registerCodexRestart(daemon: Command, c: Context) {
  daemon
    .command('restart <tool> <account>')
    .description('Restart one verified Codex app-server')
    .option('--yes', 'Confirm this account restart without prompting')
    .addOption(hostOption())
    .addOption(new Option('--expected-process <revision>').hideHelp())
    .action(
      async (
        tool: string,
        name: string,
        opts: { yes?: boolean; host?: string; expectedProcess?: string },
      ) => {
        if (tool !== 'codex') throw new Error('Account restart is supported for Codex.');
        const account = accountNameSchema.parse(name);
        let expected = opts.expectedProcess;
        if (expected !== undefined && !revision.test(expected))
          throw new Error('Invalid process revision.');
        if (!expected || !opts.yes) {
          let snapshot: DaemonStatus;
          if (opts.host) {
            const peer = await runRegisteredOnHost(
              c,
              opts.host,
              ['--json', 'daemon', 'status'],
              false,
            );
            if (peer.code !== 0)
              throw new Error('Could not read the remote Dojo daemon. Check the registered host.');
            snapshot = parsePeerStatus(peer.stdout);
          } else snapshot = await daemonStatus(c);
          const entry = snapshot.accounts.find((a) => a.tool === 'codex' && a.name === account);
          if (!entry) throw new Error('Unknown Codex account ' + account + '.');
          if (!entry.server.restartToken)
            throw new Error(
              entry.server.restartHint ??
                'This host does not report a safely restartable Codex app-server. Check the provider installation and Dojo version.',
            );
          if (expected && expected !== entry.server.restartToken)
            throw new Error('The serving process changed. Refresh and confirm again.');
          expected = entry.server.restartToken;
          if (
            !opts.yes &&
            !(await confirmRestart(
              c,
              account,
              opts.host ?? hostname(),
              entry.server.providerVersion,
              entry.server.restartVersion,
            ))
          ) {
            c.stdout('Restart canceled.');
            return;
          }
        }
        if (opts.host) {
          const remote = await runRegisteredOnHost(
            c,
            opts.host,
            [
              '--json',
              'daemon',
              'restart',
              'codex',
              account,
              '--yes',
              '--expected-process',
              expected,
            ],
            false,
          );
          if (remote.code !== 0)
            throw new Error(
              'The peer could not verify or complete this restart. Check its current Codex account status.',
            );
          let result;
          try {
            result = restartResultSchema.parse(JSON.parse(remote.stdout));
          } catch {
            throw new Error('The peer could not verify its serving Codex version after restart.');
          }
          c.stdout(c.json ? JSON.stringify(result) : restartSummary(account, result));
          return;
        }
        const result = restartResultSchema.parse(
          await daemonRequest(c, 'account/restart', {
            tool: 'codex',
            name: account,
            expectedProcess: expected,
          }),
        );
        c.stdout(c.json ? JSON.stringify(result) : restartSummary(account, result));
      },
    );
}

export function registerPairDevice(program: Command, c: Context) {
  program
    .command('_pair-display <account> <device>', { hidden: true })
    .action(async (name: string, kind: string) => {
      if (process.stdin.isTTY || process.stdout.isTTY)
        throw new Error('Use the interactive pair command or dashboard.');
      const scoped = { ...c, signal: AbortSignal.any([c.signal, AbortSignal.timeout(12000)]) };
      try {
        const value = await localPairingCode(scoped, {
          account: accountNameSchema.parse(name),
          device: pairDeviceSchema.parse(kind),
        });
        c.stdout(JSON.stringify({ ok: true, value }));
      } catch (e) {
        c.stdout(
          JSON.stringify({ ok: false, issue: e instanceof PairingIssue ? e.issue : 'source' }),
        );
      }
    });
  program
    .command('pair <tool> <account>')
    .description('Pair an additional controller with a connected Codex host')
    .addOption(
      new Option('--device <type>', 'Device to authorize')
        .choices(['phone', 'desktop'])
        .makeOptionMandatory(),
    )
    .addOption(hostOption())
    .action(
      async (tool: string, name: string, opts: { device: 'phone' | 'desktop'; host?: string }) => {
        if (tool !== 'codex') throw new Error('Device pairing is available for Codex.');
        if (c.json || !process.stdin.isTTY || !process.stdout.isTTY)
          throw new Error('Pairing codes require an interactive terminal or the dashboard.');
        const account = accountNameSchema.parse(name),
          answer = await requestDashboardPairing(c, {
            account,
            device: opts.device,
            host: opts.host,
          });
        const prompt = createInterface({ input: process.stdin, output: process.stdout });
        const remaining = Math.min(120000, answer.expiresAt - Date.now());
        if (remaining <= 0) {
          prompt.close();
          throw new PairingIssue('expired');
        }
        try {
          process.stdout.write('\x1b[?1049h\x1b[2J\x1b[H');
          c.stdout(
            'Pair ' +
              opts.device +
              ' to Codex ' +
              account +
              ' on ' +
              (opts.host ?? hostname()) +
              '.',
          );
          c.stdout(
            opts.device === 'phone'
              ? 'Scan in the ChatGPT mobile app.'
              : 'In the controlling desktop app, open Settings → Connections → Control other devices.',
          );
          c.stdout(
            opts.device === 'phone' ? '\x1b[30;47m' + answer.display + '\x1b[0m' : answer.display,
          );
          await prompt
            .question('Press Enter to hide this code.', {
              signal: AbortSignal.any([c.signal, AbortSignal.timeout(remaining)]),
            })
            .catch(() => {
              c.signal.throwIfAborted();
            });
        } finally {
          prompt.close();
          process.stdout.write('\x1b[0m\x1b[2J\x1b[?1049l');
        }
      },
    );
}
