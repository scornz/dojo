import { createRequire } from 'node:module';
import type { Socket } from 'node:net';

type GetSockOpt = (
  fd: number,
  level: number,
  option: number,
  value: Buffer,
  length: Buffer,
) => number;
type Library = { symbols: { getsockopt: GetSockOpt } };
let library: Library | null | undefined;

// Verify the owner of this exact connected Unix endpoint; no process arguments, environment or logs.
export function unixPeerPid(socket: Socket | undefined): number | undefined {
  const fd = (socket as (Socket & { _handle?: { fd?: number } }) | undefined)?._handle?.fd;
  if (typeof fd !== 'number' || fd < 0) return;
  const mac = process.platform === 'darwin';
  if (!mac && process.platform !== 'linux') return;
  try {
    if (library === undefined) {
      const { dlopen } = createRequire(import.meta.url)('bun:ffi') as {
        dlopen: (path: string, signature: object) => Library;
      };
      library = dlopen(mac ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6', {
        getsockopt: { args: ['i32', 'i32', 'i32', 'ptr', 'ptr'], returns: 'i32' },
      });
    }
    if (!library) return;
    const data = Buffer.alloc(mac ? 4 : 12),
      length = Buffer.alloc(4);
    length.writeUInt32LE(data.length);
    // Darwin SOL_LOCAL/LOCAL_PEERPID; Linux SOL_SOCKET/SO_PEERCRED (pid, uid, gid).
    if (
      library.symbols.getsockopt(fd, mac ? 0 : 1, mac ? 2 : 17, data, length) !== 0 ||
      length.readUInt32LE() !== data.length
    )
      return;
    if (!mac && data.readUInt32LE(4) !== process.getuid?.()) return;
    const pid = data.readInt32LE();
    return pid > 1 ? pid : undefined;
  } catch {
    library = null;
  }
}
