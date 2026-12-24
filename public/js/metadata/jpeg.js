// Lossless JPEG segment parser, metadata extractor, stripper, and metadata injector.
// Supports baseline & progressive JPEGs, EXIF (APP1), XMP & Extended XMP (APP1),
// IPTC / Photoshop IRB (APP13), C2PA / JUMBF (APP11), ICC Profile (APP2), COM, and JFIF.

import {
  concatBytes,
  decodeLatin1,
  decodeUtf8,
  encodeAscii,
  encodeUtf8,
  readUint16BE,
  startsWithAscii,
  writeUint16BE,
} from './binary.js';
import { parseExifTiff, prepareExifForTarget } from './exif.js';
import { detectAiSignature, parseXmpXml } from './xmp.js';

const EXIF_PREFIX = encodeAscii('Exif\0\0');
const XMP_PREFIX = encodeAscii('http://ns.adobe.com/xap/1.0/\0');
const EXT_XMP_PREFIX = encodeAscii('http://ns.adobe.com/xmp/extension/\0');

const SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

const IPTC_DATASET_NAMES = {
  5: 'ObjectName',
  25: 'Keywords',
  55: 'DateCreated',
  60: 'TimeCreated',
  80: 'Byline',
  85: 'BylineTitle',
  90: 'City',
  95: 'ProvinceState',
  101: 'Country',
  105: 'Headline',
  110: 'Credit',
  115: 'Source',
  116: 'CopyrightNotice',
  120: 'CaptionAbstract',
};

function markerName(marker) {
  if (marker >= 0xe0 && marker <= 0xef) return `APP${marker - 0xe0}`;
  if (marker === 0xfe) return 'COM';
  if (marker === 0xdb) return 'DQT';
  if (marker === 0xc4) return 'DHT';
  if (marker === 0xdd) return 'DRI';
  if (marker === 0xda) return 'SOS';
  if (marker === 0xd9) return 'EOI';
  if (SOF_MARKERS.has(marker)) return `SOF${marker - 0xc0}`;
  return `0xFF${marker.toString(16).toUpperCase().padStart(2, '0')}`;
}

function classifySegment(marker, payload) {
  if (marker === 0xe0 && startsWithAscii(payload, 'JFIF\0')) {
    return { kind: 'jfif', label: 'APP0 (JFIF)', isMetadata: false };
  }
  if (marker === 0xe1 && startsWithAscii(payload, 'Exif\0\0')) {
    return { kind: 'exif', label: 'APP1 (EXIF)', isMetadata: true };
  }
  if (marker === 0xe1 && startsWithAscii(payload, 'http://ns.adobe.com/xap/1.0/\0')) {
    return { kind: 'xmp', label: 'APP1 (XMP)', isMetadata: true };
  }
  if (marker === 0xe1 && startsWithAscii(payload, 'http://ns.adobe.com/xmp/extension/\0')) {
    return { kind: 'ext_xmp', label: 'APP1 (Extended XMP)', isMetadata: true };
  }
  if (marker === 0xe2 && startsWithAscii(payload, 'ICC_PROFILE\0')) {
    return { kind: 'icc', label: 'APP2 (ICC Color Profile)', isMetadata: false };
  }
  if (marker === 0xe2 && startsWithAscii(payload, 'MPF\0')) {
    return { kind: 'mpf', label: 'APP2 (MPF Multi-Picture)', isMetadata: true };
  }
  if (marker === 0xeb) {
    const isJumbf = startsWithAscii(payload, 'JP', 0) || decodeLatin1(payload.subarray(0, 64)).includes('c2pa');
    return {
      kind: isJumbf ? 'c2pa' : 'app_meta',
      label: isJumbf ? 'APP11 (C2PA / JUMBF Credentials)' : 'APP11 (Metadata)',
      isMetadata: true,
    };
  }
  if (marker === 0xed && startsWithAscii(payload, 'Photoshop 3.0\0')) {
    return { kind: 'iptc', label: 'APP13 (IPTC / Photoshop)', isMetadata: true };
  }
  if (marker === 0xee && startsWithAscii(payload, 'Adobe')) {
    return { kind: 'adobe', label: 'APP14 (Adobe Color)', isMetadata: false };
  }
  if (marker === 0xfe) {
    return { kind: 'comment', label: 'COM (JPEG Comment)', isMetadata: true };
  }
  if (marker >= 0xe1 && marker <= 0xef) {
    return { kind: 'app_meta', label: `${markerName(marker)} (Metadata)`, isMetadata: true };
  }
  return { kind: 'image', label: markerName(marker), isMetadata: false };
}

