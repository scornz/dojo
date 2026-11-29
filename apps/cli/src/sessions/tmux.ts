import { setTimeout as pause } from 'node:timers/promises';
export function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}
import type { Context } from '../core/context.ts';
import type { RunResult } from '../core/runner.ts';

export const tmuxTargetFormat = '#{session_name}:#{window_id}.#{pane_id}';
export const tmuxSocketVariable = 'DOJO_TMUX_SOCKET';
export const paneTailLines = 40;
const paneFormat = `${tmuxTargetFormat} #{window_id} #{pane_dead} #{pane_dead_status} #{window_name}`;

type TmuxContext = Pick<Context, 'runner' | 'env'>;

export interface TmuxPane {
  target: string;
  windowId: string;
  windowName: string;
  dead: boolean;
  exitStatus: number | null;
}

export interface NewWindowOptions {
  session: string;
  name: string;
  cwd: string;
  command: string;
}

export function tmuxEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, TMUX: undefined, TMUX_PANE: undefined };
}

export function tmuxArgv(env: NodeJS.ProcessEnv, args: readonly string[]): string[] {
  const socket = env[tmuxSocketVariable]?.trim();
  return ['tmux', ...(socket ? ['-L', socket] : []), ...args];
}

export function loginShellCommand(env: NodeJS.ProcessEnv, command: string): string {
  const shell = env.SHELL?.trim() || '/bin/sh';
  return `exec ${shellQuote(shell)} -lc ${shellQuote(command)}`;
}

export function claudeResumeCommand(binary: string, name: string, sessionId: string): string {
  return [binary, '--resume', sessionId, '--remote-control', name].map(shellQuote).join(' ');
}

export function windowIdOf(target: string): string | undefined {
  return /:(@\d+)\./.exec(target)?.[1];
}

export function sessionOf(target: string): string {
  const separator = target.indexOf(':');
  return separator > 0 ? target.slice(0, separator) : target;
}

export function attachArgv(env: NodeJS.ProcessEnv, target: string): string[] {
  return tmuxArgv(env, [env.TMUX ? 'switch-client' : 'attach-session', '-t', target]);
}

export function parsePanes(stdout: string): TmuxPane[] {
  const panes: TmuxPane[] = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const [target, windowId, dead, status, ...name] = line.split(' ');
    if (!windowIdOf(target ?? '') || !windowId) continue;
    panes.push({
      target,
      windowId,
      windowName: name.join(' '),
      dead: dead === '1',
      exitStatus: status && /^-?\d+$/.test(status) ? Number(status) : null,
    });
  }
  return panes;
}

export function trimTail(text: string, lines = paneTailLines): string[] {
  const all = text.split('\n').map((line) => line.trimEnd());
  while (all.length && !all[all.length - 1]) all.pop();
  return all.slice(-lines);
}

export class Tmux {
  constructor(
    private readonly context: TmuxContext,
    private readonly timeoutMs = 15_000,
  ) {}

  private async run(args: readonly string[]): Promise<RunResult> {
    try {
      return await this.context.runner.spawn(tmuxArgv(this.context.env, ['-u', ...args]), {
        env: tmuxEnvironment(this.context.env),
        timeoutMs: this.timeoutMs,
      });
    } catch (error) {
      return {
        code: 127,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async ok(args: readonly string[], what: string): Promise<RunResult> {
    const result = await this.run(args);
    if (result.code !== 0)
      throw new Error(`tmux ${what} failed: ${result.stderr.trim() || `exit ${result.code}`}`);
    return result;
  }

  async hasSession(session: string): Promise<boolean> {
    return (await this.run(['has-session', '-t', `=${session}`])).code === 0;
  }

  async ensureSession(session: string): Promise<boolean> {
    if (await this.hasSession(session)) return false;
    await this.ok(['new-session', '-d', '-s', session], `new-session ${session}`);
    return true;
  }

  async newWindow(options: NewWindowOptions): Promise<string> {
    const created = await this.ok(
      [
        'new-window',
        '-d',
        '-t',
        `=${options.session}:`,
        '-n',
        options.name,
        '-c',
        options.cwd,
        '-P',
        '-F',
        tmuxTargetFormat,
        options.command,
      ],
      `new-window ${options.name}`,
    );
    const target = created.stdout.trim().split('\n')[0]?.trim() ?? '';
    if (!windowIdOf(target)) throw new Error(`tmux new-window printed no window target: ${target}`);
    await this.ok(
      ['set-option', '-w', '-t', target, 'remain-on-exit', 'failed'],
      `set-option remain-on-exit ${target}`,
    );
    return target;
  }

  async panes(session: string): Promise<TmuxPane[]> {
    const result = await this.run(['list-panes', '-s', '-t', `=${session}:`, '-F', paneFormat]);
    return result.code === 0 ? parsePanes(result.stdout) : [];
  }

  async windowNames(session: string): Promise<string[]> {
    return [...new Set((await this.panes(session)).map((pane) => pane.windowName))];
  }

  async capturePane(target: string, lines = paneTailLines): Promise<string[] | null> {
    const result = await this.run(['capture-pane', '-p', '-J', '-t', target, '-S', `-${lines}`]);
    return result.code === 0 ? trimTail(result.stdout, lines) : null;
  }

  async resumePanes(session: string, id: string): Promise<string[]> {
    const format =
      tmuxTargetFormat +
      ' #{pane_dead} #{m:*DOJO_RESUME_SESSION_ID=' +
      id +
      '*,#{pane_start_command}}';
    const result = await this.run(['list-panes', '-s', '-t', '=' + session + ':', '-F', format]);
    if (result.code !== 0) {
      if (/can't find session|no server running|no such file or directory/i.test(result.stderr))
        return [];
      throw new Error('Could not inspect pending session panes.');
    }
    return result.stdout
      .trim()
      .split('\n')
      .flatMap((line) => {
        const [target, dead, matched] = line.split(' ');
        return matched === '1' && dead === '0' ? [target] : [];
      });
  }

  async panePid(target: string): Promise<number | undefined> {
    const result = await this.run(['display-message', '-p', '-t', target, '#{pane_pid}']);
    return result.code === 0 && /^\d+$/.test(result.stdout.trim())
      ? Number(result.stdout.trim())
      : undefined;
  }

  async closeDeadPane(target: string, sourcePid: number): Promise<boolean> {
    const pane = /\.(%\d+)$/.exec(target)?.[1];
    if (!pane) return false;
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const remaining = await this.run([
        'list-panes',
        '-s',
        '-t',
        '=' + sessionOf(target) + ':',
        '-F',
        paneFormat,
      ]);
      if (remaining.code !== 0)
        return /can't find session|no server running|no such file or directory/i.test(
          remaining.stderr,
        );
      const row = parsePanes(remaining.stdout).find((p) => p.target === target);
      if (!row) return true;
      if (row.dead) {
        // Tmux can reap the process after the OS reports exit. Only retire this verified dead pane.
        const condition = '#{&&:#{pane_dead},#{==:#{pane_pid},' + sourcePid + '}}';
        const result = await this.run([
          'if-shell',
          '-F',
          '-t',
          target,
          condition,
          'kill-pane -t ' + pane,
        ]);
        if (result.code !== 0) return false;
      }
      await pause(40);
    }
    return false;
  }

  attachArgv(target: string): string[] {
    return attachArgv(this.context.env, target);
  }
}
