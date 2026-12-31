/**
 * Zero-dependency cross-platform packager for Token Metrics Antigravity plugin.
 *
 * Produces:
 *   dist/token-metrics-v<version>.zip
 *   dist/token-metrics-v<version>.zip.sha256
 *
 * Inside the archive, all runtime files are nested under `token-metrics/` so
 * users can unzip directly into `~/.gemini/config/plugins/` or run
 * `agy plugin install ./token-metrics`.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const RUNTIME_FILES = [
  'plugin.json',
  'README.md',
  'LICENSE',
  'assets/logo.svg',
  'sidecars/token_metrics/sidecar.json',
  'sidecars/token_metrics/package.json',
  'sidecars/token_metrics/main.mjs',
  'sidecars/token_metrics/pricing.mjs',
  'sidecars/token_metrics/parser.mjs',
  'sidecars/token_metrics/index.html',
  'sidecars/token_metrics/styles.css',
  'sidecars/token_metrics/app.js',
];

// Standard IEEE 802.3 CRC-32 lookup table
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosTimeDate(date) {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  return { dosTime, dosDate };
}

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.zipPath, 'utf8');
    const rawBuf = entry.data;
    const compressedBuf = deflateRawSync(rawBuf, { level: 9 });
    const useDeflate = compressedBuf.length < rawBuf.length;
    const bodyBuf = useDeflate ? compressedBuf : rawBuf;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(rawBuf);
    const { dosTime, dosDate } = toDosTimeDate(entry.mtime);

    // Local file header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4); // version needed: 2.0
    localHeader.writeUInt16LE(0x0800, 6); // general purpose bit flag: UTF-8
    localHeader.writeUInt16LE(method, 8); // compression method
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(bodyBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    localParts.push(localHeader, nameBuf, bodyBuf);

    // Central directory header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // signature
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // version made by: Unix (3), spec 2.0
    centralHeader.writeUInt16LE(20, 6); // version needed: 2.0
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(bodyBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external attrs: regular file 0644
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + bodyBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central dir signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // disk with central dir
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function main() {
  const pluginJson = JSON.parse(readFileSync(join(ROOT, 'plugin.json'), 'utf8'));
  const pluginName = pluginJson.name || 'token-metrics';
  const version = pluginJson.version || '1.0.0';

  const entries = [];
  for (const rel of RUNTIME_FILES) {
    const abs = join(ROOT, rel);
    if (!existsSync(abs)) {
      throw new Error(`Missing required file for packaging: ${rel}`);
    }
    const stat = statSync(abs);
    entries.push({
      zipPath: `${pluginName}/${rel.replace(/\\/g, '/')}`,
      data: readFileSync(abs),
      mtime: stat.mtime,
    });
  }

  const zipBuf = buildZip(entries);
  const distDir = join(ROOT, 'dist');
  mkdirSync(distDir, { recursive: true });

  const zipName = `${pluginName}-v${version}.zip`;
  const zipPath = join(distDir, zipName);
  writeFileSync(zipPath, zipBuf);

  const sha256 = createHash('sha256').update(zipBuf).digest('hex');
  writeFileSync(join(distDir, `${zipName}.sha256`), `${sha256}  ${zipName}\n`, 'utf8');

  console.log(`Packaged ${entries.length} files -> dist/${zipName} (${(zipBuf.length / 1024).toFixed(1)} KiB)`);
  console.log(`SHA-256: ${sha256}`);
}

main();