function parseIptcFromApp13(payload) {
  const entries = [];
  if (!startsWithAscii(payload, 'Photoshop 3.0\0')) return entries;
  let pos = 14;
  while (pos + 12 <= payload.length) {
    if (!startsWithAscii(payload, '8BIM', pos)) break;
    const resourceId = readUint16BE(payload, pos + 4);
    const nameLen = payload[pos + 6];
    const paddedNameLen = (nameLen + 1) % 2 === 0 ? nameLen + 1 : nameLen + 2;
    const sizePos = pos + 6 + paddedNameLen;
    if (sizePos + 4 > payload.length) break;
    const size =
      ((payload[sizePos] << 24) |
        (payload[sizePos + 1] << 16) |
        (payload[sizePos + 2] << 8) |
        payload[sizePos + 3]) >>>
      0;
    const dataStart = sizePos + 4;
    const dataEnd = Math.min(payload.length, dataStart + size);

    if (resourceId === 0x0404) {
      // IPTC-NAA IIM record
      let p = dataStart;
      while (p + 5 <= dataEnd) {
        if (payload[p] !== 0x1c) {
          p++;
          continue;
        }
        const record = payload[p + 1];
        const dataset = payload[p + 2];
        const dsLen = readUint16BE(payload, p + 3);
        const valStart = p + 5;
        const valEnd = Math.min(dataEnd, valStart + dsLen);
        if (record === 2 && dsLen > 0 && !(dsLen & 0x8000)) {
          const val = decodeUtf8(payload.subarray(valStart, valEnd)).trim();
          if (val) {
            const name = IPTC_DATASET_NAMES[dataset] || `IPTC_2:${dataset}`;
            const isAi = detectAiSignature(name, val);
            entries.push({
              group: isAi ? 'AI / Credentials' : 'IPTC',
              tag: name,
              value: val,
              isAiIndicator: isAi,
            });
          }
        }
        p = valEnd;
      }
    }

    pos = dataEnd + (size % 2);
  }
  return entries;
}

/**
 * Parses a JPEG file into ordered segments including entropy-coded SOS scan blocks.
 */
