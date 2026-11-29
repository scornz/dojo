import { join } from 'node:path';
import type { Context } from '../core/context.ts';

export const claudeConfigDirectory = (context: Pick<Context, 'paths' | 'env'>): string =>
  context.env.CLAUDE_CONFIG_DIR || join(context.paths.home, '.claude');
