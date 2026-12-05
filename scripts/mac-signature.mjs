import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

// Bun 1.4 writes Mac binaries that `codesign --verify --strict` rejects and macOS 27 kills at
// launch. On arm64 it hashes the last, partial page as if padded with zeros. On x64 it keeps the
// Developer ID signature of Bun's own runtime, which no longer matches the file. signMac replaces
// either with the ad-hoc signature Apple's linker writes, the same way on Linux and macOS.

const page = 4096;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest();

// Finds the code signature command and the __TEXT and __LINKEDIT segment commands.
function commands(bytes) {
  if (bytes.readUInt32LE(0) !== 0xfeedfacf) throw new Error('Not a 64-bit Mac executable.');
  const found = {};
  for (let i = 0, at = 32; i < bytes.readUInt32LE(16); i++, at += bytes.readUInt32LE(at + 4)) {
    const command = bytes.readUInt32LE(at);
    if (command === 0x1d) found.signature = at;
    if (command === 0x19) found[bytes.toString('latin1', at + 8, at + 24).replace(/\0+$/, '')] = at;
  }
  if (!found.signature || !found.__TEXT || !found.__LINKEDIT)
    throw new Error('The Mac executable has no code signature to replace.');
  return found;
}

export function signMac(path) {
  const bytes = readFileSync(path);
  const { signature, __TEXT: text, __LINKEDIT: linkedit } = commands(bytes);
  const limit = bytes.readUInt32LE(signature + 8);
  const slots = Math.ceil(limit / page);
  const id = Buffer.from('dojo\0');
  const hashes = 88 + id.length;
  const out = Buffer.alloc(limit + 20 + hashes + 32 * slots);
  bytes.copy(out, 0, 0, limit);
  // Size the signature and __LINKEDIT to end the file before hashing the page that holds them.
  out.writeUInt32LE(out.length - limit, signature + 12);
  const linkeditSize = BigInt(out.length) - out.readBigUInt64LE(linkedit + 40);
  out.writeBigUInt64LE(linkeditSize, linkedit + 48);
  if (out.readBigUInt64LE(linkedit + 32) < linkeditSize)
    out.writeBigUInt64LE((linkeditSize + 0x3fffn) & ~0x3fffn, linkedit + 32);
  // A SuperBlob that holds one CodeDirectory. Both are big-endian.
  const blob = out.subarray(limit);
  blob.writeUInt32BE(0xfade0cc0, 0);
  blob.writeUInt32BE(blob.length, 4);
  blob.writeUInt32BE(1, 8);
  blob.writeUInt32BE(20, 16);
  const cd = blob.subarray(20);
  cd.writeUInt32BE(0xfade0c02, 0);
  cd.writeUInt32BE(cd.length, 4);
  cd.writeUInt32BE(0x20400, 8); // version with the executable segment fields
  cd.writeUInt32BE(0x20002, 12); // ad-hoc and linker-signed
  cd.writeUInt32BE(hashes, 16);
  cd.writeUInt32BE(88, 20);
  cd.writeUInt32BE(slots, 28);
  cd.writeUInt32BE(limit, 32);
  cd.set([32, 2, 0, 12], 36); // 32-byte SHA-256 hashes of 4096-byte pages
  cd.writeBigUInt64BE(out.readBigUInt64LE(text + 40), 64); // __TEXT is the executable segment
  cd.writeBigUInt64BE(out.readBigUInt64LE(text + 48), 72);
  cd.writeBigUInt64BE(1n, 80); // of the main executable
  id.copy(cd, 88);
  for (let i = 0; i < slots; i++)
    sha256(out.subarray(i * page, Math.min(limit, (i + 1) * page))).copy(cd, hashes + 32 * i);
  writeFileSync(path, out);
}

// Throws unless the signature covers the whole file and every page hash matches, as codesign checks.
export function checkMacSignature(bytes, name) {
  const { signature } = commands(bytes);
  const limit = bytes.readUInt32LE(signature + 8);
  const blob = bytes.subarray(limit, limit + bytes.readUInt32LE(signature + 12));
  let directories = 0;
  for (let i = 0; i < blob.readUInt32BE(8); i++) {
    const cd = blob.subarray(blob.readUInt32BE(16 + 8 * i));
    if (cd.readUInt32BE(0) !== 0xfade0c02) continue;
    directories++;
    // codesign hashes 16 KiB pages on arm64, where signMac uses 4 KiB.
    const hashes = cd.readUInt32BE(16),
      slots = cd.readUInt32BE(28),
      size = 2 ** cd[39];
    if (cd.readUInt32BE(32) !== limit || slots !== Math.ceil(limit / size) || cd[37] !== 2)
      throw new Error(`${name} has a code signature that does not cover the file.`);
    for (let p = 0; p < slots; p++) {
      const hash = sha256(bytes.subarray(p * size, Math.min(limit, (p + 1) * size)));
      if (!hash.equals(cd.subarray(hashes + 32 * p, hashes + 32 * (p + 1))))
        throw new Error(`${name} has a wrong code signature hash for page ${p}.`);
    }
  }
  if (!directories) throw new Error(`${name} has no code signature.`);
}