export function parseJpegSegments(bytes) {
  if (!bytes || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new Error('Not a valid JPEG image.');
  }

  const segments = [];
  let width = null;
  let height = null;
  let offset = 2;

  while (offset < bytes.length) {
    // Advance to next 0xFF marker prefix
    if (bytes[offset] !== 0xff) {
      // Unexpected trailing or stray bytes before marker
      break;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset++;
    }
    if (offset >= bytes.length) break;

    const marker = bytes[offset++];
    if (marker === 0x00) continue;

    if (marker === 0xd9) {
      // EOI
      if (offset < bytes.length) {
        segments.push({
          marker: 0xd9,
          kind: 'eoi',
          label: 'EOI',
          isMetadata: false,
          payload: new Uint8Array(0),
        });
        segments.push({
          marker: -1,
          kind: 'trailer',
          label: 'Trailing Data (after EOI)',
          isMetadata: true,
          payload: bytes.subarray(offset),
        });
      }
      break;
    }

    // Standalone markers with no length field
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      segments.push({
        marker,
        kind: 'image',
        label: markerName(marker),
        isMetadata: false,
        standalone: true,
        payload: new Uint8Array(0),
      });
      continue;
    }

    if (offset + 2 > bytes.length) break;
    const len = readUint16BE(bytes, offset);
    if (len < 2 || offset + len > bytes.length) break;

    if (marker === 0xda) {
      // Start of Scan (SOS): header + entropy-coded scan data until next non-stuffed/non-RST marker
      const scanBlockStart = offset - 2; // FF DA
      let p = offset + len;
      let nextMarkerPos = bytes.length;

      while (p < bytes.length - 1) {
        if (bytes[p] === 0xff) {
          const ffStart = p;
          while (p < bytes.length && bytes[p] === 0xff) p++;
          if (p >= bytes.length) break;
          const next = bytes[p];
          if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
            p++;
            continue;
          }
          nextMarkerPos = ffStart;
          break;
        }
        p++;
      }

      segments.push({
        marker: 0xda,
        kind: 'sos',
        label: 'SOS (Image Scan Data)',
        isMetadata: false,
        rawBlock: bytes.subarray(scanBlockStart, nextMarkerPos),
        payload: bytes.subarray(offset + 2, offset + len),
      });
      offset = nextMarkerPos;
      continue;
    }

    const payload = bytes.subarray(offset + 2, offset + len);
    if (SOF_MARKERS.has(marker) && payload.length >= 5) {
      height = readUint16BE(payload, 1);
      width = readUint16BE(payload, 3);
    }

    const info = classifySegment(marker, payload);
    segments.push({
      marker,
      kind: info.kind,
      label: info.label,
      isMetadata: info.isMetadata,
      payload,
    });

    offset += len;
  }

  return { width, height, segments };
}

function buildJpegSegment(marker, payload) {
  const len = payload.length + 2;
  if (len > 0xffff) {
    throw new Error(`JPEG segment 0xFF${marker.toString(16)} exceeds 65535 bytes.`);
  }
  const out = new Uint8Array(2 + len);
  out[0] = 0xff;
  out[1] = marker;
  writeUint16BE(out, 2, len);
  out.set(payload, 4);
  return out;
}

function sanitizeJfifPayload(payload) {
  // Strip any optional embedded JFIF thumbnail (bytes beyond byte 14)
  if (payload.length > 14 && startsWithAscii(payload, 'JFIF\0')) {
    const clean = payload.slice(0, 14);
    clean[12] = 0; // Xthumbnail = 0
    clean[13] = 0; // Ythumbnail = 0
    return clean;
  }
  return payload;
}

