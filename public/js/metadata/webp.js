// Lossless WebP RIFF container parser, metadata extractor, stripper, and EXIF/XMP injector.

import {
  concatBytes,
  decodeLatin1,
  decodeUtf8,
  encodeAscii,
  encodeUtf8,
  readUint16LE,
  readUint32LE,
  startsWithAscii,
  writeUint32LE,
} from './binary.js';
import { parseExifTiff, prepareExifForTarget } from './exif.js';
import { parseXmpXml } from './xmp.js';

const VISUAL_CHUNKS = new Set(['VP8 ', 'VP8L', 'ALPH', 'ANIM', 'ANMF']);

function extractDimensionsAndAlpha(chunks) {
  let width = null;
  let height = null;
  let hasAlpha = false;
  let hasAnim = false;

  for (const chunk of chunks) {
    if (chunk.fourCC === 'VP8X' && chunk.data.length >= 10) {
      const flags = chunk.data[0];
      hasAlpha = Boolean(flags & 0x10);
      hasAnim = Boolean(flags & 0x02);
      width = 1 + (chunk.data[4] | (chunk.data[5] << 8) | (chunk.data[6] << 16));
      height = 1 + (chunk.data[7] | (chunk.data[8] << 8) | (chunk.data[9] << 16));
    } else if (chunk.fourCC === 'ALPH') {
      hasAlpha = true;
    } else if (chunk.fourCC === 'ANIM') {
      hasAnim = true;
    } else if (chunk.fourCC === 'VP8 ' && chunk.data.length >= 10 && width === null) {
      if (chunk.data[3] === 0x9d && chunk.data[4] === 0x01 && chunk.data[5] === 0x2a) {
        width = readUint16LE(chunk.data, 6) & 0x3fff;
        height = readUint16LE(chunk.data, 8) & 0x3fff;
      }
    } else if (chunk.fourCC === 'VP8L' && chunk.data.length >= 5 && width === null) {
      if (chunk.data[0] === 0x2f) {
        const bits = readUint32LE(chunk.data, 1);
        width = (bits & 0x3fff) + 1;
        height = ((bits >>> 14) & 0x3fff) + 1;
        if ((bits >>> 28) & 1) hasAlpha = true;
      }
    }
  }

  return { width, height, hasAlpha, hasAnim };
}

export function parseWebpChunks(bytes) {
  if (
    !bytes ||
    bytes.length < 12 ||
    !startsWithAscii(bytes, 'RIFF', 0) ||
    !startsWithAscii(bytes, 'WEBP', 8)
  ) {
    throw new Error('Not a valid WebP image.');
  }

  const chunks = [];
  let pos = 12;

  while (pos + 8 <= bytes.length) {
    const fourCC = decodeLatin1(bytes.subarray(pos, pos + 4));
    const size = readUint32LE(bytes, pos + 4);
    const dataStart = pos + 8;
    const dataEnd = Math.min(bytes.length, dataStart + size);
    const data = bytes.subarray(dataStart, dataEnd);
    const isVisual = VISUAL_CHUNKS.has(fourCC) || fourCC === 'VP8X';
    const isColor = fourCC === 'ICCP';

    chunks.push({
      fourCC,
      size,
      data,
      isVisual,
      isColor,
      isMetadata: !isVisual && !isColor,
    });

    pos = dataStart + size + (size % 2);
  }

  const info = extractDimensionsAndAlpha(chunks);
  return { ...info, chunks };
}

function buildWebpChunk(fourCC, data) {
  const pad = data.length % 2;
  const out = new Uint8Array(8 + data.length + pad);
  out.set(encodeAscii(fourCC), 0);
  writeUint32LE(out, 4, data.length);
  out.set(data, 8);
  return out;
}

