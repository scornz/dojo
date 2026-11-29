import { realpath } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { hostname } from 'node:os';
import { isAbsolute } from 'node:path';
import { Option, type Command } from 'commander';
import { z } from 'zod';
import { accountNameSchema, readConfig } from '../accounts/config.ts';
import { accountLabel, findAccount } from '../accounts/naming.ts';
import type { Context } from '../core/context.ts';
import { guardAlternateService, productId } from '../core/product.ts';
import { daemonStatus } from '../daemon/control.ts';
import {
  ProjectError,
  projectFolders,
  planClaudeProjectChange,
  editClaudeProjects,
} from '../daemon/claude-projects.ts';
import { runRegisteredOnHost } from '../hosts/remote.ts';
import { hostOption } from './host.ts';

export type RcAction = 'set-primary' | 'add' | 'remove';
type Target = { action: RcAction; account: string; folder: string; host?: string };
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const absolute = z.string().min(1).max(4096).refine(isAbsolute);
const planSchema = z.object({
  folder: absolute,
  primary: absolute,
  change: z.boolean(),
  expectedProjects: revision,
});
const listSchema = z.object({
  account: accountNameSchema,
  email: z.string().optional(),
  daemon: z.enum(['online', 'offline', 'unverified']),
  projects: z.array(
    z.object({
      folder: absolute,
      primary: z.boolean(),
      state: z.enum(['running', 'stopped', 'starting', 'unavailable', 'unreported']),
      pid: z.number().int().positive().optional(),
      message: z.string().optional(),
    }),
  ),
});
const safeDisplay = (s: string) =>
  s.replace(
    /[\p{Cc}\p{Bidi_Control}]/gu,
    (ch) => '\\u' + ch.codePointAt(0)!.toString(16).padStart(4, '0'),
  );

