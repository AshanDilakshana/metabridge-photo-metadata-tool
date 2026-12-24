// Unified high-level metadata API across JPEG, PNG, and WebP.

import { detectImageFormat, formatMimeType } from './binary.js';
import { buildExifTiff } from './exif.js';
import { formatExifDateString, formatLocalTimezoneOffset } from './dateUtils.js';
import {
  extractJpegMetadataBundle,
  injectJpegMetadata,
  inspectJpeg,
  stripJpegMetadata,
} from './jpeg.js';
import {
  extractPngMetadataBundle,
  injectPngMetadata,
  inspectPng,
  stripPngMetadata,
} from './png.js';
import {
  extractWebpMetadataBundle,
  injectWebpMetadata,
  inspectWebp,
  stripWebpMetadata,
} from './webp.js';

export { detectImageFormat, formatBytes, formatExtension, formatMimeType } from './binary.js';

/**
 * Inspects any supported image (JPEG, PNG, WebP) and returns structured metadata,
 * summary fields, AI indicator flags, and raw container segment breakdown.
 */
export async function inspectImage(bytes) {
  const format = detectImageFormat(bytes);
  if (format === 'jpeg') return inspectJpeg(bytes);
  if (format === 'png') return await inspectPng(bytes);
  if (format === 'webp') return inspectWebp(bytes);

  return {
    format: 'unknown',
    width: null,
    height: null,
    byteSize: bytes?.length || 0,
    metadataBytes: 0,
    hasMetadata: false,
    hasExif: false,
    hasXmp: false,
    hasIptc: false,
    hasC2pa: false,
    hasIcc: false,
    hasEmbeddedThumbnail: false,
    aiIndicatorCount: 0,
    tagCount: 0,
    tags: [],
    summary: {},
    structure: [],
  };
}

/**
 * Extracts a transferable metadata bundle (EXIF TIFF, XMP XML, IPTC) from an original image.
 */
export async function extractMetadataBundle(bytes) {
  const format = detectImageFormat(bytes);
  if (format === 'jpeg') return extractJpegMetadataBundle(bytes);
  if (format === 'png') return await extractPngMetadataBundle(bytes);
  if (format === 'webp') return extractWebpMetadataBundle(bytes);
  throw new Error('Unsupported source image format. Supported: JPEG, PNG, WebP.');
}

/**
 * Losslessly strips ALL metadata from a JPEG, PNG, or WebP image.
 */
export function stripImageMetadata(bytes, options = {}) {
  const format = detectImageFormat(bytes);
  if (format === 'jpeg') {
    return { format: 'jpeg', bytes: stripJpegMetadata(bytes, options) };
  }
  if (format === 'png') {
    return { format: 'png', bytes: stripPngMetadata(bytes, options) };
  }
  if (format === 'webp') {
    return { format: 'webp', bytes: stripWebpMetadata(bytes, options) };
  }
  throw new Error('Unsupported image format for stripping. Supported: JPEG, PNG, WebP.');
}

/**
 * Losslessly strips existing metadata on targetAiBytes and injects metadata extracted
 * from sourceOriginalBytes (supports JPEG, PNG, WebP in any combination).
 * If the source has no EXIF and options.fallbackDate is provided (e.g. WhatsApp/FB photo
 * date parsed from filename or file.lastModified), synthesizes a valid EXIF date block.
 */
function applyFallbackDateIfNeeded(bundle, targetDims, options) {
  if (bundle.exifTiff || !options?.fallbackDate) {
    return { bundle, synthesizedDate: false };
  }
  const d =
    options.fallbackDate instanceof Date
      ? options.fallbackDate
      : new Date(options.fallbackDate);
  const exifDate = formatExifDateString(d);
  if (!exifDate) return { bundle, synthesizedDate: false };

  const synthTiff = buildExifTiff({
    dateTime: exifDate,
    dateTimeOriginal: exifDate,
    offsetTime: formatLocalTimezoneOffset(d),
    orientation: 1,
    pixelXDimension: targetDims?.width || null,
    pixelYDimension: targetDims?.height || null,
  });

  return {
    bundle: { ...bundle, exifTiff: synthTiff },
    synthesizedDate: true,
  };
}

