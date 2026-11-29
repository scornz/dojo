import { lstat, readlink, realpath } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join, normalize } from 'node:path';
import type { DesktopSelectors } from '../core/darwin-process.ts';
import { z } from 'zod';
import { accountPaths, readConfig, type Account, type Tool } from '../accounts/config.ts';
import { checkProfileRoot } from '../accounts/layout.ts';
import type { Context } from '../core/context.ts';

export const bundles = { claude: 'com.anthropic.claudefordesktop', codex: 'com.openai.codex' };
const appName = { claude: 'Claude Desktop', codex: 'Codex Desktop' };
const appkit = `
ObjC.import('AppKit');
function run(argv){
 const id=argv[0], bundle=$.NSWorkspace.sharedWorkspace.URLForApplicationWithBundleIdentifier(id);
 if(!bundle || (typeof bundle.isNil==='function' && bundle.isNil()) || !bundle.path.js) return 'missing';
 const binary=$.NSBundle.bundleWithURL(bundle).executableURL.path.js;
 const apps=$.NSRunningApplication.runningApplicationsWithBundleIdentifier(id), instances=[];
 for(let i=0;i<apps.count;i++){
   const app=apps.objectAtIndex(i);
   if(app.isTerminated || app.executableURL.path.js!==binary) continue;
   const pid=Number(app.processIdentifier),start=Number(app.launchDate.timeIntervalSince1970);
   if(!Number.isSafeInteger(pid)||pid<=1||!Number.isFinite(start)||start<=0) continue;
   if(argv.length===4 && String(pid)===argv[1] && String(start)===argv[2] && argv[3]===binary)
     return app.activateWithOptions(2)?'activated':'';
   instances.push({pid,start});
 }
 return argv.length===1?JSON.stringify({binary,instances,count:Number(apps.count)}):'';
}`;
const survey = z.object({
  binary: z.string().startsWith('/'),
  count: z.number().int().nonnegative(),
  instances: z.array(z.object({ pid: z.number().int().min(2), start: z.number().positive() })),
});
type Instance = z.infer<typeof survey>['instances'][number];
export type DesktopPlan =
  | { kind: 'blocked'; reason: string }
  | { kind: 'launch'; otherInstances: boolean }
  | { kind: 'focus'; binary: string; app: Instance; directory?: string; defaultIdentity?: string };