function buildVp8xChunk({ width, height, hasIcc, hasAlpha, hasExif, hasXmp, hasAnim }) {
  const data = new Uint8Array(10);
  let flags = 0;
  if (hasIcc) flags |= 0x20;
  if (hasAlpha) flags |= 0x10;
  if (hasExif) flags |= 0x08;
  if (hasXmp) flags |= 0x04;
  if (hasAnim) flags |= 0x02;
  data[0] = flags;

  const w = Math.max(0, (width || 1) - 1);
  const h = Math.max(0, (height || 1) - 1);
  data[4] = w & 0xff;
  data[5] = (w >>> 8) & 0xff;
  data[6] = (w >>> 16) & 0xff;
  data[7] = h & 0xff;
  data[8] = (h >>> 8) & 0xff;
  data[9] = (h >>> 16) & 0xff;
  return buildWebpChunk('VP8X', data);
}

function wrapRiffWebp(chunkBuffers) {
  let payloadSize = 4; // "WEBP"
  for (const buf of chunkBuffers) {
    payloadSize += buf.length;
  }
  const header = new Uint8Array(12);
  header.set(encodeAscii('RIFF'), 0);
  writeUint32LE(header, 4, payloadSize);
  header.set(encodeAscii('WEBP'), 8);
  return concatBytes([header, ...chunkBuffers]);
}

function unwrapWebpExifPayload(data) {
  // Some tools write "Exif\0\0" before TIFF header in WebP EXIF chunks; normalize cleanly
  if (startsWithAscii(data, 'Exif\0\0', 0)) {
    return data.subarray(6);
  }
  return data;
}

