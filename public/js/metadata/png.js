// Lossless PNG chunk parser, metadata extractor, stripper, and eXIf + XMP injector.
// Supports tEXt, zTXt (deflate), iTXt (UTF-8 / XMP), eXIf (TIFF), tIME, and caBX (C2PA).

import {
  concatBytes,
  crc32Parts,
  decodeLatin1,
  decodeUtf8,
  encodeAscii,
  encodeUtf8,
  inflateZlib,
  readUint16BE,
  readUint32BE,
  writeUint32BE,
} from './binary.js';
import { parseExifTiff, prepareExifForTarget } from './exif.js';
import { detectAiSignature, parseXmpXml } from './xmp.js';

const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const ESSENTIAL_CHUNKS = new Set([
  'IHDR',
  'PLTE',
  'tRNS',
  'acTL',
  'fcTL',
  'fdAT',
  'IDAT',
  'IEND',
]);

const COLOR_CHUNKS = new Set([
  'sRGB',
  'gAMA',
  'cHRM',
  'iCCP',
  'cICP',
  'mDCv',
  'cLLi',
  'bKGD',
  'pHYs',
]);

export function parsePngChunks(bytes) {
  if (!bytes || bytes.length < 24) {
    throw new Error('Not a valid PNG image.');
  }
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIG[i]) {
      throw new Error('Invalid PNG signature.');
    }
  }

  const chunks = [];
  let width = null;
  let height = null;
  let pos = 8;

  while (pos + 12 <= bytes.length) {
    const length = readUint32BE(bytes, pos);
    const type = decodeLatin1(bytes.subarray(pos + 4, pos + 8));
    const dataStart = pos + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) break;

    const data = bytes.subarray(dataStart, dataEnd);
    const rawChunk = bytes.subarray(pos, dataEnd + 4);

    if (type === 'IHDR' && data.length >= 8) {
      width = readUint32BE(data, 0);
      height = readUint32BE(data, 4);
    }

    const isEssential = ESSENTIAL_CHUNKS.has(type);
    const isColor = COLOR_CHUNKS.has(type);
    chunks.push({
      type,
      length,
      data,
      rawChunk,
      isEssential,
      isColor,
      isMetadata: !isEssential && !isColor,
    });

    pos = dataEnd + 4;
    if (type === 'IEND') break;
  }

  return { width, height, chunks };
}

export function buildPngChunk(typeStr, data) {
  const typeBytes = encodeAscii(typeStr);
  const out = new Uint8Array(12 + data.length);
  writeUint32BE(out, 0, data.length);
  out.set(typeBytes, 4);
  out.set(data, 8);
  const checksum = crc32Parts([typeBytes, data]);
  writeUint32BE(out, 8 + data.length, checksum);
  return out;
}

function findNullByte(bytes, start = 0) {
  for (let i = start; i < bytes.length; i++) {
    if (bytes[i] === 0) return i;
  }
  return -1;
}

async function decodeTextChunk(chunk) {
  const { type, data } = chunk;
  const nullIdx = findNullByte(data, 0);
  if (nullIdx === -1) return null;
  const keyword = decodeLatin1(data.subarray(0, nullIdx));

  if (type === 'tEXt') {
    const text = decodeLatin1(data.subarray(nullIdx + 1));
    return { keyword, text };
  }

  if (type === 'zTXt') {
    const compMethod = data[nullIdx + 1];
    if (compMethod !== 0) return { keyword, text: `(Compressed ${data.length} bytes)` };
    const inflated = await inflateZlib(data.subarray(nullIdx + 2));
    return {
      keyword,
      text: inflated ? decodeLatin1(inflated) : `(Compressed ${data.length} bytes)`,
    };
  }

  if (type === 'iTXt') {
    const compFlag = data[nullIdx + 1];
    const compMethod = data[nullIdx + 2];
    const langEnd = findNullByte(data, nullIdx + 3);
    if (langEnd === -1) return null;
    const transEnd = findNullByte(data, langEnd + 1);
    if (transEnd === -1) return null;
    const rawText = data.subarray(transEnd + 1);
    if (compFlag === 1 && compMethod === 0) {
      const inflated = await inflateZlib(rawText);
      return {
        keyword,
        text: inflated ? decodeUtf8(inflated) : `(Compressed ${rawText.length} bytes)`,
      };
    }
    return { keyword, text: decodeUtf8(rawText) };
  }

  return null;
}

