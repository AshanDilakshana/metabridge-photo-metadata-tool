import test from 'node:test';
import assert from 'node:assert/strict';

import {
  concatBytes,
  crc32,
  encodeAscii,
  encodeUtf8,
  readUint16BE,
  readUint32BE,
  readUint32LE,
  writeUint16BE,
  writeUint32BE,
  writeUint32LE,
} from '../public/js/metadata/binary.js';
import { buildExifTiff, parseExifTiff, prepareExifForTarget } from '../public/js/metadata/exif.js';
import { buildPngChunk, parsePngChunks } from '../public/js/metadata/png.js';
import {
  copyImageMetadata,
  copyImageMetadataMatchingFormat,
  inspectImage,
  stripImageMetadata,
} from '../public/js/metadata/index.js';
import {
  parseDateFromFilename,
  resolveOriginalTimelineDate,
} from '../public/js/metadata/dateUtils.js';
import { createZipArchive } from '../public/js/zip.js';

// Helper: construct a minimal structurally valid JPEG with given dimensions & extra segments
function createMinimalJpeg(width, height, extraSegments = []) {
  const sof0 = new Uint8Array(11);
  sof0[0] = 8; // precision
  writeUint16BE(sof0, 1, height);
  writeUint16BE(sof0, 3, width);
  sof0[5] = 1; // 1 component
  sof0[6] = 1;
  sof0[7] = 0x11;
  sof0[8] = 0;

  const makeSeg = (marker, payload) => {
    const out = new Uint8Array(4 + payload.length);
    out[0] = 0xff;
    out[1] = marker;
    writeUint16BE(out, 2, payload.length + 2);
    out.set(payload, 4);
    return out;
  };

  // Minimal SOS header + entropy bytes (including stuffed 0xFF 0x00)
  const sosHeader = new Uint8Array([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]);
  const scanData = new Uint8Array([0x12, 0x34, 0xff, 0x00, 0x56, 0x78, 0x9a]);

  return concatBytes([
    new Uint8Array([0xff, 0xd8]),
    ...extraSegments.map(([m, p]) => makeSeg(m, p)),
    makeSeg(0xc0, sof0),
    sosHeader,
    scanData,
    new Uint8Array([0xff, 0xd9]),
  ]);
}

