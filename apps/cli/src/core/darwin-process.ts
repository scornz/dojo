import { createRequire } from 'node:module';

type PidPath = (pid: number, buffer: Buffer, length: number) => number;
type ProcLibrary = { symbols: { proc_pidpath: PidPath } };
let library: ProcLibrary | null | undefined;

// The public libproc query returns only the kernel executable path; it does not request argv or the environment.
export function darwinExecutable(pid: number): string | undefined {
  if (process.platform !== 'darwin' || !Number.isSafeInteger(pid) || pid < 1) return;
  try {
    if (library === undefined) {
      const { dlopen } = createRequire(import.meta.url)('bun:ffi') as {
        dlopen: (path: string, signature: object) => ProcLibrary;
      };
      library = dlopen('/usr/lib/libproc.dylib', {
        proc_pidpath: { args: ['i32', 'ptr', 'u32'], returns: 'i32' },
      });
    }
    if (!library) return;
    const buffer = Buffer.alloc(4096);
    const count = library.symbols.proc_pidpath(pid, buffer, buffer.length);
    if (count > 0 && count < buffer.length)
      return buffer.subarray(0, count).toString('utf8').replace(/\0$/, '');
  } catch {
    library = null;
  }
}

export type DesktopSelectors = {
  directories: string[];
  count: number;
  separateDirectory?: true;
  uncertainDirectory?: true;
  profile?: 'default' | 'alternate' | 'unverified';
};
const dataDirectory = Buffer.from('--user-data-dir');
const profileDirectory = Buffer.from('--profile-directory');
const defaultProfile = Buffer.from('Default');
const endOfOptions = Buffer.from('--');
const utf8 = new TextDecoder('utf-8', { fatal: true });

function isSelector(argument: Buffer, name: Buffer) {
  return (
    argument.subarray(0, name.length).equals(name) &&
    (argument.length === name.length || argument[name.length] === 61)
  );
}
function trimArgument(argument: Buffer): Buffer {
  const space = (byte: number) => byte === 32 || (byte >= 9 && byte <= 13);
  let start = 0,
    end = argument.length;
  while (start < end && space(argument[start])) start++;
  while (end > start && space(argument[end - 1])) end--;
  return argument.subarray(start, end);
}

export function parseDesktopSelectors(buffer: Buffer): DesktopSelectors | undefined {
  if (buffer.length < 5) return;
  const argc = buffer.readInt32LE(0);
  if (argc < 1 || argc > 4096) return;
  const executable = buffer.indexOf(0, 4);
  if (executable <= 4) return;
  let offset = executable + 1;
  while (buffer[offset] === 0) offset++;
  let count = 0;
  let expectsDirectory = false;
  let separateDirectory = false;
  let uncertainDirectory = false;
  let profiles = 0;
  let profile: DesktopSelectors['profile'];
  const directories: string[] = [];
  const readDirectory = (argument: Buffer) => {
    if (argument[0] !== 47 || argument.length > 4096) return;
    try {
      directories.push(utf8.decode(argument));
    } catch {
      // A malformed path is not evidence of this account's root.
    }
  };
  const readProfile = (argument: Buffer) => {
    profile =
      profiles !== 1 ||
      !argument.length ||
      argument.length > 255 ||
      argument.subarray(0, 2).equals(endOfOptions) ||
      argument.some((byte) => byte < 32 || byte === 47 || byte === 92 || byte === 127)
        ? 'unverified'
        : argument.equals(defaultProfile)
          ? 'default'
          : 'alternate';
  };
  for (let i = 0; i < argc; i++) {
    const end = buffer.indexOf(0, offset);
    if (end < 0) return;
    const raw = buffer.subarray(offset, end);
    const argument = trimArgument(raw);
    offset = end + 1;
    if (i === 0) continue;
    if (argument.equals(endOfOptions)) break;
    if (expectsDirectory) {
      readDirectory(raw);
      expectsDirectory = false;
    }
    const rootFlag = isSelector(argument, dataDirectory)
      ? dataDirectory
      : isSelector(argument, dataDirectory.subarray(1))
        ? dataDirectory.subarray(1)
        : undefined;
    const profileFlag = isSelector(argument, profileDirectory)
      ? profileDirectory
      : isSelector(argument, profileDirectory.subarray(1))
        ? profileDirectory.subarray(1)
        : undefined;
    if (rootFlag) {
      count++;
      if (rootFlag !== dataDirectory || argument.length !== raw.length) uncertainDirectory = true;
      if (argument.length === rootFlag.length) {
        separateDirectory = true;
        expectsDirectory = true;
      } else readDirectory(argument.subarray(rootFlag.length + 1));
    } else if (profileFlag) {
      profiles++;
      if (profileFlag !== profileDirectory || argument.length !== raw.length)
        profile = 'unverified';
      else readProfile(argument.subarray(profileFlag.length + 1));
    }
  }
  return {
    directories,
    count,
    ...(separateDirectory && { separateDirectory: true as const }),
    ...(uncertainDirectory && { uncertainDirectory: true as const }),
    ...(profile && { profile }),
  };
}

type Sysctl = (
  name: Int32Array,
  length: number,
  output: Buffer | null,
  size: Buffer,
  input: null,
  inputSize: bigint,
) => number;
let sysctl: Sysctl | null | undefined;

// KERN_PROCARGS2 includes an argc prefix. Only profile selector argv tokens are decoded.
export function darwinDesktopSelectors(pid: number): DesktopSelectors | undefined {
  if (process.platform !== 'darwin' || !Number.isSafeInteger(pid) || pid < 2) return;
  let buffer: Buffer | undefined;
  try {
    if (sysctl === undefined) {
      const { dlopen } = createRequire(import.meta.url)('bun:ffi') as {
        dlopen: (path: string, signature: object) => { symbols: { sysctl: Sysctl } };
      };
      sysctl = dlopen('/usr/lib/libSystem.B.dylib', {
        sysctl: { args: ['ptr', 'u32', 'ptr', 'ptr', 'ptr', 'u64'], returns: 'i32' },
      }).symbols.sysctl;
    }
    if (!sysctl) return;
    const mib = new Int32Array([1, 49, pid]);
    const size = Buffer.alloc(8);
    if (sysctl(mib, 3, null, size, null, 0n) !== 0) return;
    const length = Number(size.readBigUInt64LE());
    if (length < 5 || length > 256 * 1024 + 4) return;
    buffer = Buffer.alloc(length);
    if (sysctl(mib, 3, buffer, size, null, 0n) !== 0) return;
    const received = Number(size.readBigUInt64LE());
    if (received > length) return;
    return parseDesktopSelectors(buffer.subarray(0, received));
  } catch {
    if (!sysctl) sysctl = null;
  } finally {
    buffer?.fill(0);
  }
}
