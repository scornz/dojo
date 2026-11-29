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

// dojo-next preview installs turned automatic updates off unless the user chose. Undo that when
// Dojo replaces dojo-next.
export async function forgetPreviewUpdates(context: Context): Promise<void> {
  await editConfig(context, (config) => {
    if (config.updates?.automatic === false) delete config.updates.automatic;
  });
}
