import {
  changeInProgress,
  signInIssues,
  sshSignInIssue,
  type SignInIssue,
} from '../accounts/sign-in-errors.ts';
import { stripVTControlCharacters } from 'node:util';
import type { Tool } from '../accounts/config.ts';
import type { Context } from '../core/context.ts';

interface Terminal {
  localFlags: number;
  write(data: string): number;
  close(): void;
}
interface NativeChild {
  terminal: Terminal;
  exited: Promise<number>;
  kill(signal: NodeJS.Signals): void;
}
declare const Bun: {
  spawn(
    argv: string[],
    options: {
      cwd: string;
      env: NodeJS.ProcessEnv;
      terminal: { cols: number; rows: number; data: (term: Terminal, data: Uint8Array) => void };
    },
  ): NativeChild;
};

export interface SignInPrompt {
  message: string;
  canOpen: boolean;
  canPaste: boolean;
  deviceCode?: string;
  nativeHelp?: boolean;
}
export interface SignInControls {
  open: () => Promise<void>;
  copy: () => Promise<'copied' | 'requested'>;
  send: (value: string) => void;
  cancel: () => void;
}
// What dojo reports once it has signed an account in.
export interface SignedIn {
  name: string;
  email?: string;
  remoteControl?: boolean;
}
export interface SignInEvents {
  update: (prompt: SignInPrompt) => void;
  ready: (controls: SignInControls) => void;
}

function trustedUrl(tool: Tool, raw: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return;
  if (tool === 'codex')
    return url.href === 'https://auth.openai.com/codex/device' ? url : undefined;
  if (
    !['claude.ai', 'claude.com', 'platform.claude.com', 'console.anthropic.com'].includes(
      url.hostname,
    ) ||
    !['/oauth/authorize', '/cai/oauth/authorize'].includes(url.pathname)
  )
    return;
  // Claude Code 2.1 packs the client, scopes and PKCE challenge into one key:
  // claude.ai/oauth/authorize?<packed>.
  const [packed = ''] = url.searchParams.keys();
  const short =
    url.hostname === 'claude.ai' &&
    url.pathname === '/oauth/authorize' &&
    /^[\w-]{44,64}$/.test(packed) &&
    !url.searchParams.get(packed);
  const clients = url.searchParams.getAll('client_id');
  if (
    short
      ? clients.length
      : clients.length !== 1 || clients[0] !== '9d1c250a-e61b-44d9-88ed-5944d1962f5e'
  )
    return;
  if (
    [...url.searchParams.keys()].some(
      (key) => /redirect|return_to|continue_url/i.test(key) && key !== 'redirect_uri',
    )
  )
    return;
  const redirects = url.searchParams.getAll('redirect_uri');
  if (redirects.length > 1) return;
  if (redirects.length) {
    let callback: URL;
    try {
      callback = new URL(redirects[0]);
    } catch {
      return;
    }
    const hosted =
      callback.protocol === 'https:' &&
      !callback.port &&
      ['platform.claude.com', 'console.anthropic.com', 'claude.ai'].includes(callback.hostname) &&
      callback.pathname === '/oauth/code/callback';
    const loopback =
      callback.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(callback.hostname) &&
      callback.pathname === '/callback';
    if (
      (!hosted && !loopback) ||
      callback.username ||
      callback.password ||
      callback.search ||
      callback.hash
    )
      return;
  }
  return url;
}

