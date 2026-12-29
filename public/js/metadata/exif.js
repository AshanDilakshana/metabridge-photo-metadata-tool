// Full TIFF / EXIF binary parser, safe in-place sanitizer (thumbnail removal &
// dimension/orientation sync without shifting MakerNote offsets), and EXIF builder.

import {
  decodeLatin1,
  decodeUtf8,
  encodeAscii,
  readUint16BE,
  readUint16LE,
  readUint32BE,
  readUint32LE,
  writeUint16BE,
  writeUint16LE,
  writeUint32BE,
  writeUint32LE,
} from './binary.js';
import { detectAiSignature } from './xmp.js';

const TYPE_SIZES = {
  1: 1, // BYTE
  2: 1, // ASCII
  3: 2, // SHORT
  4: 4, // LONG
  5: 8, // RATIONAL
  6: 1, // SBYTE
  7: 1, // UNDEFINED
  8: 2, // SSHORT
  9: 4, // SLONG
  10: 8, // SRATIONAL
  11: 4, // FLOAT
  12: 8, // DOUBLE
};

const IFD0_TAGS = {
  0x0100: 'ImageWidth',
  0x0101: 'ImageLength',
  0x0102: 'BitsPerSample',
  0x010e: 'ImageDescription',
  0x010f: 'Make',
  0x0110: 'Model',
  0x0112: 'Orientation',
  0x011a: 'XResolution',
  0x011b: 'YResolution',
  0x0128: 'ResolutionUnit',
  0x0131: 'Software',
  0x0132: 'DateTime',
  0x013b: 'Artist',
  0x013c: 'HostComputer',
  0x0213: 'YCbCrPositioning',
  0x8298: 'Copyright',
  0x8769: 'ExifIFDPointer',
  0x8825: 'GPSInfoIFDPointer',
  0x9c9b: 'XPTitle',
  0x9c9c: 'XPComment',
  0x9c9d: 'XPAuthor',
  0x9c9e: 'XPKeywords',
  0x9c9f: 'XPSubject',
};

const EXIF_TAGS = {
  0x829a: 'ExposureTime',
  0x829d: 'FNumber',
  0x8822: 'ExposureProgram',
  0x8827: 'ISO',
  0x8830: 'SensitivityType',
  0x8832: 'RecommendedExposureIndex',
  0x9000: 'ExifVersion',
  0x9003: 'DateTimeOriginal',
  0x9004: 'DateTimeDigitized',
  0x9010: 'OffsetTime',
  0x9011: 'OffsetTimeOriginal',
  0x9012: 'OffsetTimeDigitized',
  0x9101: 'ComponentsConfiguration',
  0x9201: 'ShutterSpeedValue',
  0x9202: 'ApertureValue',
  0x9203: 'BrightnessValue',
  0x9204: 'ExposureBiasValue',
  0x9205: 'MaxApertureValue',
  0x9207: 'MeteringMode',
  0x9208: 'LightSource',
  0x9209: 'Flash',
  0x920a: 'FocalLength',
  0x927c: 'MakerNote',
  0x9286: 'UserComment',
  0x9290: 'SubSecTime',
  0x9291: 'SubSecTimeOriginal',
  0x9292: 'SubSecTimeDigitized',
  0xa000: 'FlashpixVersion',
  0xa001: 'ColorSpace',
  0xa002: 'PixelXDimension',
  0xa003: 'PixelYDimension',
  0xa005: 'InteroperabilityIFDPointer',
  0xa20e: 'FocalPlaneXResolution',
  0xa20f: 'FocalPlaneYResolution',
  0xa217: 'SensingMethod',
  0xa300: 'FileSource',
  0xa301: 'SceneType',
  0xa401: 'CustomRendered',
  0xa402: 'ExposureMode',
  0xa403: 'WhiteBalance',
  0xa404: 'DigitalZoomRatio',
  0xa405: 'FocalLengthIn35mmFilm',
  0xa406: 'SceneCaptureType',
  0xa420: 'ImageUniqueID',
  0xa430: 'CameraOwnerName',
  0xa431: 'BodySerialNumber',
  0xa432: 'LensSpecification',
  0xa433: 'LensMake',
  0xa434: 'LensModel',
  0xa435: 'LensSerialNumber',
};

