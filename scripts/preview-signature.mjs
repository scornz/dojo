import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, writeSync } from 'node:fs';

const sha = (bytes) => createHash('sha256').update(bytes).digest();

function directory(bytes) {
  const unsupported = () => {
    throw new Error('Unsupported Apple Silicon ad-hoc signature in the generated Dojo preview.');
  };
  if (
    bytes.length < 32 ||
    bytes.readUInt32LE(0) !== 0xfeedfacf ||
    bytes.readUInt32LE(4) !== 0x0100000c
  )
    unsupported();
  const end = 32 + bytes.readUInt32LE(20);
  if (end > bytes.length) unsupported();
  for (let offset = 32; offset < end; ) {
    if (offset + 8 > end) unsupported();
    const command = bytes.readUInt32LE(offset),
      size = bytes.readUInt32LE(offset + 4);
    if (size < 8 || offset + size > end) unsupported();
    if (command === 0x1d) {
      if (size !== 16) unsupported();
      const pos = bytes.readUInt32LE(offset + 8),
        length = bytes.readUInt32LE(offset + 12);
      if (pos < end || pos + length !== bytes.length || length < 108) unsupported();
      const superblob = bytes.subarray(pos);
      // Only the single linker-generated ad-hoc CodeDirectory emitted by this pinned Bun build.
      if (
        superblob.readUInt32BE(0) !== 0xfade0cc0 ||
        superblob.readUInt32BE(4) !== length ||
        superblob.readUInt32BE(8) !== 1 ||
        superblob.readUInt32BE(12) !== 0 ||
        superblob.readUInt32BE(16) !== 20
      )
        unsupported();
      const cd = superblob.subarray(20),
        hashOffset = cd.readUInt32BE(16),
        slots = cd.readUInt32BE(28);
      if (
        cd.readUInt32BE(0) !== 0xfade0c02 ||
        cd.readUInt32BE(4) !== cd.length ||
        cd.readUInt32BE(8) !== 0x20400 ||
        cd.readUInt32BE(12) !== 0x20002 ||
        cd.readUInt32BE(24) !== 0 ||
        cd.readUInt32BE(32) !== pos ||
        cd[36] !== 32 ||
        cd[37] !== 2 ||
        cd[39] !== 12 ||
        cd.readUInt32BE(44) !== 0 ||
        cd.readBigUInt64BE(56) !== 0n ||
        hashOffset < 88 ||
        hashOffset + 32 * slots !== cd.length ||
        slots !== Math.ceil(pos / 4096)
      )
        unsupported();
      return { limit: pos, base: pos + 20 + hashOffset, slots };
    }
    offset += size;
  }
  unsupported();
}

function inspect(bytes, allowPadding) {
  const { limit, base, slots } = directory(bytes);
  for (let i = 0; i < slots; i++) {
    const page = bytes.subarray(i * 4096, Math.min(limit, (i + 1) * 4096));
    const digest = sha(page),
      offset = base + i * 32,
      stored = bytes.subarray(offset, offset + 32);
    if (digest.equals(stored)) continue;
    // Apple signs min(pageSize, remaining). Bun 1.4.0's Linux cross-linker pads the last page.
    // https://github.com/apple-oss-distributions/Security/blob/main/OSX/libsecurity_codesigning/lib/cdbuilder.cpp#L275-L288
    if (allowPadding && i === slots - 1 && page.length < 4096) {
      const padded = Buffer.alloc(4096);
      page.copy(padded);
      if (sha(padded).equals(stored)) return { offset, digest };
    }
    throw new Error('Invalid code signature at page ' + i + ' of the generated Mac executable.');
  }
}

// Called only on the preview packager's freshly built Dojo executable, before any release digest.
export function finalizeMacPreview(path) {
  const patch = inspect(readFileSync(path), true);
  if (!patch) return;
  const fd = openSync(path, 'r+');
  try {
    if (writeSync(fd, patch.digest, 0, patch.digest.length, patch.offset) !== patch.digest.length)
      throw new Error('Could not write the complete ad-hoc page digest.');
  } finally {
    closeSync(fd);
  }
  inspect(readFileSync(path), false);
}
