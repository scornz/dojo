import { realpath } from 'node:fs/promises';
import { hostname } from 'node:os';
import { isAbsolute } from 'node:path';
import { Option, type Command } from 'commander';
import { z } from 'zod';
import {
  accountNameSchema,
  projectSettingsSchema,
  readConfig,
  spawnModes,
  type ProjectSettings,
} from '../accounts/config.ts';
import { accountLabel, findAccount } from '../accounts/naming.ts';
import type { Context } from '../core/context.ts';
import { guardAlternateService, productId } from '../core/product.ts';
import { daemonStatus } from '../daemon/control.ts';
import {
  ProjectError,
  askYes,
  describeSettings,
  editProjectSettings,
  enableRemoteControl,
  pendingNotice,
  projectFolders,
  planClaudeProjectChange,
  editClaudeProjects,
  remoteControlNotice,
  remoteControlQuestion,
} from '../daemon/claude-projects.ts';
import { onHost } from '../daemon/diagnostics.ts';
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
  remoteControl: z.boolean().optional(),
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
      settings: projectSettingsSchema.optional(),
      pending: z.literal(true).optional(),
      warning: z.string().optional(),
    }),
  ),
});
const savedSchema = z.object({ folder: absolute, settings: projectSettingsSchema });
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
        pending: observed?.pending,
        warning: observed?.warning,
      };
    }),
  });
}
function interactive(context: Context, refusal: string) {
  if (!process.stdin.isTTY || !process.stderr.isTTY || context.json) throw new Error(refusal);
}
async function confirmed(
  context: Context,
  account: string,
  host: string,
  action: RcAction,
  plan: z.infer<typeof planSchema>,
) {
  interactive(
    context,
    'Project changes require confirmation. Use --yes to confirm the selected account, machine and folder.',
  );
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
  return askYes(
    context,
    'Claude ' +
      account +
      ' on ' +
      safeDisplay(host) +
      '. ' +
      operation +
      (action === 'add' ? '' : ' Active connections to the previous server may disconnect.') +
      (plan.remoteControl === false
        ? ' This also enables Remote Control. ' + remoteControlNotice
        : '') +
      ' Continue?',
  );
}
type SettingOptions = { spawn?: string; name?: string; capacity?: string; reset?: boolean };
function chosenSettings(o: SettingOptions): ProjectSettings {
  if (o.capacity !== undefined && !/^[1-9]\d{0,5}$/.test(o.capacity))
    throw new Error('Use a whole number of 1 or more for --capacity.');
  if (o.capacity !== undefined && o.spawn === 'session')
    throw new Error('Capacity does not apply to --spawn session.');
  const settings = projectSettingsSchema.safeParse({
    spawn: o.spawn,
    name: o.name,
    capacity: o.capacity === undefined ? undefined : Number(o.capacity),
  });
  if (!settings.success) throw new Error('Use a name of 1 to 64 printable characters.');
  return Object.fromEntries(Object.entries(settings.data).filter(([, v]) => v !== undefined));
}
const settingArgs = (s: ProjectSettings, reset?: boolean) => [
  ...(s.spawn ? ['--spawn', s.spawn] : []),
  ...(s.name ? ['--name', s.name] : []),
  ...(s.capacity ? ['--capacity', String(s.capacity)] : []),
  ...(reset ? ['--reset'] : []),
];
async function saveSettings(
  context: Context,
  account: string,
  host: string | undefined,
  folder: string,
  settings: ProjectSettings,
  reset?: boolean,
) {
  if (host)
    return savedSchema.parse(
      await onPeer(context, host, [
        'set',
        '--account',
        account,
        ...settingArgs(settings, reset),
        '--',
        folder,
      ]),
    );
  await guardAlternateService(context);
  const { name } = await findAccount(context, account, 'claude');
  return editProjectSettings(context, name, folder, settings, reset);
}
const savedText = (saved: z.infer<typeof savedSchema>) =>
  'Saved ' +
  (describeSettings(saved.settings) || 'default settings') +
  ' for ' +
  safeDisplay(saved.folder) +
  '. A running server keeps its current settings until it restarts.';