const GPS_TAGS = {
  0x0000: 'GPSVersionID',
  0x0001: 'GPSLatitudeRef',
  0x0002: 'GPSLatitude',
  0x0003: 'GPSLongitudeRef',
  0x0004: 'GPSLongitude',
  0x0005: 'GPSAltitudeRef',
  0x0006: 'GPSAltitude',
  0x0007: 'GPSTimeStamp',
  0x000c: 'GPSSpeedRef',
  0x000d: 'GPSSpeed',
  0x0010: 'GPSImgDirectionRef',
  0x0011: 'GPSImgDirection',
  0x001d: 'GPSDateStamp',
};

const ORIENTATION_LABELS = {
  1: '1 (Normal)',
  2: '2 (Mirror Horizontal)',
  3: '3 (Rotate 180°)',
  4: '4 (Mirror Vertical)',
  5: '5 (Mirror Horizontal & Rotate 270° CW)',
  6: '6 (Rotate 90° CW)',
  7: '7 (Mirror Horizontal & Rotate 90° CW)',
  8: '8 (Rotate 270° CW)',
};

const COLOR_SPACE_LABELS = {
  1: 'sRGB',
  2: 'Adobe RGB',
  65535: 'Uncalibrated',
};

function getReaders(le) {
  return {
    u16: le ? readUint16LE : readUint16BE,
    u32: le ? readUint32LE : readUint32BE,
    w16: le ? writeUint16LE : writeUint16BE,
    w32: le ? writeUint32LE : writeUint32BE,
  };
}

function readInt32(bytes, offset, le) {
  const v = le ? readUint32LE(bytes, offset) : readUint32BE(bytes, offset);
  return v | 0;
}

function readInt16(bytes, offset, le) {
  const v = le ? readUint16LE(bytes, offset) : readUint16BE(bytes, offset);
  return (v << 16) >> 16;
}

function parseIfdRaw(bytes, ifdOffset, le) {
  const { u16, u32 } = getReaders(le);
  if (ifdOffset < 8 || ifdOffset + 2 > bytes.length) {
    return null;
  }
  const count = u16(bytes, ifdOffset);
  const entriesStart = ifdOffset + 2;
  const entriesEnd = entriesStart + count * 12;
  if (entriesEnd > bytes.length) {
    return null;
  }

  const entries = [];
  for (let i = 0; i < count; i++) {
    const pos = entriesStart + i * 12;
    const tag = u16(bytes, pos);
    const type = u16(bytes, pos + 2);
    const valueCount = u32(bytes, pos + 4);
    const typeSize = TYPE_SIZES[type] || 1;
    const byteLength = typeSize * valueCount;
    const isInline = byteLength <= 4;
    const valueOffset = isInline ? pos + 8 : u32(bytes, pos + 8);
    entries.push({
      pos,
      tag,
      type,
      count: valueCount,
      typeSize,
      byteLength,
      isInline,
      valueOffset,
    });
  }

  const hasNextField = entriesEnd + 4 <= bytes.length;
  const nextIfdFieldPos = hasNextField ? entriesEnd : -1;
  const nextIfdOffset = hasNextField ? u32(bytes, nextIfdFieldPos) : 0;

  return {
    offset: ifdOffset,
    end: hasNextField ? entriesEnd + 4 : entriesEnd,
    nextIfdFieldPos,
    nextIfdOffset,
    entries,
  };
}

function readEntryValue(bytes, entry, le) {
  const { u16, u32 } = getReaders(le);
  const { type, count, byteLength, valueOffset } = entry;
  if (count === 0) return null;
  if (valueOffset < 0 || valueOffset + byteLength > bytes.length) return null;

  if (type === 2) {
    // ASCII string
    let slice = bytes.subarray(valueOffset, valueOffset + byteLength);
    let end = slice.length;
    while (end > 0 && slice[end - 1] === 0) end--;
    return decodeUtf8(slice.subarray(0, end)).trim();
  }

  if (type === 7) {
    // UNDEFINED
    return bytes.subarray(valueOffset, valueOffset + byteLength);
  }

  if (type === 1) {
    // BYTE
    const slice = bytes.subarray(valueOffset, valueOffset + byteLength);
    return count === 1 ? slice[0] : Array.from(slice);
  }

  const values = [];
  const limit = Math.min(count, 64);
  for (let i = 0; i < limit; i++) {
    const off = valueOffset + i * entry.typeSize;
    switch (type) {
      case 3:
        values.push(u16(bytes, off));
        break;
      case 4:
        values.push(u32(bytes, off));
        break;
      case 5: {
        const num = u32(bytes, off);
        const den = u32(bytes, off + 4);
        values.push({ num, den, value: den ? num / den : 0 });
        break;
      }
      case 6:
        values.push((bytes[off] << 24) >> 24);
        break;
      case 8:
        values.push(readInt16(bytes, off, le));
        break;
      case 9:
        values.push(readInt32(bytes, off, le));
        break;
      case 10: {
        const num = readInt32(bytes, off, le);
        const den = readInt32(bytes, off + 4, le);
        values.push({ num, den, value: den ? num / den : 0 });
        break;
      }
      default:
        break;
    }
  }
  return count === 1 ? values[0] : values;
}

