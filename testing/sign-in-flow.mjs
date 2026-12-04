import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DashboardController } from '../apps/cli/src/tui/controller.ts';
import { runSignIn } from '../apps/cli/src/tui/sign-in.ts';

const home = mkdtempSync(join(tmpdir(), 'dojo-sign-in-'));
try {
  // Stands in for dojo add claude: Claude's link and prompt, a pasted code, a pause while Claude
  // finishes, then dojo's answer.
  const link = 'https://claude.ai/oauth/authorize?z-SyntheticPkceChallengeForDojoTestsOnly00000';
  const answer = { tool: 'claude', name: 'account-2', email: 'new@example.invalid' };
  const script = [
    `printf '%s\\n' '${link}'`,
    `printf 'Paste code here if prompted > '`,
    'read code',
    'sleep 0.3',
    `printf 'Login successful.\\n'`,
    `printf '%s\\n' '${JSON.stringify({ ...answer, remoteControl: false })}'`,
  ].join('; ');
  const prompts = [];
  let controls;
  const signedIn = await runSignIn(
    { paths: { home }, env: { PATH: process.env.PATH }, signal: new AbortController().signal },
    'claude',
    ['sh', '-c', script],
    {
      ready: (c) => (controls = c),
      update: (prompt) => {
        prompts.push(prompt);
        if (prompt.canPaste) queueMicrotask(() => controls.send('SYNTHETIC_CODE'));
      },
    },
  );
  const asked = prompts.findIndex((p) => p.canPaste);
  assert.equal(
    prompts[asked].message,
    'Finish in your browser. If it shows a code, paste it here.',
  );
  assert.ok(prompts[asked].canOpen);
  assert.deepEqual(
    prompts.slice(asked + 1).map((p) => [p.message, p.canOpen, p.canPaste]),
    [
      ['Signing in…', false, false],
      ['Verifying this account…', false, false],
    ],
  );
  assert.deepEqual(signedIn, { name: 'account-2', email: answer.email, remoteControl: false });
  console.log('PASS a pasted sign-in code says Signing in and drops the browser link');

  const executed = [];
  const checks = [];
  const noop = () => {};
  const review = {
    folder: '/home/me/code/web',
    primary: '/home/me',
    change: true,
    remoteControl: false,
    expectedProjects: 'a'.repeat(64),
  };
  const dashboard = () => {
    const c = new DashboardController(
      {
        paint: noop,
        refresh: noop,
        saveTheme: noop,
        saveReducedMotion: noop,
        loadSessions: noop,
        quit: noop,
        execute: (action) => executed.push(action),
        checkRcFolder: async (input) => (checks.push(input), review),
      },
      false,
      '/unused',
    );
    c.data = { schema: 1, accounts: [], hosts: [{ host: 'laptop', state: 'connecting' }] };
    return c;
  };
  const added = (remoteControl) => ({
    kind: 'add-account',
    tool: 'claude',
    account: 'account-2',
    email: answer.email,
    remoteControl,
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  const c = dashboard();
  c.actionSucceeded(added(false));
  let modal = c.model().modal;
  assert.equal(modal.title, 'Enable Remote Control');
  assert.match(modal.description, /^Claude new@example\.invalid on this machine\./);
  assert.deepEqual(
    modal.fields.map((f) => [f.label, f.value]),
    [['Folder', '~']],
  );
  assert.deepEqual(
    modal.actions.map((a) => a.label),
    ['Not now', 'Enable Remote Control'],
  );
  assert.equal(c.model().focus, 'field:folder');
  c.input({ key: 'enter' });
  assert.deepEqual(executed.pop(), { kind: 'enable-rc', account: 'account-2', host: undefined });
  console.log('PASS a Claude sign-in goes straight to Remote Control, serving the home folder');

  const pick = dashboard();
  pick.actionSucceeded(added(false));
  pick.model();
  pick.input({ key: 'backspace' });
  pick.input({ text: '~/code/web', paste: true });
  pick.input({ key: 'enter' });
  await settle();
  assert.deepEqual(checks, [
    { account: 'account-2', host: undefined, folder: '~/code/web', action: 'set-primary' },
  ]);
  assert.deepEqual(executed, []);
  modal = pick.model().modal;
  assert.equal(modal.fields[0].value, review.folder);
  assert.match(modal.description, /This is the exact folder to trust\.$/);
  pick.input({ key: 'enter' });
  assert.deepEqual(executed.pop(), {
    kind: 'set-rc-primary',
    account: 'account-2',
    host: undefined,
    folder: review.folder,
    expectedProjects: review.expectedProjects,
  });
  console.log('PASS the Remote Control step can serve another folder, shown exactly before trust');

  for (const remoteControl of [true, undefined]) {
    const done = dashboard();
    done.actionSucceeded(added(remoteControl));
    assert.equal(done.model().modal, undefined);
  }
  console.log('PASS no Remote Control step when it is on or the host does not report it');
} finally {
  rmSync(home, { recursive: true, force: true });
}