export function inspectJpeg(bytes) {
  const { width, height, segments } = parseJpegSegments(bytes);
  const tags = [];
  const structure = [];
  let summary = {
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
  };
  let hasExif = false;
  let hasXmp = false;
  let hasIptc = false;
  let hasC2pa = false;
  let hasIcc = false;
  let hasEmbeddedThumbnail = false;
  let aiIndicatorCount = 0;
  let metadataBytes = 0;

  for (const seg of segments) {
    const size = seg.rawBlock ? seg.rawBlock.length : seg.payload.length + 4;
    if (seg.kind !== 'eoi') {
      structure.push({
        type: seg.label,
        bytes: size,
        isMetadata: seg.isMetadata,
        kind: seg.kind,
      });
    }
    if (seg.isMetadata) {
      metadataBytes += size;
    }

    if (seg.kind === 'icc') {
      hasIcc = true;
    } else if (seg.kind === 'exif') {
      hasExif = true;
      const exif = parseExifTiff(seg.payload.subarray(6));
      if (exif.valid) {
        summary = { ...summary, ...exif.summary };
        if (exif.hasThumbnail) hasEmbeddedThumbnail = true;
        for (const t of exif.tags) {
          if (t.isAiIndicator) aiIndicatorCount++;
          tags.push(t);
        }
      }
    } else if (seg.kind === 'xmp') {
      hasXmp = true;
      const xml = decodeUtf8(seg.payload.subarray(XMP_PREFIX.length));
      const xmpTags = parseXmpXml(xml);
      for (const t of xmpTags) {
        if (t.isAiIndicator) aiIndicatorCount++;
        tags.push(t);
      }
    } else if (seg.kind === 'iptc') {
      hasIptc = true;
      const iptcTags = parseIptcFromApp13(seg.payload);
      if (iptcTags.length === 0) {
        tags.push({
          group: 'IPTC',
          tag: 'Photoshop IRB',
          value: `Binary (${seg.payload.length} bytes)`,
          isAiIndicator: false,
        });
      } else {
        for (const t of iptcTags) {
          if (t.isAiIndicator) aiIndicatorCount++;
          tags.push(t);
        }
      }
    } else if (seg.kind === 'c2pa') {
      hasC2pa = true;
      aiIndicatorCount++;
      tags.push({
        group: 'AI / Credentials',
        tag: 'C2PA / JUMBF Manifest',
        value: `Content Credentials block (${seg.payload.length} bytes)`,
        isAiIndicator: true,
      });
    } else if (seg.kind === 'comment') {
      const comment = decodeUtf8(seg.payload).trim();
      if (comment) {
        const isAi = detectAiSignature('Comment', comment);
        if (isAi) aiIndicatorCount++;
        tags.push({
          group: isAi ? 'AI / Credentials' : 'Comment',
          tag: 'JPEG Comment',
          value: comment,
          isAiIndicator: isAi,
        });
      }
    } else if (seg.kind === 'mpf') {
      tags.push({
        group: 'Container',
        tag: 'MPF Multi-Picture',
        value: `${seg.payload.length} bytes`,
        isAiIndicator: false,
      });
    } else if (seg.kind === 'trailer') {
      tags.push({
        group: 'Container',
        tag: 'Trailing Data after EOI',
        value: `${seg.payload.length} bytes`,
        isAiIndicator: false,
      });
    }
  }

  return {
    format: 'jpeg',
    width,
    height,
    byteSize: bytes.length,
    metadataBytes,
    hasMetadata: metadataBytes > 0 || tags.length > 0,
    hasExif,
    hasXmp,
    hasIptc,
    hasC2pa,
    hasIcc,
    hasEmbeddedThumbnail,
    aiIndicatorCount,
    tagCount: tags.length,
    tags,
    summary,
    structure,
  };
}

/**
 * Extracts raw binary metadata blocks from a JPEG for lossless transfer.
 */
export function extractJpegMetadataBundle(bytes) {
  const { segments } = parseJpegSegments(bytes);
  let exifTiff = null;
  let xmpXml = null;
  const extendedXmpPayloads = [];
  const iptcPayloads = [];
  const iccPayloads = [];
  const comments = [];

  for (const seg of segments) {
    if (seg.kind === 'exif' && !exifTiff) {
      exifTiff = new Uint8Array(seg.payload.subarray(EXIF_PREFIX.length));
    } else if (seg.kind === 'xmp' && !xmpXml) {
      xmpXml = decodeUtf8(seg.payload.subarray(XMP_PREFIX.length));
    } else if (seg.kind === 'ext_xmp') {
      extendedXmpPayloads.push(new Uint8Array(seg.payload));
    } else if (seg.kind === 'iptc') {
      iptcPayloads.push(new Uint8Array(seg.payload));
    } else if (seg.kind === 'icc') {
      iccPayloads.push(new Uint8Array(seg.payload));
    } else if (seg.kind === 'comment') {
      comments.push(new Uint8Array(seg.payload));
    }
  }

  return {
    sourceFormat: 'jpeg',
    exifTiff,
    xmpXml,
    extendedXmpPayloads,
    iptcPayloads,
    iccPayloads,
    comments,
  };
}

/**
 * Losslessly strips ALL metadata from a JPEG while keeping exact pixel scan data intact.
 */