async function onPeer(context: Context, host: string, argv: string[]) {
  const response = await runRegisteredOnHost(context, host, ['--json', 'rc', ...argv], false);
  if (response.code !== 0) {
    const last = response.stderr
      .trim()
      .split('\n')
      .at(-1)
      ?.replace(/^dojo: /, '');
    throw (
      ProjectError.fromMessage(last) ??
      new Error(
        'The project command failed on ' +
          host +
          '. Check the registered Claude account, folder and Dojo version on that host.',
      )
    );
  }
  try {
    return JSON.parse(response.stdout);
  } catch {
    throw new Error('The host returned an unsupported Dojo project response.');
  }
}
export async function checkDashboardRcFolder(
  context: Context,
  target: Target,
  signal?: AbortSignal,
): Promise<z.infer<typeof planSchema>> {
  const c = signal ? { ...context, signal: AbortSignal.any([context.signal, signal]) } : context;
  const account = target.host
    ? target.account
    : (await findAccount(c, target.account, 'claude')).name;
  const result = target.host
    ? await onPeer(c, target.host, [
        target.action,
        '--account',
        account,
        '--preview',
        '--',
        target.folder,
      ])
    : await planClaudeProjectChange(c, account, target.action, target.folder);
  const data = planSchema.safeParse(result);
  if (!data.success)
    throw new Error('The project folder and current configuration could not be verified.');
  return data.data;
}
async function list(context: Context, account: string, host?: string) {
  if (host) return listSchema.parse(await onPeer(context, host, ['list', '--account', account]));
  const config = await readConfig(context);
  const selected = await findAccount(context, account, 'claude');
  const snapshot = await daemonStatus(context);
  const row = snapshot.accounts.find((a) => a.tool === 'claude' && a.name === selected.name);
  const current = snapshot.daemon?.product === productId ? row?.rcProjects : undefined;
  const inherited =
    current && !selected.rc?.primary
      ? await realpath(config.hostFolder).catch(() => undefined)
      : undefined;
  return listSchema.parse({
    account: selected.name,
    email: row?.email ?? selected.email,
    daemon: !snapshot.daemon
      ? 'offline'
      : snapshot.daemon.product === productId
        ? 'online'
        : 'unverified',
    projects: projectFolders(selected, config.hostFolder).map((p) => {
      const observed = current?.find(
        (q) =>
          q.primary === p.primary &&
          (q.folder === p.folder || (p.primary && q.folder === inherited)),
      );
      return {
        ...p,
        state: observed?.state ?? 'unreported',
        pid: observed?.pid,
        message: observed?.message,
      };
    }),
  });
}
async function confirmed(
  context: Context,
  account: string,
  host: string,
  action: RcAction,
  plan: z.infer<typeof planSchema>,
) {
  if (!process.stdin.isTTY || !process.stderr.isTTY || context.json)
    throw new Error(
      'Project changes require confirmation. Use --yes to confirm the selected account, machine and folder.',
    );
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  const path = safeDisplay(plan.folder);
  const operation =
    action === 'remove'
      ? 'Stop serving ' + path + ' as an extra project. Its files stay in place.'
      : action === 'set-primary'
        ? 'Trust ' +
          path +
          ' for Claude and serve it as the primary project, replacing ' +
          safeDisplay(plan.primary) +
          '.'
        : 'Trust ' + path + ' for Claude and serve it as an extra project.';
  try {
    const answer = await reader.question(
      'Claude ' +
        account +
        ' on ' +
        safeDisplay(host) +
        '. ' +
        operation +
        (action === 'add' ? '' : ' Active connections to the previous server may disconnect.') +
        ' Continue? [y/N] ',
      { signal: AbortSignal.any([context.signal, AbortSignal.timeout(60000)]) },
    );
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    reader.close();
  }
}
const accountOption = () => new Option('--account <email>', 'Claude account').default('main');
export function registerRc(program: Command, context: Context) {
  const rc = program
    .command('rc')
    .description('Manage the project folders served by Claude Remote Control');
  rc.command('list')
    .description('Show this account’s configured projects and server states')
    .addOption(accountOption())
    .addOption(hostOption())
    .action(async (o: { account: string; host?: string }) => {
      const report = await list(context, o.account, o.host);
      if (context.json) {
        context.stdout(JSON.stringify(report));
        return;
      }
      context.stdout(
        'Claude ' +
          accountLabel({ name: report.account, email: report.email }) +
          ' on ' +
          safeDisplay(o.host ?? hostname()) +
          ' · daemon ' +
          report.daemon,
      );
      for (const p of report.projects)
        context.stdout(
          (p.primary ? 'Primary' : 'Extra') +
            ' · ' +
            p.state +
            ' · ' +
            safeDisplay(p.folder) +
            (p.message ? ' · ' + safeDisplay(p.message) : ''),
        );
    });
  for (const [action, description] of [
    ['set-primary', 'Set the primary project folder'],
    ['add', 'Serve an additional project folder'],
    ['remove', 'Stop serving an additional project folder'],
  ] as const) {
    rc.command(action + ' <folder>')
      .description(description)
      .addOption(accountOption())
      .addOption(hostOption())
      .option(
        '--preview',
        'Show the canonical folder and current configuration without changing them',
      )
      .option('--yes', 'Confirm this scoped project and trust change without prompting')
      .addOption(new Option('--expected-projects <revision>').hideHelp())
      .action(
        async (
          folder: string,
          o: {
            account: string;
            host?: string;
            preview?: boolean;
            yes?: boolean;
            expectedProjects?: string;
          },
        ) => {
          const account = o.host
            ? o.account
            : (await findAccount(context, o.account, 'claude')).name;
          const plan = await checkDashboardRcFolder(context, {
            account,
            host: o.host,
            action,
            folder,
          });
          if (
            o.expectedProjects !== undefined &&
            (!revision.safeParse(o.expectedProjects).success ||
              o.expectedProjects !== plan.expectedProjects ||
              folder !== plan.folder)
          )
            throw new ProjectError(
              'The account or project changed. Check the folder and confirm again.',
            );
          if (o.preview || !plan.change) {
            context.stdout(
              context.json
                ? JSON.stringify(plan)
                : (plan.change ? 'Selected project: ' : 'No project change needed: ') +
                    safeDisplay(plan.folder),
            );
            return;
          }
          if (
            !o.yes &&
            !(await confirmed(context, o.account, o.host ?? hostname(), action, plan))
          ) {
            context.stdout('Project change canceled.');
            return;
          }
          if (o.host) {
            const applied = planSchema.safeParse(
              await onPeer(context, o.host, [
                action,
                '--account',
                o.account,
                '--yes',
                '--expected-projects',
                plan.expectedProjects,
                '--',
                plan.folder,
              ]),
            );
            if (!applied.success || applied.data.folder !== plan.folder)
              throw new Error('The host could not confirm the selected project change.');
          } else {
            await guardAlternateService(context);
            await editClaudeProjects(context, account, action, plan.folder, plan.expectedProjects);
          }
          context.stdout(
            context.json
              ? JSON.stringify(plan)
              : 'Saved Claude projects for ' +
                  o.account +
                  ' on ' +
                  safeDisplay(o.host ?? hostname()) +
                  '. ' +
                  safeDisplay(plan.folder),
          );
        },
      );
  }
}