function decodeUtf16LeString(byteArr) {
  if (!Array.isArray(byteArr) || byteArr.length < 2) return '';
  let str = '';
  for (let i = 0; i + 1 < byteArr.length; i += 2) {
    const code = byteArr[i] | (byteArr[i + 1] << 8);
    if (code === 0) break;
    str += String.fromCharCode(code);
  }
  return str.trim();
}

function formatTagValue(tagName, rawValue, entry) {
  if (rawValue === null || rawValue === undefined) return '';

  if (tagName.startsWith('XP') && Array.isArray(rawValue)) {
    return decodeUtf16LeString(rawValue);
  }

  if (rawValue instanceof Uint8Array) {
    if (tagName === 'ExifVersion' || tagName === 'FlashpixVersion') {
      return decodeLatin1(rawValue);
    }
    if (tagName === 'UserComment') {
      if (rawValue.length > 8) {
        const prefix = decodeLatin1(rawValue.subarray(0, 8));
        if (prefix.startsWith('ASCII')) {
          return decodeLatin1(rawValue.subarray(8)).replace(/\0+$/, '').trim();
        }
        if (prefix.startsWith('UNICODE')) {
          return decodeUtf16LeString(Array.from(rawValue.subarray(8)));
        }
      }
      return decodeUtf8(rawValue).replace(/\0+$/, '').trim();
    }
    if (tagName === 'MakerNote') {
      return `Binary (${rawValue.length} bytes)`;
    }
    return `Binary (${rawValue.length} bytes)`;
  }

  if (tagName === 'Orientation') {
    return ORIENTATION_LABELS[rawValue] || String(rawValue);
  }
  if (tagName === 'ColorSpace') {
    return COLOR_SPACE_LABELS[rawValue] || String(rawValue);
  }
  if (tagName === 'ExposureTime' && typeof rawValue === 'object' && 'num' in rawValue) {
    if (rawValue.num > 0 && rawValue.den > rawValue.num) {
      const denom = Math.round(rawValue.den / rawValue.num);
      return `1/${denom} s`;
    }
    return `${Number(rawValue.value.toFixed(3))} s`;
  }
  if (tagName === 'FNumber' && typeof rawValue === 'object' && 'value' in rawValue) {
    return `f/${Number(rawValue.value.toFixed(1))}`;
  }
  if (tagName === 'FocalLength' && typeof rawValue === 'object' && 'value' in rawValue) {
    return `${Number(rawValue.value.toFixed(1))} mm`;
  }
  if (tagName === 'FocalLengthIn35mmFilm') {
    return `${rawValue} mm (35mm eq.)`;
  }
  if (tagName === 'ISO') {
    return Array.isArray(rawValue) ? `ISO ${rawValue[0]}` : `ISO ${rawValue}`;
  }
  if (tagName === 'GPSAltitude' && typeof rawValue === 'object' && 'value' in rawValue) {
    return `${Number(rawValue.value.toFixed(1))} m`;
  }
  if (typeof rawValue === 'object' && 'value' in rawValue) {
    return String(Number(rawValue.value.toFixed(4)));
  }
  if (Array.isArray(rawValue)) {
    return rawValue
      .map((item) =>
        typeof item === 'object' && item && 'value' in item
          ? Number(item.value.toFixed(4))
          : item
      )
      .join(', ');
  }
  return String(rawValue);
}

function dmsToDecimal(dmsArray, ref) {
  if (!Array.isArray(dmsArray) || dmsArray.length < 3) return null;
  const deg = dmsArray[0]?.value ?? 0;
  const min = dmsArray[1]?.value ?? 0;
  const sec = dmsArray[2]?.value ?? 0;
  let dec = deg + min / 60 + sec / 3600;
  if (ref === 'S' || ref === 'W') dec = -dec;
  return dec;
}

