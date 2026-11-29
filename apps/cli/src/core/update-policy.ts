import { editConfig, readConfig } from '../accounts/config.ts';
import type { Context } from './context.ts';

export async function automaticUpdates(context: Context): Promise<boolean> {
  return (await readConfig(context)).updates?.automatic ?? true;
}

export async function setAutomaticUpdates(context: Context, automatic: boolean): Promise<void> {
  await editConfig(context, (config) => {
    config.updates = { ...config.updates, automatic };
  });
}

export async function defaultPreviewUpdates(context: Context): Promise<void> {
  await editConfig(context, (config) => {
    if (config.updates?.automatic === undefined)
      config.updates = { ...config.updates, automatic: false };
  });
}