export function inspectWebp(bytes) {
  const { width, height, chunks } = parseWebpChunks(bytes);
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
  let hasC2pa = false;
  let hasIcc = false;
  let hasEmbeddedThumbnail = false;
  let aiIndicatorCount = 0;
  let metadataBytes = 0;

  for (const chunk of chunks) {
    const chunkBytes = 8 + chunk.size + (chunk.size % 2);
    structure.push({
      type: chunk.fourCC.trim(),
      bytes: chunkBytes,
      isMetadata: chunk.isMetadata,
      kind: chunk.isMetadata ? 'metadata' : chunk.isColor ? 'color' : 'image',
    });

    if (chunk.fourCC === 'ICCP') hasIcc = true;
    if (chunk.isMetadata) metadataBytes += chunkBytes;

    if (chunk.fourCC === 'EXIF') {
      hasExif = true;
      const exif = parseExifTiff(unwrapWebpExifPayload(chunk.data));
      if (exif.valid) {
        summary = { ...summary, ...exif.summary };
        if (exif.hasThumbnail) hasEmbeddedThumbnail = true;
        for (const t of exif.tags) {
          if (t.isAiIndicator) aiIndicatorCount++;
          tags.push(t);
        }
      }
    } else if (chunk.fourCC === 'XMP ') {
      hasXmp = true;
      const xml = decodeUtf8(chunk.data);
      const xmpTags = parseXmpXml(xml);
      for (const t of xmpTags) {
        if (t.isAiIndicator) aiIndicatorCount++;
        tags.push(t);
      }
    } else if (chunk.isMetadata) {
      const isC2pa = chunk.fourCC.toUpperCase().includes('C2PA') || chunk.fourCC === 'JUMB';
      if (isC2pa) {
        hasC2pa = true;
        aiIndicatorCount++;
      }
      tags.push({
        group: isC2pa ? 'AI / Credentials' : 'WebP Metadata',
        tag: `Chunk ${chunk.fourCC.trim()}`,
        value: `${chunk.size} bytes`,
        isAiIndicator: isC2pa,
      });
    }
  }

  return {
    format: 'webp',
    width,
    height,
    byteSize: bytes.length,
    metadataBytes,
    hasMetadata: metadataBytes > 0 || tags.length > 0,
    hasExif,
    hasXmp,
    hasIptc: false,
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

export function extractWebpMetadataBundle(bytes) {
  const { chunks } = parseWebpChunks(bytes);
  let exifTiff = null;
  let xmpXml = null;

  for (const chunk of chunks) {
    if (chunk.fourCC === 'EXIF' && !exifTiff) {
      exifTiff = new Uint8Array(unwrapWebpExifPayload(chunk.data));
    } else if (chunk.fourCC === 'XMP ' && !xmpXml) {
      xmpXml = decodeUtf8(chunk.data);
    }
  }

  return {
    sourceFormat: 'webp',
    exifTiff,
    xmpXml,
    extendedXmpPayloads: [],
    iptcPayloads: [],
    iccPayloads: [],
    comments: [],
  };
}

/**
 * Losslessly strips EXIF, XMP, and C2PA metadata chunks from a WebP file.
 */
export function stripWebpMetadata(bytes, { keepColorProfile = true } = {}) {
  const { width, height, hasAlpha, hasAnim, chunks } = parseWebpChunks(bytes);
  const iccChunks = keepColorProfile ? chunks.filter((c) => c.fourCC === 'ICCP') : [];
  const visualChunks = chunks.filter((c) => VISUAL_CHUNKS.has(c.fourCC));

  const needsVp8x =
    iccChunks.length > 0 ||
    hasAnim ||
    visualChunks.some((c) => c.fourCC === 'ALPH') ||
    visualChunks.length > 1;

  const outChunks = [];
  if (needsVp8x && width && height) {
    outChunks.push(
      buildVp8xChunk({
        width,
        height,
        hasIcc: iccChunks.length > 0,
        hasAlpha,
        hasExif: false,
        hasXmp: false,
        hasAnim,
      })
    );
  }
  for (const c of iccChunks) outChunks.push(buildWebpChunk('ICCP', c.data));
  for (const c of visualChunks) outChunks.push(buildWebpChunk(c.fourCC, c.data));

  return wrapRiffWebp(outChunks);
}

/**
 * Losslessly strips existing metadata from a WebP and injects EXIF + XMP chunks
 * using a properly flagged VP8X extended container header.
 */
export function injectWebpMetadata(
  targetWebpBytes,
  bundle,
  {
    stripThumbnail = true,
    syncDimensions = true,
    keepColorProfile = true,
    copyXmp = true,
  } = {}
) {
  const { width, height, hasAlpha, hasAnim, chunks } = parseWebpChunks(targetWebpBytes);
  const iccChunks = keepColorProfile ? chunks.filter((c) => c.fourCC === 'ICCP') : [];
  const visualChunks = chunks.filter((c) => VISUAL_CHUNKS.has(c.fourCC));

  let cleanExif = null;
  if (bundle?.exifTiff && bundle.exifTiff.length >= 8) {
    cleanExif = prepareExifForTarget(bundle.exifTiff, {
      stripThumbnail,
      syncDimensions,
      targetWidth: width,
      targetHeight: height,
    });
  }
  const xmpBytes = copyXmp && bundle?.xmpXml ? encodeUtf8(bundle.xmpXml) : null;

  const injectedTypes = [];
  if (cleanExif) injectedTypes.push('EXIF');
  if (xmpBytes) injectedTypes.push('XMP');

  const needsVp8x =
    Boolean(cleanExif) ||
    Boolean(xmpBytes) ||
    iccChunks.length > 0 ||
    hasAnim ||
    visualChunks.some((c) => c.fourCC === 'ALPH') ||
    visualChunks.length > 1;

  const outChunks = [];
  if (needsVp8x && width && height) {
    outChunks.push(
      buildVp8xChunk({
        width,
        height,
        hasIcc: iccChunks.length > 0,
        hasAlpha,
        hasExif: Boolean(cleanExif),
        hasXmp: Boolean(xmpBytes),
        hasAnim,
      })
    );
  }
  for (const c of iccChunks) outChunks.push(buildWebpChunk('ICCP', c.data));
  for (const c of visualChunks) outChunks.push(buildWebpChunk(c.fourCC, c.data));
  if (cleanExif) outChunks.push(buildWebpChunk('EXIF', cleanExif));
  if (xmpBytes) outChunks.push(buildWebpChunk('XMP ', xmpBytes));

  return {
    bytes: wrapRiffWebp(outChunks),
    injectedTypes,
  };
}