export async function inspectPng(bytes) {
  const { width, height, chunks } = parsePngChunks(bytes);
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
    const totalChunkSize = chunk.length + 12;
    structure.push({
      type: chunk.type,
      bytes: totalChunkSize,
      isMetadata: chunk.isMetadata,
      kind: chunk.isMetadata ? 'metadata' : chunk.isColor ? 'color' : 'image',
    });

    if (chunk.type === 'iCCP' || chunk.type === 'sRGB') {
      hasIcc = true;
    }

    if (chunk.isMetadata) {
      metadataBytes += totalChunkSize;
    }

    if (chunk.type === 'eXIf') {
      hasExif = true;
      const exif = parseExifTiff(chunk.data);
      if (exif.valid) {
        summary = { ...summary, ...exif.summary };
        if (exif.hasThumbnail) hasEmbeddedThumbnail = true;
        for (const t of exif.tags) {
          if (t.isAiIndicator) aiIndicatorCount++;
          tags.push(t);
        }
      }
    } else if (chunk.type === 'tEXt' || chunk.type === 'zTXt' || chunk.type === 'iTXt') {
      const decoded = await decodeTextChunk(chunk);
      if (!decoded) continue;
      if (decoded.keyword === 'XML:com.adobe.xmp') {
        hasXmp = true;
        const xmpTags = parseXmpXml(decoded.text);
        for (const t of xmpTags) {
          if (t.isAiIndicator) aiIndicatorCount++;
          tags.push(t);
        }
      } else {
        const isAi = detectAiSignature(decoded.keyword, decoded.text);
        if (isAi) aiIndicatorCount++;
        const preview =
          decoded.text.length > 500 ? `${decoded.text.slice(0, 500)}...` : decoded.text;
        tags.push({
          group: isAi ? 'AI / Credentials' : 'PNG Text',
          tag: decoded.keyword,
          value: preview,
          isAiIndicator: isAi,
        });
        if (decoded.keyword.toLowerCase() === 'software' && !summary.software) {
          summary.software = preview;
        }
      }
    } else if (chunk.type === 'tIME' && chunk.data.length === 7) {
      const y = readUint16BE(chunk.data, 0);
      const m = String(chunk.data[2]).padStart(2, '0');
      const d = String(chunk.data[3]).padStart(2, '0');
      const hh = String(chunk.data[4]).padStart(2, '0');
      const mm = String(chunk.data[5]).padStart(2, '0');
      const ss = String(chunk.data[6]).padStart(2, '0');
      const formatted = `${y}:${m}:${d} ${hh}:${mm}:${ss}`;
      if (!summary.dateTime) summary.dateTime = formatted;
      tags.push({
        group: 'PNG Metadata',
        tag: 'tIME (Last Modified)',
        value: formatted,
        isAiIndicator: false,
      });
    } else if (chunk.type === 'caBX' || chunk.type.toLowerCase() === 'c2pa') {
      hasC2pa = true;
      aiIndicatorCount++;
      tags.push({
        group: 'AI / Credentials',
        tag: `PNG ${chunk.type} (C2PA Content Credentials)`,
        value: `Content Credentials chunk (${chunk.length} bytes)`,
        isAiIndicator: true,
      });
    } else if (chunk.isMetadata) {
      tags.push({
        group: 'PNG Metadata',
        tag: `Chunk ${chunk.type}`,
        value: `${chunk.length} bytes`,
        isAiIndicator: false,
      });
    }
  }

  return {
    format: 'png',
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

export async function extractPngMetadataBundle(bytes) {
  const { chunks } = parsePngChunks(bytes);
  let exifTiff = null;
  let xmpXml = null;

  for (const chunk of chunks) {
    if (chunk.type === 'eXIf' && !exifTiff) {
      exifTiff = new Uint8Array(chunk.data);
    } else if (chunk.type === 'iTXt' && !xmpXml) {
      const decoded = await decodeTextChunk(chunk);
      if (decoded && decoded.keyword === 'XML:com.adobe.xmp') {
        xmpXml = decoded.text;
      }
    }
  }

  return {
    sourceFormat: 'png',
    exifTiff,
    xmpXml,
    extendedXmpPayloads: [],
    iptcPayloads: [],
    iccPayloads: [],
    comments: [],
  };
}

/**
 * Losslessly removes ALL metadata chunks (tEXt, zTXt, iTXt, eXIf, tIME, caBX, etc.) from a PNG.
 */
export function stripPngMetadata(bytes, { keepColorProfile = true } = {}) {
  const { chunks } = parsePngChunks(bytes);
  const parts = [PNG_SIG];

  for (const chunk of chunks) {
    if (chunk.isEssential) {
      parts.push(chunk.rawChunk);
    } else if (chunk.isColor && keepColorProfile) {
      parts.push(chunk.rawChunk);
    }
  }

  return concatBytes(parts);
}

/**
 * Losslessly strips existing metadata from a PNG and injects EXIF (`eXIf`) + XMP (`iTXt`)
 * immediately before the first `IDAT` chunk.
 */
export function injectPngMetadata(
  targetPngBytes,
  bundle,
  {
    stripThumbnail = true,
    syncDimensions = true,
    keepColorProfile = true,
    copyXmp = true,
  } = {}
) {
  const { width, height, chunks } = parsePngChunks(targetPngBytes);
  const parts = [PNG_SIG];
  const injectedTypes = [];
  let inserted = false;

  const insertMetaChunks = () => {
    if (inserted) return;
    inserted = true;
    if (bundle?.exifTiff && bundle.exifTiff.length >= 8) {
      const cleanTiff = prepareExifForTarget(bundle.exifTiff, {
        stripThumbnail,
        syncDimensions,
        targetWidth: width,
        targetHeight: height,
      });
      parts.push(buildPngChunk('eXIf', cleanTiff));
      injectedTypes.push('EXIF');
    }
    if (copyXmp && bundle?.xmpXml) {
      const prefix = encodeAscii('XML:com.adobe.xmp\0\0\0\0\0');
      const xmlBytes = encodeUtf8(bundle.xmpXml);
      parts.push(buildPngChunk('iTXt', concatBytes([prefix, xmlBytes])));
      injectedTypes.push('XMP');
    }
  };

  for (const chunk of chunks) {
    if (chunk.type === 'IDAT' || chunk.type === 'IEND') {
      insertMetaChunks();
    }
    if (chunk.isEssential) {
      parts.push(chunk.rawChunk);
    } else if (chunk.isColor && keepColorProfile) {
      parts.push(chunk.rawChunk);
    }
  }

  return {
    bytes: concatBytes(parts),
    injectedTypes,
  };
}
