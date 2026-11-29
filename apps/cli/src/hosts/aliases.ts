import { lstat, readFile, readdir } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import type { Context } from '../core/context.ts';

const alias = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const configName = /^(?:config|config[-_.][\w.-]+|[\w.-]+\.conf)$/i;
const maxFiles = 32;

export async function listSshAliases(context: Context): Promise<string[]> {
  const root = join(context.paths.home, '.ssh');
  const aliases = new Set<string>(),
    visited = new Set<string>();

  async function visit(path: string, depth: number): Promise<void> {
    if (depth > 3 || visited.size >= maxFiles || visited.has(path)) return;
    const parts = relative(root, path).split(sep);
    if (
      parts.includes('..') ||
      parts.some((p) => !p || p.startsWith('.')) ||
      !configName.test(basename(path))
    )
      return;
    visited.add(path);
    try {
      let parent = root;
      for (const part of parts.slice(0, -1)) {
        parent = join(parent, part);
        if (!(await lstat(parent)).isDirectory()) return;
      }
      const info = await lstat(path);
      if (!info.isFile() || info.size > 256 * 1024) return;
      let includesApply = true;
      for (const line of (await readFile(path, 'utf8')).split(/\r?\n/)) {
        const directive = /^\s*(host|include|match)(?:\s*=\s*|\s+)([^#]*)/i.exec(line);
        if (!directive) continue;
        const kind = directive[1].toLowerCase();
        const values =
          directive[2]
            .trim()
            .match(/"[^"]*"|'[^']*'|[^\s]+/g)
            ?.map((s) => s.replace(/^(["'])(.*)\1$/, '$2')) ?? [];
        if (kind === 'host') {
          for (const name of values) if (alias.test(name)) aliases.add(name);
          includesApply = values.length === 1 && values[0] === '*';
        } else if (kind === 'match')
          includesApply = values.length === 1 && values[0].toLowerCase() === 'all';
        else if (includesApply)
          for (const value of values) {
            const file = resolve(
              root,
              value.startsWith('~/') ? join(context.paths.home, value.slice(2)) : value,
            );
            const folder = dirname(file);
            if (relative(root, folder).split(sep).includes('..')) continue;
            if (!file.includes('*')) await visit(file, depth + 1);
            else if (basename(file) === '*.conf' && !folder.includes('*')) {
              const dirs = relative(root, folder).split(sep).filter(Boolean);
              let current = root,
                safe = true;
              for (const dir of dirs) {
                current = join(current, dir);
                if (!(await lstat(current).catch(() => undefined))?.isDirectory()) {
                  safe = false;
                  break;
                }
              }
              if (safe)
                for (const child of (await readdir(folder)).sort()) {
                  if (child.endsWith('.conf')) await visit(join(folder, child), depth + 1);
                }
            }
          }
      }
    } catch {
      /* Alias suggestions are optional; an alias may always be entered manually. */
    }
  }
  if ((await lstat(root).catch(() => undefined))?.isDirectory())
    await visit(join(root, 'config'), 0);
  return [...aliases].sort();
}