// Helper: construct a minimal structurally valid PNG with given dimensions & extra chunks
function createMinimalPng(width, height, extraChunks = []) {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array(13);
  writeUint32BE(ihdr, 0, width);
  writeUint32BE(ihdr, 4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const idat = new Uint8Array([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]);

  return concatBytes([
    sig,
    buildPngChunk('IHDR', ihdr),
    ...extraChunks.map(([type, data]) => buildPngChunk(type, data)),
    buildPngChunk('IDAT', idat),
    buildPngChunk('IEND', new Uint8Array(0)),
  ]);
}

// Helper: construct a minimal structurally valid WebP (VP8L) with optional metadata chunks
function createMinimalWebp(width, height, { hasAlpha = true, exif = null, xmp = null, c2pa = null } = {}) {
  const vp8l = new Uint8Array(9);
  vp8l[0] = 0x2f;
  const packed =
    ((width - 1) & 0x3fff) |
    (((height - 1) & 0x3fff) << 14) |
    ((hasAlpha ? 1 : 0) << 28);
  writeUint32LE(vp8l, 1, packed >>> 0);

  const makeChunk = (fourCC, data) => {
    const pad = data.length % 2;
    const out = new Uint8Array(8 + data.length + pad);
    out.set(encodeAscii(fourCC), 0);
    writeUint32LE(out, 4, data.length);
    out.set(data, 8);
    return out;
  };

  const chunks = [];
  if (exif || xmp || c2pa) {
    const vp8x = new Uint8Array(10);
    vp8x[0] = (hasAlpha ? 0x10 : 0) | (exif ? 0x08 : 0) | (xmp ? 0x04 : 0);
    const w = width - 1;
    const h = height - 1;
    vp8x[4] = w & 0xff;
    vp8x[5] = (w >>> 8) & 0xff;
    vp8x[6] = (w >>> 16) & 0xff;
    vp8x[7] = h & 0xff;
    vp8x[8] = (h >>> 8) & 0xff;
    vp8x[9] = (h >>> 16) & 0xff;
    chunks.push(makeChunk('VP8X', vp8x));
  }
  chunks.push(makeChunk('VP8L', vp8l));
  if (exif) chunks.push(makeChunk('EXIF', exif));
  if (xmp) chunks.push(makeChunk('XMP ', encodeUtf8(xmp)));
  if (c2pa) chunks.push(makeChunk('C2PA', c2pa));

  const body = concatBytes(chunks);
  const header = new Uint8Array(12);
  header.set(encodeAscii('RIFF'), 0);
  writeUint32LE(header, 4, body.length + 4);
  header.set(encodeAscii('WEBP'), 8);
  return concatBytes([header, body]);
}

const SAMPLE_ORIG_EXIF = buildExifTiff({
  make: 'Nikon Corporation',
  model: 'NIKON Z8',
  software: 'Ver.2.01',
  dateTime: '2026:07:21 09:30:12',
  dateTimeOriginal: '2026:07:21 09:30:12',
  artist: 'A. Photographer',
  copyright: '2026 Studio',
  orientation: 6, // Portrait orientation in original
  exposureTime: [1, 250],
  fNumber: [18, 10],
  iso: 400,
  focalLength: [50, 1],
  lensModel: 'NIKKOR Z 50mm f/1.8 S',
  pixelXDimension: 4000,
  pixelYDimension: 3000,
  gps: { lat: 35.6762, lon: 139.6503, altitude: 42.3 },
  // Distinctive thumbnail marker bytes we want completely gone after stripThumbnail
  dummyThumbnailBytes: encodeAscii('SECRET_ORIG_THUMBNAIL_PIXELS_123456'),
});

const SAMPLE_ORIG_XMP = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:CreatorTool="Lightroom 13"><dc:creator><rdf:Seq><rdf:li>A. Photographer</rdf:li></rdf:Seq></dc:creator></rdf:Description></rdf:RDF></x:xmpmeta>`;

test('EXIF builder, parser, thumbnail stripper, and dimension/orientation sync', () => {
  const parsed = parseExifTiff(SAMPLE_ORIG_EXIF);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.summary.make, 'Nikon Corporation');
  assert.equal(parsed.summary.model, 'NIKON Z8');
  assert.equal(parsed.summary.iso, 'ISO 400');
  assert.equal(parsed.summary.aperture, 'f/1.8');
  assert.equal(parsed.summary.shutter, '1/250 s');
  assert.equal(parsed.summary.orientation, 6);
  assert.equal(parsed.hasThumbnail, true);
  assert.ok(parsed.summary.gps.includes('35.6762'));

  const prepared = prepareExifForTarget(SAMPLE_ORIG_EXIF, {
    stripThumbnail: true,
    syncDimensions: true,
    targetWidth: 1024,
    targetHeight: 768,
  });

  // Thumbnail should be detached AND its secret bytes completely truncated/removed
  assert.ok(prepared.length < SAMPLE_ORIG_EXIF.length);
  const rawStr = Buffer.from(prepared).toString('latin1');
  assert.equal(rawStr.includes('SECRET_ORIG_THUMBNAIL'), false);

  const reparsed = parseExifTiff(prepared);
  assert.equal(reparsed.valid, true);
  assert.equal(reparsed.hasThumbnail, false);
  assert.equal(reparsed.summary.make, 'Nikon Corporation');
  assert.equal(reparsed.summary.model, 'NIKON Z8');
  assert.equal(reparsed.summary.orientation, 1);
  assert.ok(reparsed.tags.some((t) => t.tag === 'PixelXDimension' && t.value === '1024'));
  assert.ok(reparsed.tags.some((t) => t.tag === 'PixelYDimension' && t.value === '768'));
  assert.ok(reparsed.summary.gps.includes('139.6503'));
});

test('JPEG: strip AI metadata (EXIF, XMP, C2PA, COM) while keeping ICC profile, then copy Original JPEG -> AI JPEG', async () => {
  const origJpeg = createMinimalJpeg(4000, 3000, [
    [0xe1, concatBytes([encodeAscii('Exif\0\0'), SAMPLE_ORIG_EXIF])],
    [0xe1, concatBytes([encodeAscii('http://ns.adobe.com/xap/1.0/\0'), encodeUtf8(SAMPLE_ORIG_XMP)])],
  ]);

  const aiExif = buildExifTiff({ software: 'Midjourney v6.1' });
  const aiJpeg = createMinimalJpeg(1024, 768, [
    [0xe1, concatBytes([encodeAscii('Exif\0\0'), aiExif])],
    [0xe2, concatBytes([encodeAscii('ICC_PROFILE\0'), new Uint8Array([1, 1, 9, 9, 9])])],
    [0xeb, concatBytes([encodeAscii('JP'), encodeAscii('c2pa.manifest.data')])],
    [0xfe, encodeUtf8('Generated by AI model Flux.1')],
  ]);

  const beforeAi = await inspectImage(aiJpeg);
  assert.equal(beforeAi.format, 'jpeg');
  assert.equal(beforeAi.hasMetadata, true);
  assert.equal(beforeAi.hasC2pa, true);
  assert.equal(beforeAi.hasIcc, true);
  assert.ok(beforeAi.aiIndicatorCount >= 2);

  // Step 1: Strip ALL AI metadata (keep ICC color profile)
  const stripped = stripImageMetadata(aiJpeg, { keepColorProfile: true });
  const afterStrip = await inspectImage(stripped.bytes);
  assert.equal(afterStrip.format, 'jpeg');
  assert.equal(afterStrip.width, 1024);
  assert.equal(afterStrip.height, 768);
  assert.equal(afterStrip.hasMetadata, false);
  assert.equal(afterStrip.tagCount, 0);
  assert.equal(afterStrip.hasC2pa, false);
  assert.equal(afterStrip.hasIcc, true);

  // Step 2: Copy Original JPEG metadata -> stripped AI JPEG
  const copied = await copyImageMetadata(origJpeg, stripped.bytes, {
    stripThumbnail: true,
    syncDimensions: true,
    keepColorProfile: true,
  });
  assert.deepEqual(copied.injectedTypes, ['EXIF', 'XMP']);

  const afterCopy = await inspectImage(copied.bytes);
  assert.equal(afterCopy.width, 1024);
  assert.equal(afterCopy.height, 768);
  assert.equal(afterCopy.hasExif, true);
  assert.equal(afterCopy.hasXmp, true);
  assert.equal(afterCopy.hasC2pa, false);
  assert.equal(afterCopy.hasEmbeddedThumbnail, false);
  assert.equal(afterCopy.aiIndicatorCount, 0);
  assert.equal(afterCopy.summary.make, 'Nikon Corporation');
  assert.equal(afterCopy.summary.model, 'NIKON Z8');
  assert.equal(afterCopy.summary.orientation, 1);
  assert.ok(afterCopy.summary.gps.includes('35.6762'));
});

test('PNG: strip AI prompt/C2PA chunks and copy Original JPEG EXIF+XMP -> AI PNG with valid CRCs', async () => {
  const origJpeg = createMinimalJpeg(4000, 3000, [
    [0xe1, concatBytes([encodeAscii('Exif\0\0'), SAMPLE_ORIG_EXIF])],
    [0xe1, concatBytes([encodeAscii('http://ns.adobe.com/xap/1.0/\0'), encodeUtf8(SAMPLE_ORIG_XMP)])],
  ]);

  const aiPng = createMinimalPng(1200, 900, [
    ['sRGB', new Uint8Array([0])],
    ['tEXt', concatBytes([encodeAscii('parameters\0'), encodeUtf8('masterpiece, prompt, Steps: 30, CFG scale: 7')])],
    ['caBX', encodeAscii('c2pa_jumbf_box_payload')],
  ]);

  const beforePng = await inspectImage(aiPng);
  assert.equal(beforePng.format, 'png');
  assert.equal(beforePng.hasC2pa, true);
  assert.ok(beforePng.aiIndicatorCount >= 2);

  // Strip PNG metadata
  const stripped = stripImageMetadata(aiPng, { keepColorProfile: true });
  const afterStrip = await inspectImage(stripped.bytes);
  assert.equal(afterStrip.hasMetadata, false);
  assert.equal(afterStrip.tagCount, 0);
  assert.equal(afterStrip.hasIcc, true);

  // Copy JPEG Original -> AI PNG
  const copied = await copyImageMetadata(origJpeg, stripped.bytes, {
    stripThumbnail: true,
    syncDimensions: true,
  });
  assert.deepEqual(copied.injectedTypes, ['EXIF', 'XMP']);

  // Verify every PNG chunk CRC32 and ordering (eXIf & iTXt before IDAT)
  const { chunks } = parsePngChunks(copied.bytes);
  const exifIdx = chunks.findIndex((c) => c.type === 'eXIf');
  const idatIdx = chunks.findIndex((c) => c.type === 'IDAT');
  assert.ok(exifIdx > 0 && exifIdx < idatIdx, 'eXIf must appear before IDAT');
  for (const c of chunks) {
    const typeAndData = c.rawChunk.subarray(4, c.rawChunk.length - 4);
    const storedCrc = readUint32BE(c.rawChunk, c.rawChunk.length - 4);
    assert.equal(crc32(typeAndData), storedCrc, `CRC mismatch on PNG chunk ${c.type}`);
  }

  const afterCopy = await inspectImage(copied.bytes);
  assert.equal(afterCopy.summary.make, 'Nikon Corporation');
  assert.equal(afterCopy.summary.model, 'NIKON Z8');
  assert.equal(afterCopy.hasExif, true);
  assert.equal(afterCopy.hasXmp, true);
  assert.equal(afterCopy.aiIndicatorCount, 0);
  assert.ok(afterCopy.tags.some((t) => t.tag === 'PixelXDimension' && t.value === '1200'));
});

test('WebP: strip AI metadata and copy Original JPEG EXIF+XMP -> AI WebP with accurate VP8X & RIFF size', async () => {
  const origJpeg = createMinimalJpeg(4000, 3000, [
    [0xe1, concatBytes([encodeAscii('Exif\0\0'), SAMPLE_ORIG_EXIF])],
    [0xe1, concatBytes([encodeAscii('http://ns.adobe.com/xap/1.0/\0'), encodeUtf8(SAMPLE_ORIG_XMP)])],
  ]);

  const aiWebp = createMinimalWebp(640, 480, {
    hasAlpha: true,
    exif: buildExifTiff({ software: 'Google Imagen 3' }),
    xmp: '<x:xmpmeta><rdf:Description xmp:CreatorTool="Gemini AI"/></x:xmpmeta>',
    c2pa: encodeAscii('c2pa_data'),
  });

  const beforeWebp = await inspectImage(aiWebp);
  assert.equal(beforeWebp.format, 'webp');
  assert.equal(beforeWebp.width, 640);
  assert.equal(beforeWebp.height, 480);
  assert.equal(beforeWebp.hasC2pa, true);
  assert.ok(beforeWebp.aiIndicatorCount >= 2);

  // Strip WebP metadata
  const stripped = stripImageMetadata(aiWebp);
  assert.equal(readUint32LE(stripped.bytes, 4), stripped.bytes.length - 8);
  const afterStrip = await inspectImage(stripped.bytes);
  assert.equal(afterStrip.hasMetadata, false);
  assert.equal(afterStrip.tagCount, 0);
  assert.equal(afterStrip.width, 640);
  assert.equal(afterStrip.height, 480);

  // Copy JPEG Original -> AI WebP
  const copied = await copyImageMetadata(origJpeg, stripped.bytes, {
    stripThumbnail: true,
    syncDimensions: true,
  });
  assert.equal(readUint32LE(copied.bytes, 4), copied.bytes.length - 8);
  assert.deepEqual(copied.injectedTypes, ['EXIF', 'XMP']);

  const afterCopy = await inspectImage(copied.bytes);
  assert.equal(afterCopy.summary.make, 'Nikon Corporation');
  assert.equal(afterCopy.summary.model, 'NIKON Z8');
  assert.equal(afterCopy.hasExif, true);
  assert.equal(afterCopy.hasXmp, true);
  assert.equal(afterCopy.aiIndicatorCount, 0);
  assert.equal(afterCopy.width, 640);
  assert.equal(afterCopy.height, 480);
});

test('ZIP archive builder produces valid PKZIP headers and deduplicates filenames', () => {
  const zip = createZipArchive([
    { name: 'photo.jpg', bytes: new Uint8Array([1, 2, 3, 4]) },
    { name: 'photo.jpg', bytes: new Uint8Array([5, 6, 7]) },
  ]);

  // Local file header magic PK\x03\x04
  assert.equal(readUint32LE(zip, 0), 0x04034b50);
  // End of Central Directory magic PK\x05\x06 at tail
  assert.equal(readUint32LE(zip, zip.length - 22), 0x06054b50);
  // Entry count in EOCD = 2
  assert.equal(zip[zip.length - 12] | (zip[zip.length - 11] << 8), 2);
  // Second entry deduplicated as photo_2.jpg
  assert.ok(Buffer.from(zip).toString('utf8').includes('photo_2.jpg'));
});

test('Big-Endian (MM) EXIF parsing, orientation reset, and PNG/WebP -> JPEG cross-format copy', async () => {
  // Hand-craft a minimal valid Big-Endian ("MM") TIFF EXIF block (like Apple iPhone / Canon)
  // Header (8) + IFD0 (2 + 2*12 + 4 = 30) + Make string ("Apple\0" = 6 bytes at offset 38)
  const mmTiff = new Uint8Array(44);
  mmTiff[0] = 0x4d; // 'M'
  mmTiff[1] = 0x4d; // 'M'
  writeUint16BE(mmTiff, 2, 42);
  writeUint32BE(mmTiff, 4, 8); // IFD0 offset
  writeUint16BE(mmTiff, 8, 2); // 2 entries
  // Entry 0: Make (0x010F), ASCII (2), count 6, offset 38
  writeUint16BE(mmTiff, 10, 0x010f);
  writeUint16BE(mmTiff, 12, 2);
  writeUint32BE(mmTiff, 14, 6);
  writeUint32BE(mmTiff, 18, 38);
  // Entry 1: Orientation (0x0112), SHORT (3), count 1, inline big-endian value 6 (left-aligned)
  writeUint16BE(mmTiff, 22, 0x0112);
  writeUint16BE(mmTiff, 24, 3);
  writeUint32BE(mmTiff, 26, 1);
  writeUint16BE(mmTiff, 30, 6);
  // nextIFDOffset = 0 at bytes 34..37
  mmTiff.set(encodeAscii('Apple\0'), 38);

  const parsedMM = parseExifTiff(mmTiff);
  assert.equal(parsedMM.valid, true);
  assert.equal(parsedMM.littleEndian, false);
  assert.equal(parsedMM.summary.make, 'Apple');
  assert.equal(parsedMM.summary.orientation, 6);

  // Put MM EXIF inside an Original PNG, then copy PNG -> AI JPEG
  const origPng = createMinimalPng(2000, 1500, [['eXIf', mmTiff]]);
  const aiJpeg = createMinimalJpeg(800, 600, [[0xfe, encodeUtf8('Midjourney AI render')]]);

  const copied = await copyImageMetadata(origPng, aiJpeg, {
    stripThumbnail: true,
    syncDimensions: true,
  });
  assert.deepEqual(copied.injectedTypes, ['EXIF']);

  const inspected = await inspectImage(copied.bytes);
  assert.equal(inspected.summary.make, 'Apple');
  assert.equal(inspected.summary.orientation, 1);
  assert.equal(inspected.aiIndicatorCount, 0);
});

test('JPEG with IPTC APP13 and EOI trailer: strips trailer & transfers IPTC cleanly', async () => {
  // Build minimal Photoshop 3.0 8BIM 0x0404 IPTC record with CopyrightNotice (2:116)
  const copyrightBytes = encodeUtf8('Copyright 2026 Lens Studio');
  const iptcRecord = new Uint8Array(5 + copyrightBytes.length);
  iptcRecord[0] = 0x1c;
  iptcRecord[1] = 2;
  iptcRecord[2] = 116;
  writeUint16BE(iptcRecord, 3, copyrightBytes.length);
  iptcRecord.set(copyrightBytes, 5);

  const header = concatBytes([
    encodeAscii('Photoshop 3.0\0'),
    encodeAscii('8BIM'),
    new Uint8Array([0x04, 0x04, 0x00, 0x00]),
  ]);
  const sizeBytes = new Uint8Array(4);
  writeUint32BE(sizeBytes, 0, iptcRecord.length);
  const pad = iptcRecord.length % 2 ? new Uint8Array([0]) : new Uint8Array(0);
  const app13Payload = concatBytes([header, sizeBytes, iptcRecord, pad]);

  const origJpeg = createMinimalJpeg(1600, 1200, [[0xed, app13Payload]]);
  const aiJpegWithTrailer = concatBytes([
    createMinimalJpeg(1024, 1024, [[0xfe, encodeUtf8('Generated by Stable Diffusion')]]),
    encodeAscii('TRAILING_EXTRA_MOTION_DATA_12345'),
  ]);

  const stripped = stripImageMetadata(aiJpegWithTrailer);
  const afterStrip = await inspectImage(stripped.bytes);
  assert.equal(afterStrip.hasMetadata, false);
  assert.equal(afterStrip.tagCount, 0);

  const copied = await copyImageMetadata(origJpeg, stripped.bytes);
  assert.deepEqual(copied.injectedTypes, ['IPTC']);

  const afterCopy = await inspectImage(copied.bytes);
  assert.equal(afterCopy.hasIptc, true);
  assert.ok(afterCopy.tags.some((t) => t.tag === 'CopyrightNotice' && t.value.includes('Lens Studio')));
});

test('Phone gallery fallback: parses WhatsApp/Android filename dates and synthesizes EXIF when Original has 0 tags', async () => {
  const androidDate = parseDateFromFilename('IMG_20220615_184211.jpg');
  assert.equal(androidDate.getFullYear(), 2022);
  assert.equal(androidDate.getMonth(), 5);
  assert.equal(androidDate.getDate(), 15);
  assert.equal(androidDate.getHours(), 18);

  const waDate = parseDateFromFilename('IMG-20210514-WA0012.jpg');
  assert.equal(waDate.getFullYear(), 2021);
  assert.equal(waDate.getMonth(), 4);
  assert.equal(waDate.getDate(), 14);

  // Low-quality Original WhatsApp JPEG with zero EXIF metadata
  const zeroExifOriginal = createMinimalJpeg(640, 480);
  const origMeta = await inspectImage(zeroExifOriginal);
  assert.equal(origMeta.hasMetadata, false);

  const resolved = resolveOriginalTimelineDate(origMeta, 'IMG-20210514-WA0012.jpg', Date.now());
  assert.equal(resolved.source, 'Filename');
  assert.equal(resolved.exifString, '2021:05:14 12:00:00');

  const enhancedAiJpeg = createMinimalJpeg(2560, 1920, [
    [0xfe, encodeUtf8('AI Upscaler Enhanced')],
  ]);

  const copied = await copyImageMetadata(zeroExifOriginal, enhancedAiJpeg, {
    fallbackDate: resolved.date,
    syncDimensions: true,
  });
  assert.equal(copied.synthesizedDate, true);
  assert.deepEqual(copied.injectedTypes, ['EXIF']);

  const inspected = await inspectImage(copied.bytes);
  assert.equal(inspected.hasExif, true);
  assert.equal(inspected.summary.dateTime, '2021:05:14 12:00:00');
  assert.equal(inspected.summary.orientation, 1);
  assert.ok(inspected.tags.some((t) => t.tag === 'OffsetTimeOriginal'));
  assert.equal(inspected.aiIndicatorCount, 0);
});

test('ZIP archive embeds original DOS + Extended (0x5455) timestamps per file', () => {
  const targetDate = new Date(2021, 4, 14, 18, 42, 10);
  const zip = createZipArchive([
    {
      name: 'IMG_20210514_184210.jpg',
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      lastModified: targetDate,
    },
  ]);

  // Verify DOS time/date in Local Header (offsets 10..13)
  const dosTime = zip[10] | (zip[11] << 8);
  const dosDate = zip[12] | (zip[13] << 8);
  const decodedYear = ((dosDate >>> 9) & 0x7f) + 1980;
  const decodedMonth = (dosDate >>> 5) & 0x0f;
  const decodedDay = dosDate & 0x1f;
  const decodedHour = (dosTime >>> 11) & 0x1f;
  const decodedMin = (dosTime >>> 5) & 0x3f;
  assert.equal(decodedYear, 2021);
  assert.equal(decodedMonth, 5);
  assert.equal(decodedDay, 14);
  assert.equal(decodedHour, 18);
  assert.equal(decodedMin, 42);

  // Verify 0x5455 ("UT") Extended Timestamp extra field length (9 bytes at offset 28..29)
  const extraLen = zip[28] | (zip[29] << 8);
  assert.equal(extraLen, 9);
});

test('copyImageMetadataMatchingFormat keeps same-format pairs 100% lossless (JPEG, PNG, WebP)', async () => {
  const origJpg = createMinimalJpeg(4000, 3000, [
    [0xe1, concatBytes([encodeAscii('Exif\0\0'), SAMPLE_ORIG_EXIF])],
  ]);
  const aiJpg = createMinimalJpeg(1600, 1200, [[0xfe, encodeUtf8('AI comment')]]);
  const jpgRes = await copyImageMetadataMatchingFormat(origJpg, aiJpg);
  assert.equal(jpgRes.format, 'jpeg');
  assert.equal(jpgRes.convertedFrom, undefined);
  assert.equal((await inspectImage(jpgRes.bytes)).summary.model, 'NIKON Z8');

  const origPng = createMinimalPng(1000, 800, [['eXIf', SAMPLE_ORIG_EXIF]]);
  const aiPng = createMinimalPng(2000, 1600, [['tEXt', encodeAscii('parameters\0ai prompt')]]);
  const pngRes = await copyImageMetadataMatchingFormat(origPng, aiPng);
  assert.equal(pngRes.format, 'png');
  assert.equal(pngRes.convertedFrom, undefined);
  assert.equal((await inspectImage(pngRes.bytes)).summary.model, 'NIKON Z8');

  const origWebp = createMinimalWebp(800, 600, { exif: SAMPLE_ORIG_EXIF });
  const aiWebp = createMinimalWebp(1600, 1200, { c2pa: encodeAscii('c2pa') });
  const webpRes = await copyImageMetadataMatchingFormat(origWebp, aiWebp);
  assert.equal(webpRes.format, 'webp');
  assert.equal(webpRes.convertedFrom, undefined);
  assert.equal((await inspectImage(webpRes.bytes)).summary.model, 'NIKON Z8');
});