/**
 * Parse raw TIFF bytes (starting at "II" or "MM") into structured EXIF tags.
 */
export function parseExifTiff(tiffBytes) {
  const result = {
    valid: false,
    littleEndian: true,
    hasThumbnail: false,
    thumbnailBytes: 0,
    tags: [],
    summary: {
      make: null,
      model: null,
      lens: null,
      software: null,
      dateTime: null,
      iso: null,
      aperture: null,
      shutter: null,
      focalLength: null,
      orientation: null,
      gps: null,
    },
  };

  if (!tiffBytes || tiffBytes.length < 8) return result;
  let le;
  if (tiffBytes[0] === 0x49 && tiffBytes[1] === 0x49) {
    le = true;
  } else if (tiffBytes[0] === 0x4d && tiffBytes[1] === 0x4d) {
    le = false;
  } else {
    return result;
  }

  const { u16, u32 } = getReaders(le);
  if (u16(tiffBytes, 2) !== 42) return result;

  result.valid = true;
  result.littleEndian = le;
  const ifd0Offset = u32(tiffBytes, 4);
  const ifd0 = parseIfdRaw(tiffBytes, ifd0Offset, le);
  if (!ifd0) return result;

  let exifOffset = 0;
  let gpsOffset = 0;

  for (const entry of ifd0.entries) {
    if (entry.tag === 0x8769) {
      exifOffset = readEntryValue(tiffBytes, entry, le) || 0;
      continue;
    }
    if (entry.tag === 0x8825) {
      gpsOffset = readEntryValue(tiffBytes, entry, le) || 0;
      continue;
    }
    const name = IFD0_TAGS[entry.tag] || `IFD0_0x${entry.tag.toString(16).padStart(4, '0')}`;
    const raw = readEntryValue(tiffBytes, entry, le);
    const formatted = formatTagValue(name, raw, entry);
    if (!formatted) continue;

    const isAi = detectAiSignature(name, formatted);
    result.tags.push({
      group: isAi ? 'AI / Credentials' : 'EXIF',
      tag: name,
      value: formatted,
      isAiIndicator: isAi,
    });

    if (name === 'Make') result.summary.make = formatted;
    if (name === 'Model') result.summary.model = formatted;
    if (name === 'Software') result.summary.software = formatted;
    if (name === 'DateTime' && !result.summary.dateTime) result.summary.dateTime = formatted;
    if (name === 'Orientation') result.summary.orientation = raw;
  }

  if (exifOffset > 0) {
    const exifIfd = parseIfdRaw(tiffBytes, exifOffset, le);
    if (exifIfd) {
      for (const entry of exifIfd.entries) {
        if (entry.tag === 0xa005) continue; // Interop pointer
        const name = EXIF_TAGS[entry.tag] || `Exif_0x${entry.tag.toString(16).padStart(4, '0')}`;
        const raw = readEntryValue(tiffBytes, entry, le);
        const formatted = formatTagValue(name, raw, entry);
        if (!formatted) continue;

        const isAi = detectAiSignature(name, formatted);
        result.tags.push({
          group: isAi ? 'AI / Credentials' : 'EXIF',
          tag: name,
          value: formatted,
          isAiIndicator: isAi,
        });

        if (name === 'DateTimeOriginal') result.summary.dateTime = formatted;
        if (name === 'ISO') result.summary.iso = formatted;
        if (name === 'FNumber') result.summary.aperture = formatted;
        if (name === 'ExposureTime') result.summary.shutter = formatted;
        if (name === 'FocalLength') result.summary.focalLength = formatted;
        if (name === 'LensModel') result.summary.lens = formatted;
      }
    }
  }

  if (gpsOffset > 0) {
    const gpsIfd = parseIfdRaw(tiffBytes, gpsOffset, le);
    if (gpsIfd) {
      const gpsRaw = {};
      for (const entry of gpsIfd.entries) {
        const name = GPS_TAGS[entry.tag] || `GPS_0x${entry.tag.toString(16).padStart(4, '0')}`;
        const raw = readEntryValue(tiffBytes, entry, le);
        gpsRaw[name] = raw;
        const formatted = formatTagValue(name, raw, entry);
        if (!formatted) continue;
        result.tags.push({
          group: 'GPS',
          tag: name,
          value: formatted,
          isAiIndicator: false,
        });
      }

      const lat = dmsToDecimal(gpsRaw.GPSLatitude, gpsRaw.GPSLatitudeRef);
      const lon = dmsToDecimal(gpsRaw.GPSLongitude, gpsRaw.GPSLongitudeRef);
      if (lat !== null && lon !== null) {
        const latStr = `${Math.abs(lat).toFixed(5)}° ${lat >= 0 ? 'N' : 'S'}`;
        const lonStr = `${Math.abs(lon).toFixed(5)}° ${lon >= 0 ? 'E' : 'W'}`;
        result.summary.gps = `${latStr}, ${lonStr}`;
        result.tags.unshift({
          group: 'GPS',
          tag: 'GPSCoordinates',
          value: `${lat.toFixed(6)}, ${lon.toFixed(6)} (${result.summary.gps})`,
          isAiIndicator: false,
        });
      }
    }
  }

  // Check IFD1 embedded thumbnail
  if (ifd0.nextIfdOffset > 0) {
    const ifd1 = parseIfdRaw(tiffBytes, ifd0.nextIfdOffset, le);
    if (ifd1) {
      result.hasThumbnail = true;
      for (const entry of ifd1.entries) {
        if (entry.tag === 0x0202 || entry.tag === 0x0117) {
          const val = readEntryValue(tiffBytes, entry, le);
          result.thumbnailBytes = Array.isArray(val)
            ? val.reduce((acc, v) => acc + (Number(v) || 0), 0)
            : Number(val) || 0;
        }
      }
    }
  }

  return result;
}

