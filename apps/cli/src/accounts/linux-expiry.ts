import { constants } from 'node:fs';
import { lstat, open, readlink, realpath, type FileHandle } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import type { Context } from '../core/context.ts';
import { accountPaths, type Account } from './config.ts';

type Timing = { accessExpiresAt?: number; refreshExpiresAt?: number };
const keys = ['claudeAiOauth', 'expiresAt', 'refreshTokenExpiresAt'];
const limit = 128 * 1024;

// Drop every opaque string before allocating JSON text. Only these literal schema names survive.
async function project(file: FileHandle): Promise<Timing> {
  const chunk = Buffer.alloc(256);
  const syntax = Buffer.from('{}[],:0123456789-+.eEtruefalsn \t\n\r');
  let json = '',
    quoted = false,
    escaped = false,
    unicodeDigits = 0,
    length = 0,
    consumed = 0;
  let candidates: string[] = [];
  try {
    for (;;) {
      const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      consumed += bytesRead;
      if (consumed > limit) return {};
      for (let i = 0; i < bytesRead; i++) {
        const b = chunk[i];
        if (quoted) {
          if (unicodeDigits) {
            if (!((b >= 48 && b <= 57) || (b >= 65 && b <= 70) || (b >= 97 && b <= 102))) return {};
            unicodeDigits--;
            continue;
          }
          if (escaped) {
            escaped = false;
            if (b === 117) unicodeDigits = 4;
            else if (![34, 47, 92, 98, 102, 110, 114, 116].includes(b)) return {};
            continue;
          }
          if (b === 92) {
            candidates = [];
            escaped = true;
            continue;
          }
          if (b === 34) {
            json += JSON.stringify(candidates.find((key) => key.length === length) ?? '');
            quoted = false;
            continue;
          }
          if (b < 32) return {};
          if (candidates.length)
            candidates = candidates.filter((key) => key.charCodeAt(length) === b);
          length++;
        } else if (b === 34) {
          quoted = true;
          length = 0;
          candidates = keys;
        } else {
          if (!syntax.includes(b)) return {};
          json += String.fromCharCode(b);
        }
      }
    }
    if (quoted || escaped || unicodeDigits) return {};
    const oauth = JSON.parse(json)?.claudeAiOauth;
    const timestamp = (value: unknown) =>
      typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 8.64e15
        ? value < 1e11
          ? value * 1000
          : value
        : undefined;
    return {
      accessExpiresAt: timestamp(oauth?.expiresAt),
      refreshExpiresAt: timestamp(oauth?.refreshTokenExpiresAt),
    };
  } finally {
    chunk.fill(0);
  }
}
export async function linuxExpiry(context: Context, account: Account): Promise<Timing> {
  if (process.platform !== 'linux' || account.tool !== 'claude') return {};
  const { config } = accountPaths(context, account),
    home = context.paths.home,
    uid = process.getuid?.();
  const path = join(config, '.credentials.json');
  let file: FileHandle | undefined;
  try {
    if (
      uid === undefined ||
      relative(home, config).startsWith('..') ||
      (await realpath(config)) !== config
    )
      return {};
    for (let dir = config; ; dir = dirname(dir)) {
      const s = await lstat(dir);
      if (!s.isDirectory() || s.uid !== uid || s.mode & 0o022) return {};
      if (dir === home) break;
      if (dir === dirname(dir)) return {};
    }
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = await file.stat();
    if (
      !before.isFile() ||
      before.uid !== uid ||
      before.nlink !== 1 ||
      before.mode & 0o022 ||
      before.size > limit ||
      (await readlink('/proc/self/fd/' + file.fd)) !== path
    )
      return {};
    const timing = await project(file);
    const after = await file.stat();
    return after.nlink === 1 && before.mtimeMs === after.mtimeMs && before.size === after.size
      ? timing
      : {};
  } catch {
    context.signal.throwIfAborted();
    return {};
  } finally {
    await file?.close();
  }
}
