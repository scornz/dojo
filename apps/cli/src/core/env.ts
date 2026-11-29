import { homedir } from 'node:os';
import { join } from 'node:path';

declare const DOJO_VERSION: string | undefined;
declare const DOJO_RELEASE_STAGE: 'stable' | 'prerelease' | undefined;
export const releaseStage =
  typeof DOJO_RELEASE_STAGE === 'undefined' ? 'prerelease' : DOJO_RELEASE_STAGE;

declare const DOJO_BUILD_REVISION: string | null | undefined;
declare const DOJO_PREVIEW_BUILD: boolean | undefined;

export const isPreviewBuild = typeof DOJO_PREVIEW_BUILD !== 'undefined' && DOJO_PREVIEW_BUILD;

export const buildRevision =
  typeof DOJO_BUILD_REVISION === 'string' ? DOJO_BUILD_REVISION : undefined;

export const version = typeof DOJO_VERSION === 'undefined' ? '0.0.0-dev' : DOJO_VERSION;
export const platformTargets = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'] as const;
export type PlatformTarget = (typeof platformTargets)[number];

export interface DojoPaths {
  home: string;
  config: string;
  bin: string;
  executable: string;
  updateStamp: string;
  updateLock: string;
}

export function pathsFor(home = homedir()): DojoPaths {
  const config = join(home, '.dojo');
  const bin = join(home, '.local', 'bin');
  return {
    home,
    config,
    bin,
    executable: join(bin, 'dojo'),
    updateStamp: join(config, 'release-state.json'),
    updateLock: join(config, 'update.lock'),
  };
}

export function platformTarget(platform = process.platform, arch = process.arch): PlatformTarget {
  const target = `${platform}-${arch}`;
  if (platformTargets.includes(target as PlatformTarget)) return target as PlatformTarget;
  throw new Error(`Dojo supports macOS and Linux on arm64 and x64; received ${target}.`);
}