function patchInlineUint(bytes, entry, value, le) {
  if (!entry.isInline || entry.count !== 1) return false;
  const { w16, w32 } = getReaders(le);
  if (entry.type === 3) {
    // SHORT
    if (value > 0xffff) return false;
    bytes[entry.pos + 8] = 0;
    bytes[entry.pos + 9] = 0;
    bytes[entry.pos + 10] = 0;
    bytes[entry.pos + 11] = 0;
    w16(bytes, entry.pos + 8, value);
    return true;
  }
  if (entry.type === 4) {
    // LONG
    w32(bytes, entry.pos + 8, value >>> 0);
    return true;
  }
  return false;
}

function collectKeptRanges(bytes, ifd, le, keptRanges) {
  if (!ifd) return;
  keptRanges.push([ifd.offset, ifd.end]);
  for (const entry of ifd.entries) {
    if (!entry.isInline && entry.byteLength > 0) {
      const end = Math.min(bytes.length, entry.valueOffset + entry.byteLength);
      if (entry.valueOffset >= 8 && end > entry.valueOffset) {
        keptRanges.push([entry.valueOffset, end]);
      }
    }
  }
}

function isProtectedByte(idx, keptRanges) {
  for (const [start, end] of keptRanges) {
    if (idx >= start && idx < end) return true;
  }
  return false;
}

/**
 * Safely prepares an Original image's TIFF/EXIF binary for injection into a target AI image:
 * - Removes IFD1 embedded thumbnail bytes (prevents leaking original photo thumbnail)
 *   WITHOUT shifting offsets of IFD0, ExifIFD, GPSIFD, or proprietary MakerNote blocks!
 * - Resets Orientation -> 1 (Normal) and updates PixelXDimension/PixelYDimension/ImageWidth/ImageLength
 *   in-place so the target AI image renders upright with accurate dimensions.
 */