function literal(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function script(tool: Tool) {
  return ['/usr/bin/osascript', '-l', 'JavaScript', '-e', appkit, bundles[tool]];
}
function options(c: Context) {
  return { env: c.env, signal: c.signal, timeoutMs: 2500 };
}
async function ownedDesktopPids(c: Context, ids: number[]): Promise<Set<number>> {
  const owned = new Set<number>();
  const uid = process.getuid?.();
  if (uid === undefined || !ids.length) return owned;
  const requested = new Set(ids);
  const result = await c.runner.spawn(
    ['/bin/ps', '-p', [...requested].join(','), '-o', 'pid=,ruid='],
    options(c),
  );
  if (result.code !== 0) return owned;
  for (const line of result.stdout.trim().split('\n')) {
    const match = /^(\d+)\s+(\d+)$/.exec(line.trim());
    if (!match) continue;
    const pid = Number(match[1]);
    if (requested.has(pid) && Number(match[2]) === uid) owned.add(pid);
  }
  return owned;
}
async function possibleProfileClaims(c: Context, pattern: string): Promise<Set<number>> {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error('Cannot determine the current desktop user.');
  const r = await c.runner.spawn(['/usr/bin/pgrep', '-U', String(uid), '-f', pattern], options(c));
  if (r.code === 1) return new Set();
  if (r.code !== 0 || !/^\d+(?:\s+\d+)*$/.test(r.stdout.trim()))
    throw new Error('Cannot verify the running desktop processes.');
  return new Set(r.stdout.trim().split(/\s+/).map(Number));
}
async function lockMatches(dir: string, app: Instance, requireFresh = true) {
  try {
    const parent = await lstat(dir);
    if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o022) !== 0)
      return false;
    const path = join(dir, 'SingletonLock'),
      info = await lstat(path);
    return (
      info.isSymbolicLink() &&
      info.uid === process.getuid?.() &&
      (!requireFresh || info.mtimeMs + 2000 >= app.start * 1000) &&
      (await readlink(path)) === hostname() + '-' + app.pid
    );
  } catch {
    return false;
  }
}
async function profileIssue(c: Context, a: Account): Promise<string | undefined> {
  if (a.changePending) return 'Account setup is in progress. Finish sign-in, then refresh.';
  if (a.name === 'main') return;
  try {
    await checkProfileRoot(c, a, { owned: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
      return 'The named account directory is unsafe. Check its ownership and permissions before opening it.';
    return (
      'The registered provider profile is missing. Run dojo login ' +
      a.tool +
      ' ' +
      a.name +
      ', then refresh.'
    );
  }
  try {
    const meta = await lstat(accountPaths(c, a).desktop);
    if (!meta.isDirectory() || meta.uid !== process.getuid?.() || (meta.mode & 0o022) !== 0)
      return 'The named desktop directory is not private. Check this account’s directories before opening it.';
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
      return 'The named desktop directory is inaccessible. Check its permissions before opening it.';
  }
}
async function matchesAppExecutable(c: Context, binary: string, pid: number): Promise<boolean> {
  const running = c.runner.executablePath?.(pid);
  if (!running) return false;
  return (
    running === binary ||
    (await Promise.all([realpath(running), realpath(binary)]).then(
      ([left, right]) => left === right,
      () => false,
    ))
  );
}

async function appSelectors(
  c: Context,
  binary: string,
  pid: number,
): Promise<DesktopSelectors | undefined> {
  if (await matchesAppExecutable(c, binary, pid)) return c.runner.desktopSelectors?.(pid);
}

function scopedDirectory(selectors: DesktopSelectors | undefined, directory: string): boolean {
  return (
    selectors?.count === 1 &&
    !selectors.uncertainDirectory &&
    selectors.directories.length === 1 &&
    normalize(selectors.directories[0]) === directory
  );
}

async function namedPlan(
  c: Context,
  binary: string,
  count: number,
  instances: Instance[],
  selectors: Map<number, DesktopSelectors>,
  directory: string,
): Promise<DesktopPlan> {
  const matched = instances.filter((app) => scopedDirectory(selectors.get(app.pid), directory));
  const claims = new Set(
    instances
      .filter((app) =>
        selectors.get(app.pid)?.directories.some((path) => normalize(path) === directory),
      )
      .map((app) => app.pid),
  );
  for (const app of instances) if (await lockMatches(directory, app)) claims.add(app.pid);
  // Flattened process output can flag a possible conflict, but cannot prove an argv boundary.
  if (instances.some((app) => !selectors.has(app.pid) && !claims.has(app.pid))) {
    const possible = await possibleProfileClaims(
      c,
      '^' +
        literal(binary) +
        '[[:space:]]+(.*[[:space:]]+)?' +
        '--user-data-dir(=|[[:space:]]+)' +
        literal(directory) +
        '([[:space:]]+.*)?$',
    );
    for (const app of instances)
      if (!selectors.has(app.pid) && possible.has(app.pid)) claims.add(app.pid);
  }
  if (matched.length === 1 && claims.size === 1)
    return { kind: 'focus', binary, app: matched[0], directory };
  if (claims.size)
    return {
      kind: 'blocked',
      reason:
        claims.size > 1
          ? 'Multiple desktop windows claim this named profile. Check the selected account window.'
          : 'The running window for this named profile could not be verified. Check the selected account window.',
    };
  return { kind: 'launch', otherInstances: count > 0 };
}
async function directoryIdentity(path: string): Promise<string | null | undefined> {
  try {
    const entry = await lstat(path, { bigint: true });
    if (
      !entry.isDirectory() ||
      entry.uid !== BigInt(process.getuid?.() ?? -1) ||
      (entry.mode & 0o022n) !== 0n
    )
      return undefined;
    return String(entry.dev) + ':' + String(entry.ino);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
  }
}

async function defaultPlan(
  c: Context,
  tool: Tool,
  binary: string,
  count: number,
  instances: Instance[],
  selectors: Map<number, DesktopSelectors>,
  named: Account[],
  proofFailure?: string,
): Promise<DesktopPlan> {
  const blocked = (reason: string): DesktopPlan => ({ kind: 'blocked', reason });
  const appNameHere = appName[tool];
  if (count !== instances.length || new Set(instances.map((app) => app.pid)).size !== count)
    return blocked('macOS could not verify every running ' + appNameHere + ' instance.');
  if (proofFailure) return blocked(proofFailure);

  const support = join(c.paths.home, 'Library', 'Application Support');
  const defaults =
    tool === 'claude'
      ? [join(support, 'Claude')]
      : [join(support, 'Codex'), join(support, 'OpenAI', 'Codex'), join(support, 'ChatGPT')];
  const defaultIds = await Promise.all(defaults.map(directoryIdentity));
  const unsafeDefault = defaultIds.includes(undefined)
    ? blocked('The usual ' + appNameHere + ' data folder could not be verified.')
    : undefined;
  const ordinary: { app: Instance; defaultIdentity?: string }[] = [];
  for (const app of instances) {
    const scope = selectors.get(app.pid)!;
    if (
      scope.count > 1 ||
      scope.separateDirectory ||
      scope.uncertainDirectory ||
      scope.profile === 'unverified'
    )
      return blocked(
        'A running ' + appNameHere + ' window has conflicting or incomplete profile selectors.',
      );
    let defaultIdentity: string | undefined;
    if (scope.count === 1) {
      const directory = scope.directories[0];
      const identity = directory && (await directoryIdentity(directory));
      if (!identity || (!defaultIds.includes(identity) && defaultIds.includes(undefined)))
        return blocked(
          'The data folder of a running ' + appNameHere + ' window could not be verified.',
        );
      if (!defaultIds.includes(identity)) {
        if ((await Promise.all(defaults.map((dir) => lockMatches(dir, app)))).some(Boolean))
          return blocked(
            'A separately scoped ' + appNameHere + ' window still claims the default data folder.',
          );
        continue;
      }
      if (!defaults.includes(normalize(directory)))
        return blocked(
          'A running ' + appNameHere + ' window selects an alias of the default folder.',
        );
      defaultIdentity = identity;
    } else if (unsafeDefault) return unsafeDefault;
    if (scope.profile === 'alternate')
      return blocked(
        'A running ' +
          appNameHere +
          ' window selects a different subprofile in the default data folder.',
      );
    const namedClaim = await Promise.all(
      named.map((a) => lockMatches(accountPaths(c, a).desktop, app, false)),
    );
    if (namedClaim.some(Boolean))
      return blocked(
        'A named ' + appNameHere + ' data directory still claims the default-looking window.',
      );
    ordinary.push({ app, defaultIdentity });
  }
  if (ordinary.length > 1)
    return blocked('Multiple ' + appNameHere + ' windows could use the default profile.');
  if (ordinary.length === 1) return { kind: 'focus', binary, ...ordinary[0] };
  return unsafeDefault ?? { kind: 'launch', otherInstances: count > 0 };
}

export async function desktopPlans(
  c: Context,
  tool: Tool,
  accounts: Account[],
  target?: string,
): Promise<Map<string, DesktopPlan>> {
  const group = accounts.filter((a) => a.tool === tool),
    plans = new Map<string, DesktopPlan>();
  if (!group.length) return plans;
  const fail = (reason: string) => {
    for (const a of group) plans.set(a.name, { kind: 'blocked', reason });
    return plans;
  };
  try {
    const result = await c.runner.spawn(script(tool), options(c));
    if (result.stdout.trim() === 'missing')
      return fail(appName[tool] + ' is not installed for this Mac user. Install it, then refresh.');
    if (result.code !== 0)
      return fail(
        'macOS could not identify ' + appName[tool] + '. Open the app once, then refresh.',
      );
    const { binary, count, instances } = survey.parse(JSON.parse(result.stdout));
    const candidates = await ownedDesktopPids(
      c,
      instances.map((app) => app.pid),
    );
    const selectors = new Map<number, DesktopSelectors>();
    let proofFailure: string | undefined;
    for (const app of instances) {
      if (!candidates.has(app.pid)) {
        proofFailure ??=
          'macOS could not verify that a running ' +
          appName[tool] +
          ' window belongs to this user.';
        continue;
      }
      if (!(await matchesAppExecutable(c, binary, app.pid))) {
        proofFailure ??=
          'The executable of a running ' +
          appName[tool] +
          ' window could not be matched to the installed app.';
        continue;
      }
      const parsed = c.runner.desktopSelectors?.(app.pid);
      if (parsed) selectors.set(app.pid, parsed);
      else
        proofFailure ??=
          'macOS could not read the profile selectors of a running ' + appName[tool] + ' window.';
    }
    const named = group.filter((a) => a.name !== 'main');
    if (target !== 'main') {
      for (const a of named) {
        if (target && target !== a.name) continue;
        const issue = await profileIssue(c, a);
        plans.set(
          a.name,
          issue
            ? { kind: 'blocked', reason: issue }
            : await namedPlan(c, binary, count, instances, selectors, accountPaths(c, a).desktop),
        );
      }
    }
    if (target && target !== 'main') return plans;
    const main = group.find((a) => a.name === 'main');
    if (!main) return plans;
    const issue = await profileIssue(c, main);
    plans.set(
      'main',
      issue
        ? { kind: 'blocked', reason: issue }
        : await defaultPlan(c, tool, binary, count, instances, selectors, named, proofFailure),
    );
    return plans;
  } catch {
    c.signal.throwIfAborted();
    return fail(
      'macOS could not verify ' +
        appName[tool] +
        ' or its account windows. Check the app and refresh.',
    );
  }
}
export async function activateDesktop(
  c: Context,
  tool: Tool,
  plan: Extract<DesktopPlan, { kind: 'focus' }>,
) {
  const { app, binary, directory } = plan;
  if (directory) {
    const owned = await ownedDesktopPids(c, [app.pid]);
    if (!owned.has(app.pid) || !scopedDirectory(await appSelectors(c, binary, app.pid), directory))
      throw new Error('The selected desktop profile changed. Refresh, then try again.');
  } else {
    const current = (await desktopPlans(c, tool, (await readConfig(c)).accounts, 'main')).get(
      'main',
    );
    if (current?.kind === 'blocked') throw new Error(current.reason);
    if (
      current?.kind !== 'focus' ||
      current.binary !== binary ||
      current.app.pid !== app.pid ||
      current.app.start !== app.start ||
      current.defaultIdentity !== plan.defaultIdentity
    )
      throw new Error(
        'The default window changed before it could be focused. Refresh, then try again.',
      );
  }
  const result = await c.runner.spawn(
    [...script(tool), String(app.pid), String(app.start), binary],
    options(c),
  );
  if (result.code !== 0 || result.stdout.trim() !== 'activated')
    throw new Error('The desktop instance changed or refused activation. Refresh, then try again.');
}
