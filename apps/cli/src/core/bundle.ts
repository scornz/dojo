import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, realpath, rm, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import type { Context } from './context.ts';
import { writeJson } from './files.ts';
import { manifestSchema, type Manifest } from './update.ts';

export async function readBundleManifest(path: string, version: string): Promise<Manifest> {
  const info = await stat(path);
  if (!info.isFile() || info.size > 64 * 1024) throw new Error('Invalid release manifest file.');
  const manifest = manifestSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  if (manifest.version !== version)
    throw new Error('Bundle version does not match Dojo ' + version + '.');
  return manifest;
}

export async function fileDigest(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export async function verifyBundleFile(
  path: string,
  asset: Manifest['assets']['linux-x64'],
): Promise<void> {
  const info = await stat(path);
  if (!info.isFile() || info.size !== asset.size)
    throw new Error('Bundle binary size verification failed.');
  if ((await fileDigest(path)) !== asset.sha256)
    throw new Error('Bundle binary SHA-256 verification failed.');
}

export interface LocalBundle {
  directory: string;
  manifest: Manifest;
  complete: boolean;
}

const receiptSchema = z.object({
  directory: z.string().refine(isAbsolute),
  manifestHash: z.string().regex(/^[a-f0-9]{64}$/),
});
const receiptFile = (context: Context) => join(context.paths.config, 'preview-source.json');
const manifestHash = (manifest: Manifest) =>
  createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
const selectAgain =
  'Choose the extracted preview folder in Add host or pass --from-dir <directory>.';

async function readReceipt(context: Context) {
  try {
    return receiptSchema.parse(JSON.parse(await readFile(receiptFile(context), 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error('Could not read the saved local preview source. ' + selectAgain);
  }
}

export async function rememberedBundle(context: Context): Promise<string | undefined> {
  return (await readReceipt(context))?.directory;
}

export async function localBundle(
  context: Context,
  fromDir?: string,
): Promise<LocalBundle | undefined> {
  const saved = fromDir === undefined ? await readReceipt(context) : undefined;
  const selected = fromDir ?? saved?.directory;
  if (selected === undefined) return;
  if (!selected.trim()) throw new Error('Select a local release folder.');
  try {
    const directory = await realpath(selected);
    const manifest = await readBundleManifest(join(directory, 'manifest.json'), context.version);
    if (saved && manifestHash(manifest) !== saved.manifestHash)
      throw new Error('The saved preview manifest has changed.');
    let complete = true;
    for (const asset of Object.values(manifest.assets)) {
      try {
        await verifyBundleFile(join(directory, asset.name), asset);
      } catch (error) {
        // A manually supplied single-platform directory can still install its own target.
        if (saved || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        complete = false;
      }
    }
    return { directory, manifest, complete };
  } catch (error) {
    if (saved)
      throw new Error(
        'The saved local preview is missing, changed, or incompatible. ' + selectAgain,
      );
    throw error;
  }
}

export async function rememberBundle(context: Context, bundle: LocalBundle): Promise<void> {
  if (bundle.complete)
    await writeJson(
      receiptFile(context),
      { directory: bundle.directory, manifestHash: manifestHash(bundle.manifest) },
      context.signal,
    );
}

// A dojo-next preview folder can never supply this product's binaries.
export async function forgetBundle(context: Context): Promise<void> {
  await rm(receiptFile(context), { force: true });
}