export function prepareExifForTarget(
  tiffBytes,
  { stripThumbnail = true, syncDimensions = true, targetWidth = null, targetHeight = null } = {}
) {
  if (!tiffBytes || tiffBytes.length < 8) return tiffBytes;
  let le;
  if (tiffBytes[0] === 0x49 && tiffBytes[1] === 0x49) {
    le = true;
  } else if (tiffBytes[0] === 0x4d && tiffBytes[1] === 0x4d) {
    le = false;
  } else {
    return tiffBytes;
  }

  const out = new Uint8Array(tiffBytes);
  const { u16, u32, w32 } = getReaders(le);
  if (u16(out, 2) !== 42) return out;

  const ifd0Offset = u32(out, 4);
  const ifd0 = parseIfdRaw(out, ifd0Offset, le);
  if (!ifd0) return out;

  const keptRanges = [[0, 8]]; // TIFF header
  collectKeptRanges(out, ifd0, le, keptRanges);

  let exifOffset = 0;
  let gpsOffset = 0;

  for (const entry of ifd0.entries) {
    if (entry.tag === 0x8769) {
      exifOffset = readEntryValue(out, entry, le) || 0;
    } else if (entry.tag === 0x8825) {
      gpsOffset = readEntryValue(out, entry, le) || 0;
    } else if (syncDimensions) {
      if (entry.tag === 0x0112) {
        patchInlineUint(out, entry, 1, le);
      } else if (entry.tag === 0x0100 && targetWidth) {
        patchInlineUint(out, entry, targetWidth, le);
      } else if (entry.tag === 0x0101 && targetHeight) {
        patchInlineUint(out, entry, targetHeight, le);
      }
    }
  }

  if (exifOffset > 0) {
    const exifIfd = parseIfdRaw(out, exifOffset, le);
    if (exifIfd) {
      collectKeptRanges(out, exifIfd, le, keptRanges);
      for (const entry of exifIfd.entries) {
        if (entry.tag === 0xa005) {
          const interopOffset = readEntryValue(out, entry, le) || 0;
          if (interopOffset > 0) {
            const interopIfd = parseIfdRaw(out, interopOffset, le);
            collectKeptRanges(out, interopIfd, le, keptRanges);
          }
        } else if (syncDimensions) {
          if (entry.tag === 0xa002 && targetWidth) {
            patchInlineUint(out, entry, targetWidth, le);
          } else if (entry.tag === 0xa003 && targetHeight) {
            patchInlineUint(out, entry, targetHeight, le);
          }
        }
      }
    }
  }

  if (gpsOffset > 0) {
    const gpsIfd = parseIfdRaw(out, gpsOffset, le);
    collectKeptRanges(out, gpsIfd, le, keptRanges);
  }

  if (stripThumbnail && ifd0.nextIfdOffset > 0) {
    const ifd1Offset = ifd0.nextIfdOffset;
    // Detach IFD1 pointer from IFD0
    w32(out, ifd0.nextIfdFieldPos, 0);

    const ifd1 = parseIfdRaw(out, ifd1Offset, le);
    if (ifd1) {
      const eraseRanges = [[ifd1.offset, ifd1.end]];
      let thumbOff = 0;
      let thumbLen = 0;
      let stripOffs = null;
      let stripLens = null;

      for (const entry of ifd1.entries) {
        if (!entry.isInline && entry.byteLength > 0) {
          eraseRanges.push([
            entry.valueOffset,
            Math.min(out.length, entry.valueOffset + entry.byteLength),
          ]);
        }
        if (entry.tag === 0x0201) thumbOff = Number(readEntryValue(out, entry, le)) || 0;
        if (entry.tag === 0x0202) thumbLen = Number(readEntryValue(out, entry, le)) || 0;
        if (entry.tag === 0x0111) stripOffs = readEntryValue(out, entry, le);
        if (entry.tag === 0x0117) stripLens = readEntryValue(out, entry, le);
      }

      if (thumbOff > 0 && thumbLen > 0) {
        eraseRanges.push([thumbOff, Math.min(out.length, thumbOff + thumbLen)]);
      }
      if (stripOffs !== null && stripLens !== null) {
        const offs = Array.isArray(stripOffs) ? stripOffs : [stripOffs];
        const lens = Array.isArray(stripLens) ? stripLens : [stripLens];
        for (let i = 0; i < Math.min(offs.length, lens.length); i++) {
          const sOff = Number(offs[i]) || 0;
          const sLen = Number(lens[i]) || 0;
          if (sOff > 0 && sLen > 0) {
            eraseRanges.push([sOff, Math.min(out.length, sOff + sLen)]);
          }
        }
      }

      // Zero out IFD1 & thumbnail pixels safely without touching any kept range
      for (const [start, end] of eraseRanges) {
        for (let i = Math.max(8, start); i < Math.min(out.length, end); i++) {
          if (!isProtectedByte(i, keptRanges)) {
            out[i] = 0;
          }
        }
      }

      // Truncate trailing zeroed/IFD1 bytes past maxKeptEnd if safe
      let maxKeptEnd = 8;
      for (const [, end] of keptRanges) {
        if (end > maxKeptEnd) maxKeptEnd = end;
      }
      if (maxKeptEnd < out.length) {
        let canTruncate = true;
        for (let i = maxKeptEnd; i < out.length; i++) {
          if (out[i] !== 0) {
            canTruncate = false;
            break;
          }
        }
        if (canTruncate) {
          const aligned = maxKeptEnd % 2 === 1 && maxKeptEnd + 1 <= out.length ? maxKeptEnd + 1 : maxKeptEnd;
          return out.slice(0, aligned);
        }
      }
    }
  }

  return out;
}

