import {
  diagnosticText,
  onHost,
  relayDiagnostic,
  sessionDiagnostic,
} from '../daemon/diagnostics.ts';
import { placements, type Machine, type Placement, type SessionLoad } from './presentation.ts';

export type Problem = {
  source: string;
  message: string;
  tone: 'warn' | 'bad';
  host?: Machine;
  entry?: Placement;
};

export function dashboardProblems(
  hosts: Machine[],
  sessions: ReadonlyMap<string | undefined, SessionLoad>,
  action?: Problem,
): Problem[] {
  const result = new Map<string, Problem>();
  const add = (problem: Problem) => {
    const text = diagnosticText(problem.message);
    if (!text) return;
    const key = JSON.stringify([
      problem.host?.alias,
      problem.entry?.account?.tool,
      problem.entry?.account?.name,
      text,
    ]);
    result.set(key, { ...problem, message: onHost(text, problem.host?.alias) });
  };
  if (action) add(action);
  for (const host of hosts) {
    if (host.error) add({ tone: 'bad', source: 'SSH', message: host.error, host });
    else if (host.status?.daemon === null && (host.alias || host.status.accounts.length))
      add({ tone: 'warn', source: 'Daemon', message: 'Dojo daemon is offline.', host });
    for (const entry of placements([host])) {
      const { account: a } = entry;
      const note = (source: string, message: string, tone: Problem['tone'] = 'warn') =>
        add({ source, message, tone, host, entry });
      if (a.warning) note('Sign-in', a.warning);
      else if (a.auth === 'identity_mismatch')
        note(
          'Sign-in',
          'The active profile differs from the registered account. Sign in again.',
          'bad',
        );
      else if (a.auth === 'signed_out') note('Sign-in', 'Sign in to this account.');
      const failedProjects =
        host.status?.daemon && a.tool === 'claude'
          ? (a.rcProjects?.filter((project) => project.state === 'unavailable') ?? [])
          : [];
      for (const project of failedProjects)
        note(
          'Remote Control project',
          project.folder + ' · ' + (project.message ?? 'The project server is unavailable.'),
          'bad',
        );
      for (const project of a.rcProjects ?? [])
        if (host.status?.daemon && project.warning) note('Remote Control project', project.warning);
      if (a.server.state === 'unavailable' && !failedProjects.some((project) => project.primary))
        note('App-server', a.server.message ?? 'The account server is unavailable.', 'bad');
      if (a.server.relay === 'unavailable') {
        const message = relayDiagnostic(a.server);
        if (message) note('Relay', message);
      }
      if (
        a.server.restartHint &&
        a.server.providerVersion &&
        a.server.installedVersion &&
        a.server.providerVersion !== a.server.installedVersion
      )
        note('Codex runtime', a.server.restartHint);
      const session =
        sessionDiagnostic(a) ??
        sessions
          .get(host.alias)
          ?.report?.unavailable.find((row) => row.tool === a.tool && row.account === a.name)
          ?.reason;
      if (session) note('Sessions', session);
    }
  }
  return [...result.values()].sort((a, b) => Number(b.tone === 'bad') - Number(a.tone === 'bad'));
}