export async function runSignIn(
  context: Context,
  tool: Tool,
  argv: string[],
  events: SignInEvents,
  remote?: { host: string; marker: string; command: string },
): Promise<SignedIn | undefined> {
  context.signal.throwIfAborted();
  const name = tool === 'codex' ? 'Codex' : 'Claude';
  let url: URL | undefined,
    deviceCode: string | undefined,
    waitingForCode = false,
    pastePrompt = false,
    submitted = false,
    providerDone = false,
    busy = false;
  let last = '',
    pending = '',
    cancelled = false,
    timedOut = false;
  const decoder = new TextDecoder();
  let closed = false,
    slow = false;
  let issue: string | undefined;
  let connected = !remote;
  let signedIn: SignedIn | undefined;
  let transportIssue: SignInIssue | undefined;
  let connectTimer: ReturnType<typeof setTimeout> | undefined;
  const recovery = () =>
    remote
      ? ' In Terminal: ssh ' +
        remote.host +
        ', then "$HOME/.local/bin/dojo" ' +
        (providerDone ? 'status' : remote.command) +
        '.'
      : '';
  const publish = () => {
    const canPaste = tool === 'claude' && !!url && pastePrompt && !submitted && !providerDone;
    const message = !connected
      ? 'Connecting to ' + remote!.host + '…'
      : providerDone
        ? 'Verifying this account…'
        : submitted
          ? 'Signing in…'
          : tool === 'codex' && url
            ? 'Enter this code at auth.openai.com/codex/device. Only continue if you started this sign-in.'
            : canPaste
              ? 'Finish in your browser. If it shows a code, paste it here.'
              : url
                ? 'Continue in your browser, then return here.'
                : 'Waiting for ' + name + ' sign-in…';
    const canOpen = !!url && !providerDone && !submitted;
    const nativeHelp = slow && connected && !providerDone && !url && !canPaste;
    const key = [message, canOpen, deviceCode, canPaste, nativeHelp].join('|');
    if (key !== last) {
      last = key;
      events.update({ message, canOpen, canPaste, deviceCode, nativeHelp });
    }
  };
  function observe(text: string, complete: boolean) {
    const line = stripVTControlCharacters(text).trim();
    if (remote && !connected) {
      // A proxy, host banner or login shell owns every byte before this challenge comes back.
      if (complete && line === remote.marker + ':ready') {
        connected = true;
        transportIssue = undefined;
        clearTimeout(connectTimer);
        publish();
      } else if (complete) {
        if (line === remote.marker + ':missing') transportIssue = 'peerMissing';
        else if (line === remote.marker + ':incompatible') transportIssue = 'incompatible';
        else if (line === remote.marker + ':tty') transportIssue = 'tty';
        else transportIssue ??= sshSignInIssue(line);
      }
      return;
    }
    // Dojo answers with JSON naming the account it signed in.
    if (complete && line.startsWith('{')) {
      try {
        const answer = JSON.parse(line);
        if (typeof answer?.name === 'string')
          signedIn = {
            name: answer.name,
            email: typeof answer.email === 'string' ? answer.email : undefined,
            remoteControl:
              typeof answer.remoteControl === 'boolean' ? answer.remoteControl : undefined,
          };
      } catch {}
      return;
    }
    if (line.startsWith('dojo: ')) {
      const fixed = Object.values(signInIssues).find((value) => line.slice(6) === value);
      if (fixed) issue = fixed;
      else if (line.slice(6) === changeInProgress()) busy = true;
      else if (
        /^dojo: (?:The provider sign-in did not complete|Provider sign-in did not complete)/.test(
          line,
        )
      )
        issue ??= name + ' closed its sign-in before Dojo could verify the account.';
      else if (/^dojo: Run this sign-in in an interactive terminal\./.test(line))
        issue = signInIssues.tty;
      else if (/^dojo: Claude could not report its login status\./.test(line))
        issue = signInIssues.claudeStatus;
      else if (/^dojo: spawn (?:claude|codex) ENOENT$/.test(line))
        issue = tool === 'claude' ? signInIssues.claudeMissing : signInIssues.codexMissing;
    }
    if (
      /(?:unknown|unrecognized|unexpected) (?:option|argument)[^\n]*--email/i.test(line) &&
      tool === 'claude'
    )
      issue = 'This host’s sign-in command rejected the email option. Update Dojo on that host.';
    if (
      /(?:unknown|unrecognized|unexpected) (?:option|argument)[^\n]*--device-auth/i.test(line) &&
      tool === 'codex'
    )
      issue = signInIssues.codexDevice;
    if (
      complete &&
      tool === 'claude' &&
      /(?:unknown|unrecognized|unsupported) command\s+['"]?(?:auth|login)\b/i.test(line)
    )
      issue = signInIssues.claudeLogin;
    // Dojo's own answer on which account was signed in, and what it did about it.
    if (
      /^dojo: (?:You signed in as |\S+@\S+ is already on this machine\.|No (?:Claude|Codex) account matches )/.test(
        line,
      )
    )
      issue = line.slice(6);
    if (
      /^(?:successfully logged in|logged in successfully|login successful|successfully signed in)(?:[.!]|$)/i.test(
        line,
      )
    ) {
      providerDone = true;
      url = undefined;
      deviceCode = undefined;
      pastePrompt = false;
      publish();
      return;
    }
    if (providerDone || submitted) return;
    if (complete) {
      for (const candidate of line.match(/https:\/\/[^\s<>\x00-\x1f]+/g) ?? []) {
        const trusted = trustedUrl(tool, candidate);
        if (trusted) url = trusted;
      }
      if (
        tool === 'codex' &&
        url &&
        waitingForCode &&
        /^[A-Z0-9]{3,6}(?:-[A-Z0-9]{3,6}){1,2}$/.test(line)
      ) {
        deviceCode = line;
        waitingForCode = false;
      }
      if (tool === 'codex' && /enter (?:this|the) one[- ]time code/i.test(line))
        waitingForCode = true;
    }
    if (
      tool === 'claude' &&
      /\b(?:paste|enter) (?:the |your )?(?:authorization |authentication |one-time )?code (?:here|below|from|to continue)/i.test(
        line,
      )
    )
      pastePrompt = true;
    publish();
  }
  let child: NativeChild;
  try {
    child = Bun.spawn(argv, {
      cwd: context.paths.home,
      env: { ...context.env, DOJO_NO_UPDATE: '1', NO_COLOR: '1', TERM: 'dumb' },
      terminal: {
        cols: 2048,
        rows: 24,
        data(_term, chunk) {
          if (closed) return;
          const lines = (pending + decoder.decode(chunk, { stream: true })).split(/[\r\n]/);
          pending = (lines.pop() ?? '').slice(-8192);
          for (const line of lines) observe(line, true);
          if (pending) observe(pending, false);
        },
      },
    });
  } catch {
    context.signal.throwIfAborted();
    throw new Error(
      remote
        ? 'The local SSH client could not start.' + recovery()
        : 'Dojo could not open a terminal for provider sign-in.',
    );
  }
  let force: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    child.kill('SIGTERM');
    force = setTimeout(() => child.kill('SIGKILL'), 2000);
  };
  if (remote && !connected) {
    connectTimer = setTimeout(() => {
      if (!connected && !cancelled) {
        transportIssue ??= 'timeout';
        cancel();
      }
    }, 20_000);
  }
  const delayed = setTimeout(() => {
    slow = true;
    if (!closed && !cancelled) publish();
  }, 8000);
  const timeout = setTimeout(() => {
    timedOut = true;
    cancel();
  }, 11 * 60_000);
  context.signal.addEventListener('abort', cancel, { once: true });
  if (context.signal.aborted) cancel();
  try {
    events.ready({
      cancel,
      open: async () => {
        if (!url || providerDone || cancelled)
          throw new Error('The provider has no active browser link.');
        const result = await context.runner.spawn(
          [process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open', url.href],
          { env: context.env, signal: context.signal, stdio: 'ignore', timeoutMs: 10_000 },
        );
        if (result.code !== 0)
          throw new Error(
            'This terminal could not open a browser. Use the provider on a browser-capable terminal.',
          );
      },
      copy: async () => {
        // Only a deliberately selected provider-issued link or device code can reach the clipboard.
        const value = tool === 'codex' ? deviceCode : url?.href;
        if (!value || providerDone || cancelled)
          throw new Error('No active provider item to copy.');
        if (process.platform === 'darwin') {
          const copy = await context.runner.spawn(['/usr/bin/pbcopy'], {
            env: context.env,
            stdin: value,
            timeoutMs: 3000,
            signal: context.signal,
          });
          if (copy.code !== 0) throw new Error('Clipboard unavailable.');
          return 'copied';
        }
        if (!process.stdout.isTTY) throw new Error('Clipboard unavailable.');
        process.stdout.write('\x1b]52;c;' + Buffer.from(value).toString('base64') + '\x07');
        return 'requested';
      },
      send: (value) => {
        if (
          tool !== 'claude' ||
          !url ||
          !pastePrompt ||
          submitted ||
          providerDone ||
          cancelled ||
          !value ||
          value.length > 2048 ||
          /[^\x21-\x7e]/.test(value)
        )
          throw new Error('Paste a single return code from the provider.');
        submitted = true;
        // Without echo no newline ends the prompt line, so the provider's next line starts fresh.
        pending = '';
        // Keep canonical input semantics without echoing private return codes back into the PTY.
        child.terminal.localFlags &= ~8;
        child.terminal.write(value + '\r');
        publish();
      },
    });
    publish();
    const code = await child.exited;
    if (remote && !connected && !transportIssue)
      transportIssue = sshSignInIssue(stripVTControlCharacters(pending));
    if (timedOut) throw new Error('The sign-in window expired.');
    if (context.signal.aborted || (cancelled && !transportIssue))
      throw new Error('Sign-in canceled.');
    if (remote && !connected)
      throw new Error(signInIssues[transportIssue ?? 'transport'] + recovery());
    if (code === 255 && remote) throw new Error(signInIssues.disconnected + recovery());
    if (code !== 0 && busy) throw new Error(changeInProgress(remote?.host));
    if (code !== 0)
      throw new Error(
        (issue ??
          (providerDone
            ? 'The provider signed in, but Dojo could not verify or activate this account. Refresh its status.'
            : name + ' exited before Dojo could verify this sign-in.')) + recovery(),
      );
    return signedIn;
  } finally {
    clearTimeout(connectTimer);
    clearTimeout(delayed);
    clearTimeout(timeout);
    clearTimeout(force);
    context.signal.removeEventListener('abort', cancel);
    closed = true;
    child.terminal.close();
    url = undefined;
    deviceCode = undefined;
    pending = '';
    last = '';
  }
}