/**
 * Builds a clean, spec-compliant Little-Endian TIFF/EXIF binary block.
 * Useful for synthetic sample photos and automated testing.
 */
export function buildExifTiff({
  make = '',
  model = '',
  software = '',
  dateTime = '',
  dateTimeOriginal = '',
  offsetTime = '',
  artist = '',
  copyright = '',
  description = '',
  orientation = 1,
  exposureTime = null, // [num, den]
  fNumber = null, // [num, den]
  iso = null,
  focalLength = null, // [num, den]
  lensModel = '',
  pixelXDimension = null,
  pixelYDimension = null,
  gps = null, // { lat, lon, altitude }
  dummyThumbnailBytes = null, // optional Uint8Array for testing thumbnail strip
} = {}) {
  const chunks = [];
  let cursor = 8; // TIFF header is 8 bytes

  const allocate = (bytes) => {
    const offset = cursor;
    chunks.push({ offset, data: bytes });
    cursor += bytes.length;
    if (cursor % 2 === 1) {
      chunks.push({ offset: cursor, data: new Uint8Array([0]) });
      cursor += 1;
    }
    return offset;
  };

  const makeAsciiEntry = (tag, str) => {
    const raw = encodeAscii(`${str}\0`);
    return { tag, type: 2, count: raw.length, data: raw };
  };
  const makeShortEntry = (tag, val) => {
    const raw = new Uint8Array(2);
    writeUint16LE(raw, 0, val);
    return { tag, type: 3, count: 1, data: raw };
  };
  const makeLongEntry = (tag, val) => {
    const raw = new Uint8Array(4);
    writeUint32LE(raw, 0, val);
    return { tag, type: 4, count: 1, data: raw };
  };
  const makeRationalEntry = (tag, pairs) => {
    const raw = new Uint8Array(pairs.length * 8);
    pairs.forEach(([num, den], idx) => {
      writeUint32LE(raw, idx * 8, num >>> 0);
      writeUint32LE(raw, idx * 8 + 4, den >>> 0);
    });
    return { tag, type: 5, count: pairs.length, data: raw };
  };

  const ifd0Entries = [];
  if (description) ifd0Entries.push(makeAsciiEntry(0x010e, description));
  if (make) ifd0Entries.push(makeAsciiEntry(0x010f, make));
  if (model) ifd0Entries.push(makeAsciiEntry(0x0110, model));
  if (orientation) ifd0Entries.push(makeShortEntry(0x0112, orientation));
  if (software) ifd0Entries.push(makeAsciiEntry(0x0131, software));
  if (dateTime) ifd0Entries.push(makeAsciiEntry(0x0132, dateTime));
  if (artist) ifd0Entries.push(makeAsciiEntry(0x013b, artist));
  if (copyright) ifd0Entries.push(makeAsciiEntry(0x8298, copyright));

  const exifEntries = [];
  if (exposureTime) exifEntries.push(makeRationalEntry(0x829a, [exposureTime]));
  if (fNumber) exifEntries.push(makeRationalEntry(0x829d, [fNumber]));
  if (iso) exifEntries.push(makeShortEntry(0x8827, iso));
  exifEntries.push({ tag: 0x9000, type: 7, count: 4, data: encodeAscii('0232') });
  if (dateTimeOriginal) {
    exifEntries.push(makeAsciiEntry(0x9003, dateTimeOriginal));
    exifEntries.push(makeAsciiEntry(0x9004, dateTimeOriginal));
  }
  if (offsetTime) {
    exifEntries.push(makeAsciiEntry(0x9010, offsetTime));
    exifEntries.push(makeAsciiEntry(0x9011, offsetTime));
    exifEntries.push(makeAsciiEntry(0x9012, offsetTime));
  }
  if (focalLength) exifEntries.push(makeRationalEntry(0x920a, [focalLength]));
  exifEntries.push(makeShortEntry(0xa001, 1)); // sRGB
  if (pixelXDimension) exifEntries.push(makeLongEntry(0xa002, pixelXDimension));
  if (pixelYDimension) exifEntries.push(makeLongEntry(0xa003, pixelYDimension));
  if (lensModel) exifEntries.push(makeAsciiEntry(0xa434, lensModel));

  const gpsEntries = [];
  if (gps && typeof gps.lat === 'number' && typeof gps.lon === 'number') {
    const toDms = (val) => {
      const abs = Math.abs(val);
      const deg = Math.floor(abs);
      const minFloat = (abs - deg) * 60;
      const min = Math.floor(minFloat);
      const sec = Math.round((minFloat - min) * 60 * 100);
      return [
        [deg, 1],
        [min, 1],
        [sec, 100],
      ];
    };
    gpsEntries.push({ tag: 0x0000, type: 1, count: 4, data: new Uint8Array([2, 3, 0, 0]) });
    gpsEntries.push(makeAsciiEntry(0x0001, gps.lat >= 0 ? 'N' : 'S'));
    gpsEntries.push(makeRationalEntry(0x0002, toDms(gps.lat)));
    gpsEntries.push(makeAsciiEntry(0x0003, gps.lon >= 0 ? 'E' : 'W'));
    gpsEntries.push(makeRationalEntry(0x0004, toDms(gps.lon)));
    if (typeof gps.altitude === 'number') {
      gpsEntries.push({
        tag: 0x0005,
        type: 1,
        count: 1,
        data: new Uint8Array([gps.altitude >= 0 ? 0 : 1]),
      });
      gpsEntries.push(makeRationalEntry(0x0006, [[Math.round(Math.abs(gps.altitude) * 10), 10]]));
    }
  }

  // Add sub-IFD placeholders to IFD0
  const exifPtrEntry = exifEntries.length > 0 ? makeLongEntry(0x8769, 0) : null;
  const gpsPtrEntry = gpsEntries.length > 0 ? makeLongEntry(0x8825, 0) : null;
  if (exifPtrEntry) ifd0Entries.push(exifPtrEntry);
  if (gpsPtrEntry) ifd0Entries.push(gpsPtrEntry);

  const writeIfd = (entries) => {
    entries.sort((a, b) => a.tag - b.tag);
    const ifdSize = 2 + entries.length * 12 + 4;
    const ifdBuf = new Uint8Array(ifdSize);
    const ifdOffset = allocate(ifdBuf);
    writeUint16LE(ifdBuf, 0, entries.length);
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const pos = 2 + i * 12;
      writeUint16LE(ifdBuf, pos, e.tag);
      writeUint16LE(ifdBuf, pos + 2, e.type);
      writeUint32LE(ifdBuf, pos + 4, e.count);
      if (e.data.length <= 4) {
        ifdBuf.set(e.data, pos + 8);
      } else {
        const valOff = allocate(e.data);
        writeUint32LE(ifdBuf, pos + 8, valOff);
      }
      e._posInBuf = pos;
    }
    return { offset: ifdOffset, buf: ifdBuf, nextFieldOffset: ifdSize - 4 };
  };

  const ifd0Res = writeIfd(ifd0Entries);

  if (exifPtrEntry) {
    const exifRes = writeIfd(exifEntries);
    writeUint32LE(ifd0Res.buf, exifPtrEntry._posInBuf + 8, exifRes.offset);
  }

  if (gpsPtrEntry) {
    const gpsRes = writeIfd(gpsEntries);
    writeUint32LE(ifd0Res.buf, gpsPtrEntry._posInBuf + 8, gpsRes.offset);
  }

  if (dummyThumbnailBytes && dummyThumbnailBytes.length > 0) {
    const thumbOffsetEntry = makeLongEntry(0x0201, 0);
    const thumbLenEntry = makeLongEntry(0x0202, dummyThumbnailBytes.length);
    const ifd1Res = writeIfd([makeShortEntry(0x0103, 6), thumbOffsetEntry, thumbLenEntry]);
    const thumbOffset = allocate(dummyThumbnailBytes);
    writeUint32LE(ifd1Res.buf, thumbOffsetEntry._posInBuf + 8, thumbOffset);
    writeUint32LE(ifd0Res.buf, ifd0Res.nextFieldOffset, ifd1Res.offset);
  }

  const out = new Uint8Array(cursor);
  // TIFF header: "II", 42, IFD0 offset (8)
  out[0] = 0x49;
  out[1] = 0x49;
  writeUint16LE(out, 2, 42);
  writeUint32LE(out, 4, ifd0Res.offset);

  for (const chunk of chunks) {
    out.set(chunk.data, chunk.offset);
  }
  return out;
}
