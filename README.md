# MetaBridge

**Bulk Photo Metadata Remover & Line-by-Line Image-to-Image Metadata Copier**

![Zero Dependencies](https://img.shields.io/badge/dependencies-zero-10b981)
![Processing](https://img.shields.io/badge/processing-100%25%20client--side-38bdf8)
![Formats](https://img.shields.io/badge/formats-JPEG%20%7C%20PNG%20%7C%20WebP-f59e0b)
![Runtime](https://img.shields.io/badge/node-%3E%3D18%20ESM-6366f1)

MetaBridge is a fast, local-first web application built with zero external dependencies for **removing metadata from photos** and **transferring original camera metadata (EXIF, GPS, Date Taken, XMP, IPTC) onto AI-generated or AI-enhanced images** — line by line or in bulk.

Designed especially for workflows like enhancing low-resolution camera photos with AI upscalers and placing them back into your phone gallery so they appear in the **exact original date, filename, format, and map location**.

---

## Table of Contents

- [Key Features](#key-features)
- [Supported Formats & Metadata Matrix](#supported-formats--metadata-matrix)
- [Quick Start](#quick-start)
- [Usage Guide](#usage-guide)
- [Transfer & Phone Gallery Options](#transfer--phone-gallery-options)
- [Project Structure](#project-structure)
- [Testing](#testing)
- [Privacy & Security](#privacy--security)

---

## Key Features

### Dual Workspace Modes (Header Switcher)
- **Pair & Copy Metadata**
  - Two independent bulk drag-and-drop upload zones (**Original Photos** on the left, **AI-Generated Images** on the right).
  - Automatic **line-by-line paired workspace** (`Line #01`, `Line #02`, ...) with column reordering (`↑` / `↓`), per-slot replacement, filename similarity alignment (**Match by Name**), and status filters (`All`, `Needs Strip`, `Clean`, `Copied`).
  - **Step 1 — One-Click Bulk AI Metadata Strip:** Removes all EXIF, XMP, IPTC, PNG prompt/workflow chunks, C2PA/JUMBF content credentials, and comments from every uploaded AI image at once while keeping Original photos untouched.
  - **Step 2 — Line-by-Line Metadata Copy:** Dedicated **Copy Metadata →** button on every line to transfer metadata individually from each Original photo into its paired AI image (plus an optional **Copy All Pairs** batch action).
- **Remove Metadata Only**
  - Dedicated header tab exclusively for stripping metadata from photos **one by one** (with individual **Remove Metadata**, **Inspect**, **Undo**, **Download**, plus optional **Remove All at Once** and **Download All Clean (ZIP)**).

### Lossless Binary Metadata Engine
- Custom, zero-dependency binary parsers and writers for **JPEG**, **PNG**, and **WebP** — preserving pixel data without re-encoding whenever source and target formats match.
- Detects AI generation signatures across PNG prompt chunks (`parameters`, `prompt`, `workflow`), XMP (`iptcExt:DigitalSourceType`, `trainedAlgorithmicMedia`), EXIF software tags, and C2PA / JUMBF manifests (`APP11`, `caBX`, `C2PA`).

### Phone Gallery Timeline & File Restoration
- **Match Original File Type:** Automatically outputs each copied AI image in the exact same format as its paired Original (`JPEG → JPEG`, `PNG → PNG`, `WebP → WebP`), staying 100% lossless when formats already match.
- **Keep Original Filename:** Saves copied outputs using the exact Original filename and extension (e.g., `IMG_20220615_184211.jpg`).
- **Fallback Date Synthesis:** If an older low-quality Original photo (such as a WhatsApp or social media download) has zero EXIF tags, MetaBridge resolves its capture date from common filename patterns (`IMG_YYYYMMDD_HHMMSS`, `IMG-YYYYMMDD-WAxxxx`, `PXL_...`, screenshots) or OS `lastModified` timestamp and synthesizes a valid EXIF `DateTimeOriginal` + local timezone offset block.
- **Timestamp-Preserving ZIP Export:** Built-in zero-dependency PKZIP packager (`STORE` + IEEE CRC32) writes both standard DOS timestamps and Info-ZIP Extended Timestamp (`0x5455` / `UT`) extra fields so extracting the `.zip` restores each photo's original **Date Modified** on Windows, macOS, Android, and iOS.

### Built-in Inspection & Verification
- **Metadata Inspector:** Inspects parsed EXIF/GPS/XMP/IPTC/PNG text tags, embedded thumbnail status, and raw binary container segments/chunks — with one-click JSON export.
- **3-Column Metadata Diff:** Compares **Original Photo**, **AI Photo (Uploaded)**, and **AI Photo (Current Output)** side by side for any paired line.
- **Dark & Light Themes:** Persisted locally via `localStorage`.

---

## Supported Formats & Metadata Matrix

| Metadata / Container Feature | JPEG | PNG | WebP | Notes |
| --- | :---: | :---: | :---: | --- |
| **EXIF (Little-Endian `II` & Big-Endian `MM`)** | Read / Strip / Copy | Read / Strip / Copy (`eXIf`) | Read / Strip / Copy (`EXIF`) | Includes Camera, Lens, Date, ISO, Exposure, MakerNote |
| **GPS Coordinates & Altitude** | Read / Strip / Copy | Read / Strip / Copy | Read / Strip / Copy | Stored inside EXIF GPSInfoIFD |
| **XMP / Extended XMP** | Read / Strip / Copy (`APP1`) | Read / Strip / Copy (`iTXt`) | Read / Strip / Copy (`XMP `) | Creator, Rights, Keywords, Lightroom tags |
| **IPTC / Photoshop IRB** | Read / Strip / Copy (`APP13`) | — | — | Preserved losslessly on JPEG outputs |
| **AI Prompts (`tEXt`, `zTXt`, `iTXt`)** | — | Read / Strip | — | Automatic1111, ComfyUI, Midjourney, NovelAI |
| **C2PA / JUMBF Credentials** | Read / Strip (`APP11`) | Read / Strip (`caBX`) | Read / Strip (`C2PA`) | Completely removed during strip |
| **Comments & EOI Trailers** | Read / Strip (`COM`, trailer) | Read / Strip (`tIME`) | Read / Strip | Removes Motion Photo trailers & comments |
| **Color Profile (`ICC` / `sRGB`)** | Preserved (optional) | Preserved (optional) | Preserved (optional) | Kept by default to avoid color shifts |

---

## Quick Start

### Prerequisites
- **Node.js 18+** (uses native ES Modules and built-in `node:http` & `node:test`; no `npm install` required).

### Option 1 — Windows One-Click Launcher
Double-click [`start.bat`](./start.bat) to start the local server and automatically open the app in your default browser at `http://127.0.0.1:4173`.

### Option 2 — Terminal
```bash
node server.js
```
Then open **[http://127.0.0.1:4173](http://127.0.0.1:4173)** in any modern browser.

To run on a custom port or host:
```bash
PORT=8080 HOST=127.0.0.1 node server.js
```

---

## Usage Guide

### Mode 1: Pair & Copy Metadata (Original → AI)
1. **Upload Photos:** Drop or select your authentic photos in **Original Photos** (left) and your AI-generated/enhanced images in **AI-Generated Images** (right). They automatically pair up line by line.
2. **Align Pairs (Optional):** Use **Match by Name** or the per-slot `↑` / `↓` buttons to ensure every Original photo lines up with its matching AI photo.
3. **Step 1 — Strip All AI Metadata:** Click **Remove All AI Metadata** to clean every uploaded AI photo in one action.
4. **Step 2 — Copy Metadata One by One:** Click **Copy Metadata →** on each line to inject that line's Original metadata into its paired AI image (or click **Copy All Pairs** to process all paired lines at once).
5. **Inspect & Export:** Click **Compare Metadata** or **Inspect** to verify tags and container chunks, then download files individually or click **Download All (ZIP)**.

> **Tip for Replacing Photos on a Phone:** Use **Download All (ZIP)** and extract the archive before copying photos back to your phone via USB, AirDrop, or Google Photos web upload (avoid sending via chat apps like WhatsApp, which strip EXIF metadata). Extracting the ZIP restores both internal EXIF `DateTimeOriginal` and OS `Date Modified` timestamps.

### Mode 2: Remove Metadata Only
1. Click **Remove Metadata Only** in the top header.
2. Upload one or more photos (`JPEG`, `PNG`, `WebP`).
3. Click **Remove Metadata** individually on each photo to strip all metadata losslessly, verify via **Inspect**, and click **Download** (or **Download All Clean (ZIP)**).

---

## Transfer & Phone Gallery Options

| Option | Default | Behavior |
| --- | :---: | --- |
| **Keep Original Filename** | ON | Exports copied AI images with the exact Original photo filename and extension. |
| **Fallback Date (Filename / File Date)** | ON | Synthesizes EXIF `DateTimeOriginal` + timezone offset from filename or file timestamp when the Original has no EXIF. |
| **Match Original File Type** | ON | Converts target AI image to match Original's format (`JPEG`/`PNG`/`WebP`); stays 100% lossless if already identical. |
| **Strip Original Thumbnail** | ON | Detaches and erases embedded EXIF IFD1 thumbnails in-place without shifting proprietary MakerNote offsets. |
| **Sync Dimensions & Orientation** | ON | Updates EXIF `PixelXDimension`/`PixelYDimension` to match the AI photo and resets `Orientation` to `1 (Normal)`. |
| **Keep Color Profile** | ON | Retains `ICC` / `sRGB` color profiles when stripping metadata so image colors stay accurate. |

---

## Project Structure

```text
├── package.json                  # Project metadata & npm scripts (zero dependencies)
├── server.js                     # Zero-dependency Node.js static file server
├── start.bat                     # Windows double-click launcher
├── README.md                     # Documentation
├── public/
│   ├── index.html                # Dual-mode UI shell & inspector modal
│   ├── styles.css                # Darkroom / Light theme responsive design system
│   └── js/
│       ├── app.js                # State management, pairing, workflow & modal UI
│       ├── zip.js                # PKZIP archive builder (STORE + CRC32 + 0x5455 timestamps)
│       └── metadata/
│           ├── index.js          # Unified inspect / strip / copy / format-match API
│           ├── binary.js         # Byte readers/writers, CRC32, zlib inflate, format detection
│           ├── exif.js           # TIFF/EXIF IFD parser (II/MM), in-place patcher & builder
│           ├── jpeg.js           # Lossless JPEG segment parser, stripper & injector
│           ├── png.js            # Lossless PNG chunk parser, stripper & eXIf/XMP injector
│           ├── webp.js           # Lossless WebP RIFF/VP8X parser, stripper & injector
│           ├── xmp.js            # XMP XML parser & AI/C2PA signature detector
│           └── dateUtils.js      # EXIF/XMP/filename/OS timeline date resolver
└── tests/
    └── metadata.test.js          # Automated Node.js unit test suite
```

---

## Testing

Run the automated test suite using Node's built-in test runner:

```bash
node --test tests/metadata.test.js
```

The test suite verifies:
- Little-endian (`II`) and Big-endian (`MM`) TIFF/EXIF parsing, IFD1 thumbnail erasure, and Orientation/Dimension patching
- Lossless JPEG stripping (EXIF, XMP, C2PA `APP11`, `COM`, EOI trailers) & injection (EXIF, XMP, IPTC `APP13`)
- Lossless PNG stripping (`tEXt`, `caBX`) & `eXIf`/`iTXt` injection with IEEE CRC32 validation
- Lossless WebP stripping & `VP8X` + `EXIF` + `XMP ` injection with RIFF size verification
- Cross-format transfers (`JPEG ↔ PNG ↔ WebP`) and same-format lossless fast path
- WhatsApp/Android filename date parsing and zero-EXIF fallback synthesis
- PKZIP header integrity, duplicate filename deduplication, DOS dates, and `0x5455` Extended Timestamps

---

## Privacy & Security

- **100% Client-Side Execution:** All binary parsing, metadata removal, metadata injection, format conversion, and ZIP packaging run locally inside your browser.
- **No External Uploads or Telemetry:** `server.js` only serves static files locally from `public/` to `127.0.0.1` — your photos never leave your device.
- **Zero Third-Party Dependencies:** No `node_modules`, no CDN scripts, and no external APIs.
