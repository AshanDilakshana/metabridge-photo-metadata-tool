// Zero-dependency ZIP archive creator (STORE method + IEEE CRC32 + Original File Timestamps).
// Writes both DOS local timestamps AND ZIP Extended Timestamp (0x5455 / "UT") extra fields so
// Windows, macOS, Android, and iOS restore each photo's exact original Date Modified on unzip.

import { concatBytes, crc32, encodeUtf8, writeUint16LE, writeUint32LE } from './metadata/binary.js';

function normalizeDate(input) {
  if (input instanceof Date && !Number.isNaN(input.getTime())) return input;
  if (typeof input === 'number' && Number.isFinite(input) && input > 0) {
    const d = new Date(input);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date();
}

function toDosTimeDate(date) {
  const d = normalizeDate(date);
  const year = Math.min(2107, Math.max(1980, d.getFullYear())) - 1980;
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = d.getHours();
  const minutes = d.getMinutes();
  const seconds = Math.floor(d.getSeconds() / 2);

  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = (year << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

function buildExtendedTimestampExtra(date) {
  // Info-ZIP Extended Timestamp extra field (0x5455): 9 bytes total
  const d = normalizeDate(date);
  const unixSec = Math.max(0, Math.floor(d.getTime() / 1000)) >>> 0;
  const extra = new Uint8Array(9);
  writeUint16LE(extra, 0, 0x5455); // Header ID: "UT"
  writeUint16LE(extra, 2, 5); // Data size: 1 byte flags + 4 bytes mtime
  extra[4] = 0x01; // Flags: bit 0 = modification time present
  writeUint32LE(extra, 5, unixSec);
  return extra;
}

/**
 * Creates a standard ZIP file Uint8Array from
 * [{ name: string, bytes: Uint8Array, lastModified?: Date | number }].
 */
export function createZipArchive(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  // Deduplicate filenames inside the archive cleanly
  const usedNames = new Map();

  for (const file of files) {
    let cleanName = String(file.name || 'image.bin').replace(/[\\/:*?"<>|]+/g, '_');
    const count = usedNames.get(cleanName.toLowerCase()) || 0;
    usedNames.set(cleanName.toLowerCase(), count + 1);
    if (count > 0) {
      const dot = cleanName.lastIndexOf('.');
      cleanName =
        dot > 0
          ? `${cleanName.slice(0, dot)}_${count + 1}${cleanName.slice(dot)}`
          : `${cleanName}_${count + 1}`;
    }

    const fileDate = normalizeDate(file.lastModified);
    const { dosTime, dosDate } = toDosTimeDate(fileDate);
    const extraField = buildExtendedTimestampExtra(fileDate);

    const nameBytes = encodeUtf8(cleanName);
    const data = file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes);
    const checksum = crc32(data);

    // Local File Header (30 bytes + name + extra)
    const localHeader = new Uint8Array(30);
    writeUint32LE(localHeader, 0, 0x04034b50); // signature
    writeUint16LE(localHeader, 4, 20); // version needed
    writeUint16LE(localHeader, 6, 0x0800); // UTF-8 filename flag
    writeUint16LE(localHeader, 8, 0); // compression method: STORE
    writeUint16LE(localHeader, 10, dosTime);
    writeUint16LE(localHeader, 12, dosDate);
    writeUint32LE(localHeader, 14, checksum);
    writeUint32LE(localHeader, 18, data.length);
    writeUint32LE(localHeader, 22, data.length);
    writeUint16LE(localHeader, 26, nameBytes.length);
    writeUint16LE(localHeader, 28, extraField.length);

    localParts.push(localHeader, nameBytes, extraField, data);

    // Central Directory File Header (46 bytes + name + extra)
    const centralHeader = new Uint8Array(46);
    writeUint32LE(centralHeader, 0, 0x02014b50); // signature
    writeUint16LE(centralHeader, 4, 20); // version made by
    writeUint16LE(centralHeader, 6, 20); // version needed
    writeUint16LE(centralHeader, 8, 0x0800); // UTF-8 flag
    writeUint16LE(centralHeader, 10, 0); // STORE
    writeUint16LE(centralHeader, 12, dosTime);
    writeUint16LE(centralHeader, 14, dosDate);
    writeUint32LE(centralHeader, 16, checksum);
    writeUint32LE(centralHeader, 20, data.length);
    writeUint32LE(centralHeader, 24, data.length);
    writeUint16LE(centralHeader, 28, nameBytes.length);
    writeUint16LE(centralHeader, 30, extraField.length);
    writeUint16LE(centralHeader, 32, 0); // comment length
    writeUint16LE(centralHeader, 34, 0);
    writeUint16LE(centralHeader, 36, 0);
    writeUint32LE(centralHeader, 38, 0);
    writeUint32LE(centralHeader, 42, offset);

    centralParts.push(centralHeader, nameBytes, extraField);

    offset += localHeader.length + nameBytes.length + extraField.length + data.length;
  }

  let centralSize = 0;
  for (const part of centralParts) {
    centralSize += part.length;
  }

  // End of Central Directory Record (22 bytes)
  const eocd = new Uint8Array(22);
  writeUint32LE(eocd, 0, 0x06054b50);
  writeUint16LE(eocd, 4, 0);
  writeUint16LE(eocd, 6, 0);
  writeUint16LE(eocd, 8, files.length);
  writeUint16LE(eocd, 10, files.length);
  writeUint32LE(eocd, 12, centralSize);
  writeUint32LE(eocd, 16, offset);
  writeUint16LE(eocd, 20, 0);

  return concatBytes([...localParts, ...centralParts, eocd]);
}