function settingOptions(command: Command) {
  return command
    .addOption(new Option('--spawn <mode>', 'Where new sessions run').choices(spawnModes))
    .option('--name <name>', 'Name for the server’s sessions (default: the hostname)')
    .option('--capacity <n>', 'Most sessions at once (not with --spawn session)');
}
const accountOption = () => new Option('--account <email>', 'Claude account').default('main');
export function registerRc(program: Command, context: Context) {
  const rc = program
    .command('rc')
    .description('Manage the project folders served by Claude Remote Control');
  rc.command('enable')
    .description('Turn on Remote Control for this account')
    .addOption(accountOption())
    .addOption(hostOption())
    .option('--yes', 'Approve Remote Control and its folder without prompting')
    .action(async (o: { account: string; host?: string; yes?: boolean }) => {
      const account = o.host ? undefined : await findAccount(context, o.account, 'claude');
      const where =
        'Claude ' +
        (account?.email ?? (account?.name === 'main' ? 'default account' : o.account)) +
        ' on ' +
        safeDisplay(o.host ?? hostname());
      if (!o.yes) {
        interactive(
          context,
          'Enabling Remote Control requires confirmation. Use --yes to confirm.',
        );
        // The host asks itself, since it knows which folder the account serves.
        if (o.host) {
          const asked = await runRegisteredOnHost(
            context,
            o.host,
            ['rc', 'enable', '--account', o.account],
            true,
          );
          if (asked.code !== 0)
            throw new Error('Remote Control was not enabled on ' + safeDisplay(o.host) + '.');
          return;
        }
        if (!(await askYes(context, remoteControlQuestion(account!)))) {
          context.stdout('Remote Control unchanged.');
          return;
        }
      }
      if (o.host) await onPeer(context, o.host, ['enable', '--account', o.account, '--yes']);
      else await enableRemoteControl(context, account!.name);
      context.stdout(
        context.json
          ? JSON.stringify({ account: o.account, enabled: true })
          : 'Remote Control is enabled for ' + where + '.',
      );
    });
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
          [
            p.primary ? 'Primary' : 'Extra',
            p.state,
            safeDisplay(p.folder),
            safeDisplay(describeSettings(p.settings)),
            p.message && safeDisplay(onHost(p.message, o.host)),
            p.pending && pendingNotice,
            p.warning && safeDisplay(p.warning),
          ]
            .filter(Boolean)
            .join(' · '),
        );
    });
  settingOptions(
    rc
      .command('set <folder>')
      .description('Change how a served folder’s server runs')
      .addOption(accountOption())
      .addOption(hostOption()),
  )
    .option('--reset', 'Go back to the default settings first')
    .action(async (folder: string, o: SettingOptions & { account: string; host?: string }) => {
      const settings = chosenSettings(o);
      if (!Object.keys(settings).length && !o.reset)
        throw new Error('Choose --spawn, --name, --capacity or --reset.');
      const saved = await saveSettings(context, o.account, o.host, folder, settings, o.reset);
      context.stdout(context.json ? JSON.stringify(saved) : savedText(saved));
    });
  for (const [action, description] of [
    ['set-primary', 'Set the primary project folder (your home folder by default)'],
    ['add', 'Serve an additional project folder'],
    ['remove', 'Stop serving an additional project folder'],
  ] as const) {
    const command = rc
      .command(action + ' <folder>')
      .description(description)
      .addOption(accountOption())
      .addOption(hostOption());
    if (action !== 'remove') settingOptions(command);
    command
      .option(
        '--preview',
        'Show the canonical folder and current configuration without changing them',
      )
      .option('--yes', 'Confirm the project, folder trust and Remote Control without prompting')
      .addOption(new Option('--expected-projects <revision>').hideHelp())
      .action(
        async (
          folder: string,
          o: SettingOptions & {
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
          const settings = chosenSettings(o);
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
          if (!o.preview && !plan.change && Object.keys(settings).length) {
            const saved = await saveSettings(context, o.account, o.host, plan.folder, settings);
            context.stdout(context.json ? JSON.stringify({ ...plan, ...saved }) : savedText(saved));
            return;
          }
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
                ...settingArgs(settings),
                '--',
                plan.folder,
              ]),
            );
            if (!applied.success || applied.data.folder !== plan.folder)
              throw new Error('The host could not confirm the selected project change.');
          } else {
            await guardAlternateService(context);
            await editClaudeProjects(
              context,
              account,
              action,
              plan.folder,
              plan.expectedProjects,
              settings,
            );
          }
          context.stdout(
            context.json
              ? JSON.stringify(plan)
              : 'Saved Claude projects for ' +
                  o.account +
                  ' on ' +
                  safeDisplay(o.host ?? hostname()) +
                  '. ' +
                  [safeDisplay(plan.folder), safeDisplay(describeSettings(settings))]
                    .filter(Boolean)
                    .join(' · '),
          );
        },
      );
  }
}