export async function copyImageMetadata(sourceOriginalBytes, targetAiBytes, options = {}) {
  const rawBundle = await extractMetadataBundle(sourceOriginalBytes);
  const targetFormat = detectImageFormat(targetAiBytes);
  const targetInfo = !rawBundle.exifTiff && options?.fallbackDate ? await inspectImage(targetAiBytes) : null;
  const { bundle, synthesizedDate } = applyFallbackDateIfNeeded(rawBundle, targetInfo, options);

  if (targetFormat === 'jpeg') {
    const res = injectJpegMetadata(targetAiBytes, bundle, options);
    return { format: 'jpeg', synthesizedDate, ...res };
  }
  if (targetFormat === 'png') {
    const res = injectPngMetadata(targetAiBytes, bundle, options);
    return { format: 'png', synthesizedDate, ...res };
  }
  if (targetFormat === 'webp') {
    const res = injectWebpMetadata(targetAiBytes, bundle, options);
    return { format: 'webp', synthesizedDate, ...res };
  }
  throw new Error('Unsupported target image format. Supported: JPEG, PNG, WebP.');
}

/**
 * Browser-only helper: converts targetAiBytes to the exact same file format as
 * sourceOriginalBytes (JPEG, PNG, or WebP) if they differ, then injects the Original
 * image's metadata (EXIF, XMP, IPTC) or fallback date EXIF.
 * If both images already share the same format, stays 100% lossless (no re-encoding).
 */
export async function copyImageMetadataMatchingFormat(
  sourceOriginalBytes,
  targetAiBytes,
  options = {}
) {
  const sourceFormat = detectImageFormat(sourceOriginalBytes);
  const targetFormat = detectImageFormat(targetAiBytes);

  if (sourceFormat === 'unknown') {
    throw new Error('Unsupported source image format. Supported: JPEG, PNG, WebP.');
  }
  if (targetFormat === 'unknown') {
    throw new Error('Unsupported target image format. Supported: JPEG, PNG, WebP.');
  }

  // Same format -> 100% lossless binary transfer (zero re-encoding)
  if (sourceFormat === targetFormat) {
    return await copyImageMetadata(sourceOriginalBytes, targetAiBytes, options);
  }

  if (typeof document === 'undefined' || typeof Blob === 'undefined') {
    throw new Error('Format conversion requires a browser Canvas environment.');
  }

  const blob = new Blob([targetAiBytes], { type: formatMimeType(targetFormat) });
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');

  // JPEG has no alpha channel; fill white backdrop only when converting to JPEG
  if (sourceFormat === 'jpeg') {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();

  const quality =
    sourceFormat === 'jpeg' || sourceFormat === 'webp'
      ? typeof options.quality === 'number'
        ? options.quality
        : 0.95
      : undefined;

  const targetMime = formatMimeType(sourceFormat);
  const convertedBlob = await new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) =>
        b
          ? resolve(b)
          : reject(new Error(`Failed to encode ${sourceFormat.toUpperCase()} via canvas.`)),
      targetMime,
      quality
    );
  });

  const convertedBytes = new Uint8Array(await convertedBlob.arrayBuffer());
  const actualFormat = detectImageFormat(convertedBytes);
  const res = await copyImageMetadata(sourceOriginalBytes, convertedBytes, options);
  return {
    ...res,
    format: actualFormat !== 'unknown' ? actualFormat : res.format,
    convertedFrom: actualFormat !== targetFormat ? targetFormat : null,
  };
}

export async function copyImageMetadataAsJpeg(sourceOriginalBytes, targetAiBytes, options = {}) {
  return await copyImageMetadataMatchingFormat(sourceOriginalBytes, targetAiBytes, options);
}