export function stripJpegMetadata(bytes, { keepColorProfile = true } = {}) {
  const { segments } = parseJpegSegments(bytes);
  const parts = [new Uint8Array([0xff, 0xd8])];

  for (const seg of segments) {
    if (seg.kind === 'eoi' || seg.kind === 'trailer') continue;
    if (seg.isMetadata) continue;
    if (seg.kind === 'icc' && !keepColorProfile) continue;

    if (seg.kind === 'sos' && seg.rawBlock) {
      parts.push(seg.rawBlock);
    } else if (seg.standalone) {
      parts.push(new Uint8Array([0xff, seg.marker]));
    } else if (seg.kind === 'jfif') {
      parts.push(buildJpegSegment(seg.marker, sanitizeJfifPayload(seg.payload)));
    } else {
      parts.push(buildJpegSegment(seg.marker, seg.payload));
    }
  }

  parts.push(new Uint8Array([0xff, 0xd9]));
  return concatBytes(parts);
}

/**
 * Losslessly strips existing metadata from a target JPEG and injects the provided
 * metadata bundle (EXIF, XMP, Extended XMP, IPTC).
 */
export function injectJpegMetadata(
  targetJpegBytes,
  bundle,
  {
    stripThumbnail = true,
    syncDimensions = true,
    keepColorProfile = true,
    copyIptc = true,
    copyXmp = true,
  } = {}
) {
  const { width, height, segments } = parseJpegSegments(targetJpegBytes);
  const parts = [new Uint8Array([0xff, 0xd8])];

  // Keep JFIF first if present
  const jfifSeg = segments.find((s) => s.kind === 'jfif');
  if (jfifSeg) {
    parts.push(buildJpegSegment(0xe0, sanitizeJfifPayload(jfifSeg.payload)));
  }

  const injectedTypes = [];

  if (bundle?.exifTiff && bundle.exifTiff.length >= 8) {
    const cleanTiff = prepareExifForTarget(bundle.exifTiff, {
      stripThumbnail,
      syncDimensions,
      targetWidth: width,
      targetHeight: height,
    });
    const exifPayload = concatBytes([EXIF_PREFIX, cleanTiff]);
    if (exifPayload.length + 2 <= 0xffff) {
      parts.push(buildJpegSegment(0xe1, exifPayload));
      injectedTypes.push('EXIF');
    }
  }

  if (copyXmp && bundle?.xmpXml) {
    const xmpBytes = encodeUtf8(bundle.xmpXml);
    const xmpPayload = concatBytes([XMP_PREFIX, xmpBytes]);
    if (xmpPayload.length + 2 <= 0xffff) {
      parts.push(buildJpegSegment(0xe1, xmpPayload));
      injectedTypes.push('XMP');
    }
    if (bundle.extendedXmpPayloads?.length) {
      for (const ext of bundle.extendedXmpPayloads) {
        if (ext.length + 2 <= 0xffff) {
          parts.push(buildJpegSegment(0xe1, ext));
        }
      }
    }
  }

  if (copyIptc && bundle?.iptcPayloads?.length) {
    for (const iptc of bundle.iptcPayloads) {
      if (iptc.length + 2 <= 0xffff) {
        parts.push(buildJpegSegment(0xed, iptc));
      }
    }
    injectedTypes.push('IPTC');
  }

  // Append all non-metadata image segments (including target's ICC profile if kept)
  for (const seg of segments) {
    if (seg.kind === 'jfif' || seg.kind === 'eoi' || seg.kind === 'trailer') continue;
    if (seg.isMetadata) continue;
    if (seg.kind === 'icc' && !keepColorProfile) continue;

    if (seg.kind === 'sos' && seg.rawBlock) {
      parts.push(seg.rawBlock);
    } else if (seg.standalone) {
      parts.push(new Uint8Array([0xff, seg.marker]));
    } else {
      parts.push(buildJpegSegment(seg.marker, seg.payload));
    }
  }

  parts.push(new Uint8Array([0xff, 0xd9]));
  return {
    bytes: concatBytes(parts),
    injectedTypes,
  };
}
