// Resolves the best timeline capture date for an Original photo so phone galleries
// (Android, Samsung, Google Photos, Apple Photos) place enhanced AI images in the
// exact same timeline spot — even for low-quality WhatsApp/social photos with no EXIF.

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function formatExifDateString(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
  return `${date.getFullYear()}:${pad2(date.getMonth() + 1)}:${pad2(date.getDate())} ${pad2(
    date.getHours()
  )}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

export function formatDisplayDate(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(
    date.getHours()
  )}:${pad2(date.getMinutes())}`;
}

export function formatLocalTimezoneOffset(date = new Date()) {
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const hh = pad2(Math.floor(abs / 60));
  const mm = pad2(abs % 60);
  return `${sign}${hh}:${mm}`;
}

function isValidYmd(y, m, d, hh = 0, mm = 0, ss = 0) {
  if (y < 1990 || y > 2099) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return false;
  const check = new Date(y, m - 1, d, hh, mm, ss);
  return check.getFullYear() === y && check.getMonth() === m - 1 && check.getDate() === d;
}

export function parseExifDateString(str) {
  if (!str || typeof str !== 'string') return null;
  const m = str.trim().match(/^(\d{4})[:\-](\d{2})[:\-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  const [, y, mo, d, hh, mm, ss] = m.map(Number);
  if (!isValidYmd(y, mo, d, hh, mm, ss)) return null;
  return new Date(y, mo - 1, d, hh, mm, ss);
}

/**
 * Extracts capture date from common phone/WhatsApp/Pixel/Samsung/Screenshot filenames:
 * - IMG_20220615_184211.jpg / PXL_20230510_120144.jpg / 20220615_184211.jpg
 * - Screenshot_2023-04-02-14-20-11.png / 2022-06-15 18.42.11.jpg
 * - IMG-20210514-WA0012.jpg (WhatsApp)
 */
export function parseDateFromFilename(filename) {
  if (!filename || typeof filename !== 'string') return null;
  const stem = filename.replace(/\.[^.]+$/, '');

  // Pattern 1: YYYYMMDD[_- ]HHMMSS (Android Camera, Pixel, Samsung, Xiaomi, OnePlus)
  let m = stem.match(/(?:^|[^0-9])(20\d{2}|199\d)(\d{2})(\d{2})[_\-\sT](\d{2})(\d{2})(\d{2})(?:$|[^0-9])/);
  if (m) {
    const [, y, mo, d, hh, mm, ss] = m.map(Number);
    if (isValidYmd(y, mo, d, hh, mm, ss)) {
      return new Date(y, mo - 1, d, hh, mm, ss);
    }
  }

  // Pattern 2: YYYY-MM-DD[_- T]HH[-.:]MM[-.:]SS
  m = stem.match(
    /(?:^|[^0-9])(20\d{2}|199\d)[.\-_](\d{2})[.\-_](\d{2})[_\-\sT](\d{2})[.\-_:](\d{2})[.\-_:](\d{2})(?:$|[^0-9])/
  );
  if (m) {
    const [, y, mo, d, hh, mm, ss] = m.map(Number);
    if (isValidYmd(y, mo, d, hh, mm, ss)) {
      return new Date(y, mo - 1, d, hh, mm, ss);
    }
  }

  // Pattern 3: WhatsApp IMG-YYYYMMDD-WAxxxx or standalone YYYYMMDD / YYYY-MM-DD
  m = stem.match(/(?:^|[^0-9])(20\d{2}|199\d)[.\-_]?(\d{2})[.\-_]?(\d{2})(?:$|[^0-9])/);
  if (m) {
    const [, y, mo, d] = m.map(Number);
    if (isValidYmd(y, mo, d, 12, 0, 0)) {
      return new Date(y, mo - 1, d, 12, 0, 0);
    }
  }

  return null;
}

/**
 * Resolves the best timeline date for an Original photo:
 * 1. EXIF DateTimeOriginal / DateTime
 * 2. XMP CreateDate / DateCreated
 * 3. Filename date (WhatsApp, Android IMG_, Pixel PXL_, etc.)
 * 4. OS file.lastModified timestamp
 */
export function resolveOriginalTimelineDate(meta, filename, fileLastModified) {
  if (meta?.summary?.dateTime) {
    const d = parseExifDateString(meta.summary.dateTime);
    if (d) {
      return {
        date: d,
        exifString: formatExifDateString(d),
        display: formatDisplayDate(d),
        source: 'EXIF',
      };
    }
  }

  if (Array.isArray(meta?.tags)) {
    const xmpDateTag = meta.tags.find(
      (t) =>
        t.tag === 'xmp:CreateDate' ||
        t.tag === 'photoshop:DateCreated' ||
        t.tag === 'DateTimeOriginal'
    );
    if (xmpDateTag?.value) {
      const parsed = new Date(xmpDateTag.value);
      if (!Number.isNaN(parsed.getTime())) {
        return {
          date: parsed,
          exifString: formatExifDateString(parsed),
          display: formatDisplayDate(parsed),
          source: 'XMP',
        };
      }
    }
  }

  const fromName = parseDateFromFilename(filename);
  if (fromName) {
    return {
      date: fromName,
      exifString: formatExifDateString(fromName),
      display: formatDisplayDate(fromName),
      source: 'Filename',
    };
  }

  if (typeof fileLastModified === 'number' && Number.isFinite(fileLastModified) && fileLastModified > 0) {
    const d = new Date(fileLastModified);
    if (!Number.isNaN(d.getTime())) {
      return {
        date: d,
        exifString: formatExifDateString(d),
        display: formatDisplayDate(d),
        source: 'File Date',
      };
    }
  }

  return null;
}
