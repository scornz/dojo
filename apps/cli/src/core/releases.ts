import { join } from 'node:path';
import { z } from 'zod';
import type { Context } from './context.ts';

export const defaultReleaseRepository = 'kzn-code/dojo-next';

export function releaseRepository(context: Pick<Context, 'env'>): string {
  const repository = context.env.DOJO_NEXT_RELEASE_REPOSITORY ?? defaultReleaseRepository;
  if (
    repository.toLowerCase() === 'kzn-code/dojo' ||
    !/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(repository)
  )
    throw new Error('DOJO_NEXT_RELEASE_REPOSITORY must be a GitHub owner/repository.');
  return repository;
}

const tagSchema = z.string().regex(/^v\d+\.\d+\.\d+$/);
const githubRelease = z.object({
  tagName: tagSchema,
  isDraft: z.literal(false),
  isPrerelease: z.boolean(),
});
const publicRelease = z.object({
  tag_name: tagSchema,
  draft: z.literal(false),
  prerelease: z.boolean(),
});

export interface Release {
  repository: string;
  tagName: string;
  stage: 'prerelease' | 'stable';
  transport: 'gh' | 'https';
}

async function tryGitHub(
  context: Context,
  argv: string[],
  timeoutMs: number,
  deadline: AbortSignal,
) {
  // Reserve part of the caller's deadline for HTTPS on public repositories.
  const fallbackMs = Math.min(30_000, Math.floor(timeoutMs / 2));
  const privateTimeout = AbortSignal.timeout(Math.max(1, Math.min(60_000, timeoutMs - fallbackMs)));
  try {
    const result = await context.runner.spawn(['gh', ...argv], {
      env: { ...context.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' },
      signal: AbortSignal.any([deadline, privateTimeout]),
    });
    return result.code === 0 ? result : undefined;
  } catch (error) {
    deadline.throwIfAborted();
    if (!privateTimeout.aborted && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

export async function findRelease(
  context: Context,
  tag: string | undefined,
  timeoutMs: number,
): Promise<Release> {
  if (tag) tagSchema.parse(tag);
  const repository = releaseRepository(context);
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(timeoutMs)]);
  const result = await tryGitHub(
    context,
    [
      'release',
      'view',
      ...(tag ? [tag] : []),
      '--repo',
      repository,
      '--json',
      'tagName,isDraft,isPrerelease',
    ],
    timeoutMs,
    signal,
  );
  if (result) {
    const { tagName, isPrerelease } = githubRelease.parse(JSON.parse(result.stdout));
    if (isPrerelease && !tag)
      throw new Error('An unpinned automatic update requires a stable release.');
    return { repository, tagName, stage: isPrerelease ? 'prerelease' : 'stable', transport: 'gh' };
  }
  const response = await context.runner.spawn(
    [
      'curl',
      '--proto',
      '=https',
      '--proto-redir',
      '=https',
      '--location',
      '--max-redirs',
      '5',
      '--fail',
      '--silent',
      '--max-filesize',
      '2097152',
      `https://api.github.com/repos/${repository}/releases/${tag ? 'tags/' + tag : 'latest'}`,
    ],
    { env: context.env, signal },
  );
  if (response.code !== 0)
    throw new Error(
      `No accessible ${tag ?? 'latest'} release in ${repository}. For a private repository, sign in with gh.`,
    );
  const { tag_name: tagName, prerelease } = publicRelease.parse(JSON.parse(response.stdout));
  if (prerelease && !tag)
    throw new Error('An unpinned automatic update requires a stable release.');
  return { repository, tagName, stage: prerelease ? 'prerelease' : 'stable', transport: 'https' };
}

export async function downloadReleaseAsset(
  context: Context,
  release: Release,
  name: string,
  directory: string,
  timeoutMs: number,
): Promise<string> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error('Invalid release asset name.');
  const { repository, tagName, transport } = release;
  const destination = join(directory, name);
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(timeoutMs)]);
  if (
    transport === 'gh' &&
    (await tryGitHub(
      context,
      ['release', 'download', tagName, '--repo', repository, '--pattern', name, '--dir', directory],
      timeoutMs,
      signal,
    ))
  )
    return destination;
  const result = await context.runner.spawn(
    [
      'curl',
      '--proto',
      '=https',
      '--proto-redir',
      '=https',
      '--fail',
      '--silent',
      '--show-error',
      '--location',
      '--max-redirs',
      '5',
      '--output',
      destination,
      `https://github.com/${repository}/releases/download/${tagName}/${name}`,
    ],
    { env: context.env, signal },
  );
  if (result.code !== 0) throw new Error(`Could not download ${name} from ${tagName}.`);
  return destination;
}
