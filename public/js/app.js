import {
  copyImageMetadata,
  copyImageMetadataMatchingFormat,
  detectImageFormat,
  formatBytes,
  formatExtension,
  formatMimeType,
  inspectImage,
  stripImageMetadata,
} from './metadata/index.js';
import { resolveOriginalTimelineDate } from './metadata/dateUtils.js';
import { createZipArchive } from './zip.js';

// Application State
let nextItemId = 1;
let nextRowId = 1;

const state = {
  mode: 'pair', // 'pair' | 'strip'
  rows: [], // [{ id, original: ImageRecord | null, ai: AiImageRecord | null }]
  stripOnlyItems: [], // Standalone one-by-one metadata removal records
  stripOnlyKeepColor: true,
  filter: 'all', // 'all' | 'unstripped' | 'clean' | 'copied'
  options: {
    useOriginalFilename: true,
    fallbackDate: true,
    matchOriginalFormat: true,
    stripThumbnail: true,
    syncDimensions: true,
    keepColorProfile: true,
  },
  pendingSlotUpload: null, // { rowId, side: 'original' | 'ai' }
  activeModalJson: null,
};

// DOM References
const els = {
  // Mode Switcher & Standalone Strip-Only Mode DOM
  modeTabPair: document.getElementById('modeTabPair'),
  modeTabStrip: document.getElementById('modeTabStrip'),
  stripTabBadge: document.getElementById('stripTabBadge'),
  pairModeView: document.getElementById('pairModeView'),
  stripOnlyView: document.getElementById('stripOnlyView'),
  headerStats: document.getElementById('headerStats'),

  stripOnlyDropzone: document.getElementById('stripOnlyDropzone'),
  stripOnlyDropTrigger: document.getElementById('stripOnlyDropTrigger'),
  stripOnlyFileInput: document.getElementById('stripOnlyFileInput'),
  browseStripOnlyBtn: document.getElementById('browseStripOnlyBtn'),
  stripOnlyKeepColor: document.getElementById('stripOnlyKeepColor'),
  stripOnlyClearBtn: document.getElementById('stripOnlyClearBtn'),
  stripOnlyCountPill: document.getElementById('stripOnlyCountPill'),
  stripOnlyRemoveAllBtn: document.getElementById('stripOnlyRemoveAllBtn'),
  stripOnlyDownloadZipBtn: document.getElementById('stripOnlyDownloadZipBtn'),
  stripOnlyEmptyState: document.getElementById('stripOnlyEmptyState'),
  stripOnlyList: document.getElementById('stripOnlyList'),

  originalDropzone: document.getElementById('originalDropzone'),
  originalDropTrigger: document.getElementById('originalDropTrigger'),
  originalFileInput: document.getElementById('originalFileInput'),
  browseOriginalsBtn: document.getElementById('browseOriginalsBtn'),
  sortOriginalsBtn: document.getElementById('sortOriginalsBtn'),
  clearOriginalsBtn: document.getElementById('clearOriginalsBtn'),

  aiDropzone: document.getElementById('aiDropzone'),
  aiDropTrigger: document.getElementById('aiDropTrigger'),
  aiFileInput: document.getElementById('aiFileInput'),
  browseAiBtn: document.getElementById('browseAiBtn'),
  sortAiBtn: document.getElementById('sortAiBtn'),
  clearAiBtn: document.getElementById('clearAiBtn'),

  removeAllAiMetaBtn: document.getElementById('removeAllAiMetaBtn'),
  removeAllAiBtnLabel: document.getElementById('removeAllAiBtnLabel'),
  unstrippedAiBadge: document.getElementById('unstrippedAiBadge'),
  copyAllPairsBtn: document.getElementById('copyAllPairsBtn'),
  downloadAllZipBtn: document.getElementById('downloadAllZipBtn'),
  resetAllBtn: document.getElementById('resetAllBtn'),

  optUseOriginalFilename: document.getElementById('optUseOriginalFilename'),
  optFallbackDate: document.getElementById('optFallbackDate'),
  optMatchOriginalFormat: document.getElementById('optMatchOriginalFormat'),
  optStripThumbnail: document.getElementById('optStripThumbnail'),
  optSyncDimensions: document.getElementById('optSyncDimensions'),
  optKeepColorProfile: document.getElementById('optKeepColorProfile'),

  statOriginalCount: document.getElementById('statOriginalCount'),
  statAiCount: document.getElementById('statAiCount'),
  statCleanCount: document.getElementById('statCleanCount'),
  statCopiedCount: document.getElementById('statCopiedCount'),

  rowCountPill: document.getElementById('rowCountPill'),
  pairsColHeaders: document.getElementById('pairsColHeaders'),
  emptyState: document.getElementById('emptyState'),
  pairsList: document.getElementById('pairsList'),
  matchByNameBtn: document.getElementById('matchByNameBtn'),
  addEmptyRowBtn: document.getElementById('addEmptyRowBtn'),
  emptyAddLineBtn: document.getElementById('emptyAddLineBtn'),
  filterPills: Array.from(document.querySelectorAll('.filter-pill')),

  slotFileInput: document.getElementById('slotFileInput'),
  inspectorModal: document.getElementById('inspectorModal'),
  modalEyebrow: document.getElementById('modalEyebrow'),
  modalTitle: document.getElementById('modalTitle'),
  modalBody: document.getElementById('modalBody'),
  copyJsonBtn: document.getElementById('copyJsonBtn'),
  closeModalBtn: document.getElementById('closeModalBtn'),
  toastStack: document.getElementById('toastStack'),
  themeToggleBtn: document.getElementById('themeToggleBtn'),
};

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(message, type = 'info') {
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.textContent = message;
  els.toastStack.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transition = 'opacity 0.25s';
    setTimeout(() => toast.remove(), 260);
  }, 3600);
}

function revokeRecordUrl(record) {
  if (record?.previewUrl) {
    URL.revokeObjectURL(record.previewUrl);
  }
}

async function createImageRecord(file, role) {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const format = detectImageFormat(bytes);
  if (format === 'unknown') {
    throw new Error(`"${file.name}" is not a supported JPEG, PNG, or WebP image.`);
  }
  const initialMeta = await inspectImage(bytes);
  const blob = new Blob([bytes], { type: formatMimeType(format) });
  const previewUrl = URL.createObjectURL(blob);

  if (role === 'original') {
    const timelineDate = resolveOriginalTimelineDate(initialMeta, file.name, file.lastModified);
    return {
      id: nextItemId++,
      name: file.name,
      lastModified: file.lastModified || Date.now(),
      format,
      bytes,
      meta: initialMeta,
      timelineDate,
      previewUrl,
    };
  }

  return {
    id: nextItemId++,
    name: file.name,
    lastModified: file.lastModified || Date.now(),
    initialFormat: format,
    initialBytes: bytes,
    initialMeta,
    currentFormat: format,
    currentBytes: bytes,
    currentMeta: initialMeta,
    previewUrl,
    // 'raw' | 'stripped' | 'copied'
    status: initialMeta.hasMetadata ? 'raw' : 'stripped',
    copiedFromName: null,
    copiedFromFormat: null,
    timelineDate: null,
    synthesizedDate: false,
    injectedTypes: [],
    convertedFrom: null,
  };
}

function normalizeStem(filename) {
  return String(filename || '')
    .replace(/\.[^.]+$/, '')
    .toLowerCase()
    .replace(/(^|[\s_-])(ai|gen|generated|orig|original|copy|final|v\d+)([\s_-]|$)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function pruneTrailingEmptyRows() {
  while (
    state.rows.length > 0 &&
    !state.rows[state.rows.length - 1].original &&
    !state.rows[state.rows.length - 1].ai
  ) {
    state.rows.pop();
  }
}

/**
 * Adds bulk uploaded files into either the Original (left) or AI (right) column,
 * automatically filling the earliest empty slots line by line before creating new lines.
 */
async function addBulkFiles(fileList, side) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;

  let added = 0;
  let skipped = 0;

  for (const file of files) {
    try {
      const record = await createImageRecord(file, side);
      const targetRow = state.rows.find((row) => row[side] === null);
      if (targetRow) {
        targetRow[side] = record;
      } else {
        state.rows.push({
          id: nextRowId++,
          original: side === 'original' ? record : null,
          ai: side === 'ai' ? record : null,
        });
      }
      added++;
    } catch (err) {
      skipped++;
      showToast(err.message, 'error');
    }
  }

  if (added > 0) {
    const label = side === 'original' ? 'Original' : 'AI-generated';
    showToast(
      `Added ${added} ${label} photo${added > 1 ? 's' : ''}${skipped ? ` (${skipped} unsupported skipped)` : ''}.`,
      'success'
    );
  }
  render();
renderStripOnlyMode();
}

async function setRowSlotFile(rowId, side, file) {
  if (!file) return;
  const row = state.rows.find((r) => r.id === rowId);
  if (!row) return;

  try {
    const record = await createImageRecord(file, side);
    if (row[side]) revokeRecordUrl(row[side]);
    row[side] = record;
    showToast(`Updated Line #${state.rows.indexOf(row) + 1} (${side === 'original' ? 'Original' : 'AI'}).`, 'info');
    render();
renderStripOnlyMode();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function getColumnItems(side) {
  return state.rows.map((r) => r[side]).filter(Boolean);
}

function rebuildRowsFromColumns(originals, ais) {
  const maxLen = Math.max(originals.length, ais.length);
  const newRows = [];
  for (let i = 0; i < maxLen; i++) {
    newRows.push({
      id: nextRowId++,
      original: originals[i] || null,
      ai: ais[i] || null,
    });
  }
  state.rows = newRows;
}

function sortColumn(side) {
  const originals = getColumnItems('original');
  const ais = getColumnItems('ai');
  const target = side === 'original' ? originals : ais;
  target.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  rebuildRowsFromColumns(originals, ais);
  showToast(`Sorted ${side === 'original' ? 'Original' : 'AI'} photos A–Z.`, 'info');
  render();
renderStripOnlyMode();
}

function clearColumn(side) {
  for (const row of state.rows) {
    if (row[side]) {
      revokeRecordUrl(row[side]);
      row[side] = null;
    }
  }
  state.rows = state.rows.filter((r) => r.original || r.ai);
  showToast(`Cleared all ${side === 'original' ? 'Original' : 'AI'} photos.`, 'info');
  render();
renderStripOnlyMode();
}

function moveSlot(rowIndex, side, delta) {
  const targetIndex = rowIndex + delta;
  if (targetIndex < 0 || targetIndex >= state.rows.length) return;
  const tmp = state.rows[rowIndex][side];
  state.rows[rowIndex][side] = state.rows[targetIndex][side];
  state.rows[targetIndex][side] = tmp;
  render();
renderStripOnlyMode();
}

function removeSlot(rowId, side) {
  const idx = state.rows.findIndex((r) => r.id === rowId);
  if (idx === -1) return;
  if (state.rows[idx][side]) {
    revokeRecordUrl(state.rows[idx][side]);
    state.rows[idx][side] = null;
  }
  if (!state.rows[idx].original && !state.rows[idx].ai) {
    state.rows.splice(idx, 1);
  }
  render();
renderStripOnlyMode();
}

function matchRowsByFilename() {
  const originals = getColumnItems('original');
  const ais = getColumnItems('ai');
  if (originals.length === 0 || ais.length === 0) return;

  const remainingAi = [...ais];
  const pairedRows = [];

  for (const orig of originals) {
    const origStem = normalizeStem(orig.name);
    let bestIdx = -1;
    let bestScore = 0;

    remainingAi.forEach((ai, idx) => {
      const aiStem = normalizeStem(ai.name);
      if (!origStem || !aiStem) return;
      let score = 0;
      if (origStem === aiStem) score = 100;
      else if (origStem.includes(aiStem) || aiStem.includes(origStem)) score = 70;
      else {
        const origTokens = new Set(origStem.split(' '));
        const aiTokens = aiStem.split(' ');
        const overlap = aiTokens.filter((t) => t.length >= 2 && origTokens.has(t)).length;
        score = overlap * 20;
      }
      if (score > bestScore) {
        bestScore = score;
        bestIdx = idx;
      }
    });

    if (bestIdx !== -1 && bestScore >= 20) {
      const [matchedAi] = remainingAi.splice(bestIdx, 1);
      pairedRows.push({ id: nextRowId++, original: orig, ai: matchedAi });
    } else {
      pairedRows.push({ id: nextRowId++, original: orig, ai: null });
    }
  }

  // Pair remaining unmatched AI photos into empty slots or new rows
  for (const ai of remainingAi) {
    const emptySlotRow = pairedRows.find((r) => r.ai === null);
    if (emptySlotRow) {
      emptySlotRow.ai = ai;
    } else {
      pairedRows.push({ id: nextRowId++, original: null, ai });
    }
  }

  state.rows = pairedRows;
  showToast('Aligned Original and AI photos by filename similarity.', 'info');
  render();
renderStripOnlyMode();
}

// ============================================================
// STEP 1: Strip Metadata from ALL AI Images in One Click
// ============================================================
async function stripSingleAiRecord(aiRecord) {
  const { bytes, format } = stripImageMetadata(aiRecord.initialBytes, {
    keepColorProfile: state.options.keepColorProfile,
  });
  const cleanMeta = await inspectImage(bytes);
  const removedTags = aiRecord.initialMeta.tagCount;
  const savedBytes = Math.max(0, aiRecord.initialBytes.length - bytes.length);

  aiRecord.currentBytes = bytes;
  aiRecord.currentFormat = format;
  aiRecord.currentMeta = cleanMeta;
  aiRecord.status = 'stripped';
  aiRecord.copiedFromName = null;
  aiRecord.copiedFromFormat = null;
  aiRecord.timelineDate = null;
  aiRecord.synthesizedDate = false;
  aiRecord.injectedTypes = [];
  aiRecord.convertedFrom = null;

  return { removedTags, savedBytes };
}

async function removeAllAiMetadata() {
  const aiRecords = state.rows.map((r) => r.ai).filter(Boolean);
  if (aiRecords.length === 0) return;

  let processed = 0;
  let totalRemovedTags = 0;
  let totalSavedBytes = 0;

  for (const ai of aiRecords) {
    const res = await stripSingleAiRecord(ai);
    processed++;
    totalRemovedTags += res.removedTags;
    totalSavedBytes += res.savedBytes;
  }

  showToast(
    `Removed metadata from ${processed} AI image${processed > 1 ? 's' : ''} (${totalRemovedTags} tags stripped, ${formatBytes(totalSavedBytes)} cleaned).`,
    'success'
  );
  render();
renderStripOnlyMode();
}

// ============================================================
// STEP 2: Copy Metadata from Original -> AI (One-by-One or All)
// ============================================================
async function copyMetadataForRow(rowId, { silent = false } = {}) {
  const rowIdx = state.rows.findIndex((r) => r.id === rowId);
  if (rowIdx === -1) return false;
  const row = state.rows[rowIdx];
  if (!row.original || !row.ai) return false;

  const orig = row.original;
  const ai = row.ai;

  const canFallbackDate = Boolean(state.options.fallbackDate && orig.timelineDate?.date);

  if (!orig.meta.hasMetadata && !canFallbackDate) {
    if (!silent) {
      showToast(`Line #${rowIdx + 1}: "${orig.name}" has no EXIF/XMP/IPTC metadata to copy.`, 'warn');
    }
    return false;
  }

  try {
    // Always start from stripped clean AI bytes so zero AI tags can survive
    const strippedTarget = stripImageMetadata(ai.initialBytes, {
      keepColorProfile: state.options.keepColorProfile,
    }).bytes;

    const transferOpts = {
      stripThumbnail: state.options.stripThumbnail,
      syncDimensions: state.options.syncDimensions,
      keepColorProfile: state.options.keepColorProfile,
      fallbackDate: canFallbackDate ? orig.timelineDate.date : null,
    };

    const result = state.options.matchOriginalFormat
      ? await copyImageMetadataMatchingFormat(orig.bytes, strippedTarget, transferOpts)
      : await copyImageMetadata(orig.bytes, strippedTarget, transferOpts);

    if (result.injectedTypes.length === 0) {
      if (!silent) {
        showToast(
          `Line #${rowIdx + 1}: Source metadata did not contain transferable EXIF/XMP/IPTC blocks for ${ai.initialFormat.toUpperCase()}.`,
          'warn'
        );
      }
      return false;
    }

    const updatedMeta = await inspectImage(result.bytes);
    ai.currentBytes = result.bytes;
    ai.currentFormat = result.format;
    ai.currentMeta = updatedMeta;
    ai.status = 'copied';
    ai.copiedFromName = orig.name;
    ai.copiedFromFormat = orig.format;
    ai.timelineDate = orig.timelineDate || null;
    ai.synthesizedDate = Boolean(result.synthesizedDate);
    ai.injectedTypes = result.injectedTypes;
    ai.convertedFrom = result.convertedFrom || null;

    if (!silent) {
      const convNote = ai.convertedFrom
        ? ` (matched original ${ai.currentFormat.toUpperCase()})`
        : '';
      const dateNote = ai.synthesizedDate
        ? ` using ${orig.timelineDate?.source || 'file'} date (${orig.timelineDate?.display})`
        : '';
      showToast(
        `Line #${rowIdx + 1}: Copied ${result.injectedTypes.join(' + ')}${dateNote} from "${orig.name}" into "${ai.name}"${convNote}.`,
        'success'
      );
    }
    render();
renderStripOnlyMode();
    return true;
  } catch (err) {
    if (!silent) {
      showToast(`Line #${rowIdx + 1} copy failed: ${err.message}`, 'error');
    }
    return false;
  }
}

async function copyAllPairedRows() {
  let copiedCount = 0;
  let skippedNoMeta = 0;

  for (const row of state.rows) {
    if (!row.original || !row.ai) continue;
    const canFallback = Boolean(state.options.fallbackDate && row.original.timelineDate?.date);
    if (!row.original.meta.hasMetadata && !canFallback) {
      skippedNoMeta++;
      continue;
    }
    const ok = await copyMetadataForRow(row.id, { silent: true });
    if (ok) copiedCount++;
  }

  if (copiedCount > 0) {
    showToast(
      `Copied Original metadata into ${copiedCount} AI image${copiedCount > 1 ? 's' : ''}${skippedNoMeta ? ` (${skippedNoMeta} source had no metadata)` : ''}.`,
      'success'
    );
  } else {
    showToast('No paired rows with transferable Original metadata found.', 'warn');
  }
  render();
renderStripOnlyMode();
}

// ============================================================
// Export / Download Helpers
// ============================================================
function buildOutputFilename(ai) {
  const ext = formatExtension(ai.currentFormat);
  if (state.options.useOriginalFilename && ai.status === 'copied' && ai.copiedFromName) {
    // If output format matches Original format, keep exact original filename & extension (.jpg/.jpeg/.JPG/.png/.webp)
    if (ai.copiedFromFormat === ai.currentFormat && /\.[a-z0-9]+$/i.test(ai.copiedFromName)) {
      return ai.copiedFromName;
    }
    const origStem = ai.copiedFromName.replace(/\.[^.]+$/, '');
    return `${origStem}${ext}`;
  }
  const stem = ai.name.replace(/\.[^.]+$/, '');
  const suffix = ai.status === 'copied' ? '_synced' : ai.status === 'stripped' ? '_clean' : '';
  return `${stem}${suffix}${ext}`;
}

function triggerBlobDownload(bytes, mime, filename) {
  const blob = new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function downloadSingleAi(rowId) {
  const row = state.rows.find((r) => r.id === rowId);
  if (!row?.ai) return;
  const filename = buildOutputFilename(row.ai);
  triggerBlobDownload(row.ai.currentBytes, formatMimeType(row.ai.currentFormat), filename);
  showToast(`Downloaded "${filename}".`, 'success');
}

function downloadAllZip() {
  const aiRecords = state.rows.map((r) => r.ai).filter(Boolean);
  if (aiRecords.length === 0) return;

  const files = aiRecords.map((ai) => ({
    name: buildOutputFilename(ai),
    bytes: ai.currentBytes,
    lastModified: ai.timelineDate?.date || ai.lastModified || Date.now(),
  }));

  const zipBytes = createZipArchive(files);
  const stamp = new Date().toISOString().slice(0, 10);
  const zipName = `metabridge_phone_ready_${stamp}.zip`;
  triggerBlobDownload(zipBytes, 'application/zip', zipName);
  showToast(
    `Exported ${files.length} image${files.length > 1 ? 's' : ''} in "${zipName}" with original timestamps preserved.`,
    'success'
  );
}

// ============================================================
// Inspector & Side-by-Side Diff Modal
// ============================================================
function groupTags(tags) {
  const groups = new Map();
  for (const tag of tags || []) {
    if (!groups.has(tag.group)) groups.set(tag.group, []);
    groups.get(tag.group).push(tag);
  }
  return groups;
}

function openInspectorModal(record, side, rowNumber) {
  const isAi = side === 'ai' || side === 'strip-only';
  const meta = isAi ? record.currentMeta : record.meta;
  const format = isAi ? record.currentFormat : record.format;

  els.modalEyebrow.textContent =
    side === 'strip-only'
      ? `PHOTO #${String(rowNumber).padStart(2, '0')} · METADATA REMOVER (${record.status === 'stripped' ? 'CLEAN' : 'HAS METADATA'})`
      : side === 'ai'
        ? `LINE #${String(rowNumber).padStart(2, '0')} · AI-GENERATED PHOTO (${record.status.toUpperCase()})`
        : `LINE #${String(rowNumber).padStart(2, '0')} · ORIGINAL SOURCE PHOTO`;
  els.modalTitle.textContent = record.name;

  state.activeModalJson = JSON.stringify(
    {
      file: record.name,
      role: side,
      format,
      dimensions: meta.width && meta.height ? `${meta.width}x${meta.height}` : null,
      byteSize: meta.byteSize,
      metadataBytes: meta.metadataBytes,
      hasMetadata: meta.hasMetadata,
      summary: meta.summary,
      tags: meta.tags,
      structure: meta.structure,
    },
    null,
    2
  );

  const dims = meta.width && meta.height ? `${meta.width} × ${meta.height}` : 'Unknown';
  const chunkChips = (meta.structure || [])
    .map((chunk) => {
      const cls = chunk.isMetadata
        ? 'chunk-chip chunk-meta'
        : chunk.kind === 'color' || chunk.kind === 'icc'
          ? 'chunk-chip chunk-color'
          : 'chunk-chip';
      return `<span class="${cls}">${escapeHtml(chunk.type)} · ${formatBytes(chunk.bytes)}</span>`;
    })
    .join('');

  let tagsHtml = '';
  if (!meta.tags || meta.tags.length === 0) {
    tagsHtml = `
      <div class="clean-empty-banner">
        0 Metadata Tags Found — This image is completely clean of EXIF, XMP, IPTC, PNG prompts, and C2PA credentials.
      </div>
    `;
  } else {
    const grouped = groupTags(meta.tags);
    for (const [groupName, groupEntries] of grouped.entries()) {
      const rows = groupEntries
        .map(
          (entry) => `
          <tr class="${entry.isAiIndicator ? 'row-ai-flag' : ''}">
            <th>${escapeHtml(entry.tag)}${entry.isAiIndicator ? ' <span class="meta-pill pill-warn">AI</span>' : ''}</th>
            <td>${escapeHtml(entry.value)}</td>
          </tr>
        `
        )
        .join('');
      tagsHtml += `
        <div class="meta-group-block">
          <h4>${escapeHtml(groupName)} (${groupEntries.length})</h4>
          <table class="meta-table"><tbody>${rows}</tbody></table>
        </div>
      `;
    }
  }

  els.modalBody.innerHTML = `
    <div class="inspect-hero">
      <img class="inspect-preview" src="${record.previewUrl}" alt="${escapeHtml(record.name)}" />
      <div class="inspect-facts">
        <div class="fact-box"><span>Format</span><strong>${escapeHtml(format.toUpperCase())}</strong></div>
        <div class="fact-box"><span>Resolution</span><strong>${escapeHtml(dims)}</strong></div>
        <div class="fact-box"><span>File Size</span><strong>${formatBytes(meta.byteSize)}</strong></div>
        <div class="fact-box"><span>Metadata Size</span><strong>${formatBytes(meta.metadataBytes)}</strong></div>
        <div class="fact-box"><span>Total Tags</span><strong>${meta.tagCount}</strong></div>
        <div class="fact-box"><span>EXIF Thumbnail</span><strong>${meta.hasEmbeddedThumbnail ? 'Present' : 'None'}</strong></div>
      </div>
    </div>

    <div class="meta-group-block">
      <h4>Binary File Container Segments / Chunks</h4>
      <div class="structure-strip">${chunkChips || '<span class="chunk-chip">No segments parsed</span>'}</div>
    </div>

    ${tagsHtml}
  `;

  els.inspectorModal.hidden = false;
}

function openCompareModal(row, rowNumber) {
  if (!row.original || !row.ai) return;

  els.modalEyebrow.textContent = `LINE #${String(rowNumber).padStart(2, '0')} · METADATA COMPARISON`;
  els.modalTitle.textContent = `${row.original.name}  →  ${row.ai.name}`;

  state.activeModalJson = JSON.stringify(
    {
      line: rowNumber,
      original: { name: row.original.name, tags: row.original.meta.tags },
      aiBefore: { name: row.ai.name, tags: row.ai.initialMeta.tags },
      aiAfter: {
        name: buildOutputFilename(row.ai),
        status: row.ai.status,
        tags: row.ai.currentMeta.tags,
      },
    },
    null,
    2
  );

  const renderList = (tags, emptyMsg) => {
    if (!tags || tags.length === 0) {
      return `<div class="clean-empty-banner" style="padding:14px;font-size:12px;">${escapeHtml(emptyMsg)}</div>`;
    }
    return `<div class="diff-list">${tags
      .map(
        (t) => `
        <div class="diff-item ${t.isAiIndicator ? 'ai-flag' : ''}">
          <strong>${escapeHtml(t.group)} · ${escapeHtml(t.tag)}</strong>
          <span>${escapeHtml(t.value)}</span>
        </div>
      `
      )
      .join('')}</div>`;
  };

  const statusBadge =
    row.ai.status === 'copied'
      ? '<span class="meta-pill pill-copied">Copied</span>'
      : row.ai.status === 'stripped'
        ? '<span class="meta-pill pill-clean">Clean</span>'
        : '<span class="meta-pill pill-warn">Unstripped</span>';

  els.modalBody.innerHTML = `
    <div class="diff-grid">
      <div class="diff-col">
        <h4>
          <span>1. Original Photo</span>
          <span class="meta-pill pill-orig">${row.original.meta.tagCount} tags</span>
        </h4>
        ${renderList(row.original.meta.tags, 'Original photo contains no metadata.')}
      </div>

      <div class="diff-col">
        <h4>
          <span>2. AI Photo (Uploaded)</span>
          <span class="meta-pill pill-warn">${row.ai.initialMeta.tagCount} tags</span>
        </h4>
        ${renderList(row.ai.initialMeta.tags, 'Uploaded AI image had 0 metadata tags.')}
      </div>

      <div class="diff-col">
        <h4>
          <span>3. AI Photo (Current Output)</span>
          ${statusBadge}
        </h4>
        ${renderList(row.ai.currentMeta.tags, 'Clean · 0 metadata tags remaining!')}
      </div>
    </div>
  `;

  els.inspectorModal.hidden = false;
}

function closeModal() {
  els.inspectorModal.hidden = true;
}

// ============================================================
// UI Rendering
// ============================================================
function formatOriginalSummaryPills(orig) {
  const meta = orig.meta;
  const pills = [];
  if (orig.timelineDate?.display) {
    pills.push(
      `<span class="meta-pill pill-info" title="Phone gallery timeline date (${escapeHtml(orig.timelineDate.source)})">📅 ${escapeHtml(orig.timelineDate.display)} · ${escapeHtml(orig.timelineDate.source)}</span>`
    );
  }
  if (!meta.hasMetadata) {
    pills.push(
      `<span class="meta-pill">${orig.timelineDate ? 'No EXIF (uses date fallback)' : 'No metadata in source'}</span>`
    );
    return pills.join('');
  }
  const camera = [meta.summary.make, meta.summary.model].filter(Boolean).join(' ').trim();
  if (camera) {
    // Avoid duplicating Make if Model already includes Make (e.g. "Canon EOS R5")
    const cleanCam =
      meta.summary.make &&
      meta.summary.model &&
      meta.summary.model.toLowerCase().startsWith(meta.summary.make.toLowerCase())
        ? meta.summary.model
        : camera;
    pills.push(`<span class="meta-pill pill-orig">${escapeHtml(cleanCam)}</span>`);
  }
  pills.push(`<span class="meta-pill">${meta.tagCount} tags</span>`);
  if (meta.hasExif) pills.push(`<span class="meta-pill">EXIF</span>`);
  if (meta.hasXmp) pills.push(`<span class="meta-pill">XMP</span>`);
  if (meta.hasIptc) pills.push(`<span class="meta-pill">IPTC</span>`);
  if (meta.summary.gps) pills.push(`<span class="meta-pill pill-info">GPS</span>`);
  if (meta.hasEmbeddedThumbnail) {
    pills.push(`<span class="meta-pill" title="Contains embedded EXIF thumbnail">Thumb</span>`);
  }
  return pills.join('');
}

function formatAiSummaryPills(ai) {
  const meta = ai.currentMeta;
  const pills = [];

  if (ai.status === 'copied') {
    pills.push(`<span class="meta-pill pill-copied">✓ Metadata Copied (${meta.tagCount} tags)</span>`);
    if (ai.timelineDate?.display) {
      pills.push(
        `<span class="meta-pill pill-info" title="Will appear on this date in your phone gallery">📅 ${escapeHtml(ai.timelineDate.display)}</span>`
      );
    }
    if (meta.summary.model) {
      pills.push(`<span class="meta-pill pill-orig">${escapeHtml(meta.summary.model)}</span>`);
    }
    if (meta.summary.gps) {
      pills.push(`<span class="meta-pill pill-info">GPS</span>`);
    }
  } else if (ai.status === 'stripped' || !meta.hasMetadata) {
    pills.push(`<span class="meta-pill pill-clean">✓ Clean · 0 Metadata</span>`);
    if (ai.initialMeta.tagCount > 0) {
      pills.push(`<span class="meta-pill">${ai.initialMeta.tagCount} removed</span>`);
    }
  } else {
    pills.push(`<span class="meta-pill pill-warn">⚠ ${meta.tagCount} Metadata Tags</span>`);
    if (meta.aiIndicatorCount > 0) {
      pills.push(`<span class="meta-pill pill-warn">AI Tag Detected</span>`);
    }
    if (meta.hasC2pa) {
      pills.push(`<span class="meta-pill pill-warn">C2PA</span>`);
    }
    if (meta.hasExif) pills.push(`<span class="meta-pill">EXIF</span>`);
    if (meta.hasXmp) pills.push(`<span class="meta-pill">XMP</span>`);
  }

  return pills.join('');
}

function rowMatchesFilter(row) {
  if (state.filter === 'all') return true;
  if (state.filter === 'unstripped') return Boolean(row.ai && row.ai.status === 'raw');
  if (state.filter === 'clean') return Boolean(row.ai && row.ai.status === 'stripped');
  if (state.filter === 'copied') return Boolean(row.ai && row.ai.status === 'copied');
  return true;
}

function renderOriginalSlot(row, rowIdx) {
  const numStr = String(rowIdx + 1).padStart(2, '0');
  const orig = row.original;

  if (!orig) {
    return `
      <div class="slot-empty slot-empty-orig" data-action="pick-slot" data-row-id="${row.id}" data-side="original">
        <strong>Line #${numStr} — No Original Photo</strong>
        <span>Click or drop an Original photo here</span>
      </div>
    `;
  }

  const dims =
    orig.meta.width && orig.meta.height ? `${orig.meta.width} × ${orig.meta.height}` : '—';

  return `
    <div class="slot-card slot-card-orig" data-drop-row="${row.id}" data-drop-side="original">
      <div class="thumb-wrap" data-action="inspect" data-row-id="${row.id}" data-side="original" title="Click to inspect Original metadata">
        <img src="${orig.previewUrl}" alt="${escapeHtml(orig.name)}" loading="lazy" />
        <span class="row-index-badge">#${numStr}</span>
      </div>
      <div class="slot-body">
        <div>
          <div class="slot-top-line">
            <span class="file-name" title="${escapeHtml(orig.name)}">${escapeHtml(orig.name)}</span>
            <span class="format-pill">${escapeHtml(orig.format)}</span>
          </div>
          <div class="file-specs">
            <span>${dims}</span>
            <span>·</span>
            <span>${formatBytes(orig.meta.byteSize)}</span>
            ${orig.meta.metadataBytes > 0 ? `<span>· ${formatBytes(orig.meta.metadataBytes)} meta</span>` : ''}
          </div>
        </div>

        <div class="meta-badges">${formatOriginalSummaryPills(orig)}</div>

        <div class="slot-actions">
          <button type="button" class="mini-btn" data-action="inspect" data-row-id="${row.id}" data-side="original">Inspect</button>
          <button type="button" class="mini-btn" data-action="pick-slot" data-row-id="${row.id}" data-side="original">Replace</button>
          <button type="button" class="mini-btn mini-btn-danger" data-action="remove-slot" data-row-id="${row.id}" data-side="original">Remove</button>
          <div class="slot-reorder">
            <button type="button" class="tiny-icon-btn" data-action="move-slot" data-row-idx="${rowIdx}" data-side="original" data-delta="-1" title="Move Original up" ${rowIdx === 0 ? 'disabled' : ''}>↑</button>
            <button type="button" class="tiny-icon-btn" data-action="move-slot" data-row-idx="${rowIdx}" data-side="original" data-delta="1" title="Move Original down" ${rowIdx === state.rows.length - 1 ? 'disabled' : ''}>↓</button>
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderBridge(row, rowIdx) {
  const numStr = String(rowIdx + 1).padStart(2, '0');
  const hasBoth = Boolean(row.original && row.ai);
  const origHasCopyableData = Boolean(
    row.original?.meta?.hasMetadata ||
      (state.options.fallbackDate && row.original?.timelineDate?.date)
  );

  let btnClass = 'btn-copy-row disabled-pair';
  let btnLabel = 'Copy Metadata →';
  let subText = 'Upload both images to copy';
  let subClass = 'bridge-sub';
  let disabled = true;

  if (hasBoth && !origHasCopyableData) {
    btnLabel = 'No Source Meta';
    subText = 'Original has 0 metadata tags';
  } else if (hasBoth) {
    disabled = false;
    if (row.ai.status === 'copied') {
      btnClass = 'btn-copy-row copied';
      btnLabel = 'Copied ✓ · Re-copy';
      subText = row.ai.synthesizedDate
        ? `Date EXIF created (${row.original.timelineDate?.source || 'File'})`
        : `${row.ai.injectedTypes.join(' + ')} injected`;
      subClass = 'bridge-sub copied-detail';
    } else if (row.ai.status === 'stripped') {
      btnClass = 'btn-copy-row ready';
      btnLabel = 'Copy Metadata →';
      subText = row.original.meta.hasMetadata
        ? 'AI is clean · ready to copy'
        : `Uses ${row.original.timelineDate?.source || 'file'} date`;
    } else {
      btnClass = 'btn-copy-row needs-strip';
      btnLabel = 'Strip & Copy →';
      subText = 'Run Step 1 first or strip+copy now';
    }
  }

  return `
    <div class="pair-bridge">
      <span class="bridge-line-label">LINE #${numStr}</span>
      <button type="button" class="${btnClass}" data-action="copy-row" data-row-id="${row.id}" ${disabled ? 'disabled' : ''}>
        ${btnLabel}
      </button>
      <span class="${subClass}">${escapeHtml(subText)}</span>
      ${
        hasBoth
          ? `<button type="button" class="bridge-compare-btn" data-action="compare-row" data-row-id="${row.id}">Compare Metadata</button>`
          : ''
      }
    </div>
  `;
}

function renderAiSlot(row, rowIdx) {
  const numStr = String(rowIdx + 1).padStart(2, '0');
  const ai = row.ai;

  if (!ai) {
    return `
      <div class="slot-empty slot-empty-ai" data-action="pick-slot" data-row-id="${row.id}" data-side="ai">
        <strong>Line #${numStr} — No AI Image</strong>
        <span>Click or drop an AI-generated photo here</span>
      </div>
    `;
  }

  const meta = ai.currentMeta;
  const dims = meta.width && meta.height ? `${meta.width} × ${meta.height}` : '—';
  const stateCls =
    ai.status === 'copied' ? 'state-copied' : ai.status === 'stripped' ? 'state-clean' : '';

  const byteDiff = ai.currentBytes.length - ai.initialBytes.length;
  const deltaHtml =
    byteDiff < 0
      ? `<span class="size-delta">(${formatBytes(Math.abs(byteDiff))} cleaned)</span>`
      : '';

  const formatLabel = ai.convertedFrom
    ? `${ai.convertedFrom} → ${ai.currentFormat}`
    : ai.currentFormat;
  const outputFilename = buildOutputFilename(ai);
  const showOutputName = ai.status === 'copied' && outputFilename !== ai.name;

  return `
    <div class="slot-card slot-card-ai ${stateCls}" data-drop-row="${row.id}" data-drop-side="ai">
      <div class="thumb-wrap" data-action="inspect" data-row-id="${row.id}" data-side="ai" title="Click to inspect current AI image metadata">
        <img src="${ai.previewUrl}" alt="${escapeHtml(ai.name)}" loading="lazy" />
        <span class="row-index-badge">#${numStr}</span>
      </div>
      <div class="slot-body">
        <div>
          <div class="slot-top-line">
            <span class="file-name" title="${escapeHtml(ai.name)}">${escapeHtml(ai.name)}</span>
            <span class="format-pill ${ai.convertedFrom ? 'converted' : ''}">${escapeHtml(formatLabel)}</span>
          </div>
          <div class="file-specs">
            <span>${dims}</span>
            <span>·</span>
            <span>${formatBytes(ai.currentBytes.length)}</span>
            ${deltaHtml}
            ${showOutputName ? `<span class="size-delta" title="Export filename">· Saves as ${escapeHtml(outputFilename)}</span>` : ''}
          </div>
        </div>

        <div class="meta-badges">${formatAiSummaryPills(ai)}</div>

        <div class="slot-actions">
          <button type="button" class="mini-btn" data-action="inspect" data-row-id="${row.id}" data-side="ai">Inspect</button>
          <button type="button" class="mini-btn" data-action="strip-row" data-row-id="${row.id}" title="Strip metadata from this AI photo only">${ai.status === 'copied' ? 'Reset Clean' : 'Strip'}</button>
          <button type="button" class="mini-btn mini-btn-download" data-action="download-row" data-row-id="${row.id}">Download</button>
          <button type="button" class="mini-btn" data-action="pick-slot" data-row-id="${row.id}" data-side="ai">Replace</button>
          <button type="button" class="mini-btn mini-btn-danger" data-action="remove-slot" data-row-id="${row.id}" data-side="ai">Remove</button>
          <div class="slot-reorder">
            <button type="button" class="tiny-icon-btn" data-action="move-slot" data-row-idx="${rowIdx}" data-side="ai" data-delta="-1" title="Move AI image up" ${rowIdx === 0 ? 'disabled' : ''}>↑</button>
            <button type="button" class="tiny-icon-btn" data-action="move-slot" data-row-idx="${rowIdx}" data-side="ai" data-delta="1" title="Move AI image down" ${rowIdx === state.rows.length - 1 ? 'disabled' : ''}>↓</button>
          </div>
        </div>
      </div>
    </div>
  `;
}

function render() {
  const originals = getColumnItems('original');
  const ais = getColumnItems('ai');
  const unstrippedAis = ais.filter((a) => a.status === 'raw');
  const cleanAis = ais.filter((a) => a.status === 'stripped');
  const copiedAis = ais.filter((a) => a.status === 'copied');
  const pairedCount = state.rows.filter((r) => r.original && r.ai).length;

  // Update header stats
  els.statOriginalCount.textContent = String(originals.length);
  els.statAiCount.textContent = String(ais.length);
  els.statCleanCount.textContent = String(cleanAis.length + copiedAis.length);
  els.statCopiedCount.textContent = String(copiedAis.length);

  // Update upload card actions
  els.sortOriginalsBtn.disabled = originals.length < 2;
  els.clearOriginalsBtn.disabled = originals.length === 0;
  els.sortAiBtn.disabled = ais.length < 2;
  els.clearAiBtn.disabled = ais.length === 0;

  // Step 1 Bulk Strip button state
  els.removeAllAiMetaBtn.disabled = ais.length === 0;
  els.unstrippedAiBadge.textContent = String(unstrippedAis.length > 0 ? unstrippedAis.length : ais.length);
  if (ais.length > 0 && unstrippedAis.length === 0) {
    els.removeAllAiMetaBtn.classList.add('all-clean');
    els.removeAllAiBtnLabel.textContent = 'All AI Metadata Removed ✓';
  } else {
    els.removeAllAiMetaBtn.classList.remove('all-clean');
    els.removeAllAiBtnLabel.textContent = 'Remove All AI Metadata';
  }

  // Step 2 & 3 controls
  els.copyAllPairsBtn.disabled = pairedCount === 0;
  els.downloadAllZipBtn.disabled = ais.length === 0;
  els.resetAllBtn.disabled = state.rows.length === 0;
  els.matchByNameBtn.disabled = originals.length === 0 || ais.length === 0;

  // Filter buttons active state
  for (const btn of els.filterPills) {
    btn.classList.toggle('active', btn.dataset.filter === state.filter);
  }

  // Rows list
  els.rowCountPill.textContent = `${state.rows.length} line${state.rows.length === 1 ? '' : 's'}`;
  const hasRows = state.rows.length > 0;
  els.emptyState.hidden = hasRows;
  els.pairsColHeaders.hidden = !hasRows;

  if (!hasRows) {
    els.pairsList.innerHTML = '';
    return;
  }

  const visibleEntries = state.rows
    .map((row, idx) => ({ row, idx }))
    .filter(({ row }) => rowMatchesFilter(row));

  if (visibleEntries.length === 0) {
    els.pairsList.innerHTML = `
      <div class="empty-state" style="padding:26px 16px;">
        <p style="margin:0;">No lines match the current filter (<strong>${escapeHtml(state.filter)}</strong>).</p>
      </div>
    `;
    return;
  }

  els.pairsList.innerHTML = visibleEntries
    .map(({ row, idx }) => {
      const rowCls = row.ai?.status === 'copied' ? 'pair-row row-copied' : 'pair-row';
      return `
        <article class="${rowCls}" data-row-id="${row.id}">
          ${renderOriginalSlot(row, idx)}
          ${renderBridge(row, idx)}
          ${renderAiSlot(row, idx)}
        </article>
      `;
    })
    .join('');
}

// ============================================================
// Mode 2: Standalone One-by-One Metadata Removal Helpers
// ============================================================
function setActiveMode(mode) {
  state.mode = mode === 'strip' ? 'strip' : 'pair';
  const isPair = state.mode === 'pair';
  els.pairModeView.hidden = !isPair;
  els.stripOnlyView.hidden = isPair;
  els.headerStats.hidden = !isPair;

  els.modeTabPair.classList.toggle('active', isPair);
  els.modeTabPair.setAttribute('aria-selected', String(isPair));
  els.modeTabStrip.classList.toggle('active', !isPair);
  els.modeTabStrip.setAttribute('aria-selected', String(!isPair));
  renderStripOnlyMode();
}

async function addStripOnlyFiles(fileList) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;

  let added = 0;
  for (const file of files) {
    try {
      const record = await createImageRecord(file, 'ai');
      state.stripOnlyItems.push(record);
      added++;
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  if (added > 0) {
    showToast(`Added ${added} photo${added > 1 ? 's' : ''} ready for one-by-one metadata removal.`, 'success');
  }
  renderStripOnlyMode();
}

async function stripOneStandaloneItem(itemId, { silent = false } = {}) {
  const idx = state.stripOnlyItems.findIndex((item) => item.id === itemId);
  if (idx === -1) return null;
  const item = state.stripOnlyItems[idx];

  const { bytes, format } = stripImageMetadata(item.initialBytes, {
    keepColorProfile: state.stripOnlyKeepColor,
  });
  const cleanMeta = await inspectImage(bytes);
  const removedTags = item.initialMeta.tagCount;
  const savedBytes = Math.max(0, item.initialBytes.length - bytes.length);

  item.currentBytes = bytes;
  item.currentFormat = format;
  item.currentMeta = cleanMeta;
  item.status = 'stripped';

  if (!silent) {
    showToast(
      `Photo #${idx + 1} ("${item.name}"): Removed ${removedTags} metadata tag${removedTags === 1 ? '' : 's'} (${formatBytes(savedBytes)} cleaned).`,
      'success'
    );
  }
  renderStripOnlyMode();
  return { removedTags, savedBytes };
}

function restoreOneStandaloneItem(itemId) {
  const item = state.stripOnlyItems.find((i) => i.id === itemId);
  if (!item) return;
  item.currentBytes = item.initialBytes;
  item.currentFormat = item.initialFormat;
  item.currentMeta = item.initialMeta;
  item.status = item.initialMeta.hasMetadata ? 'raw' : 'stripped';
  showToast(`Restored original metadata on "${item.name}".`, 'info');
  renderStripOnlyMode();
}

function downloadOneStandaloneItem(itemId) {
  const item = state.stripOnlyItems.find((i) => i.id === itemId);
  if (!item) return;
  const stem = item.name.replace(/\.[^.]+$/, '');
  const ext = formatExtension(item.currentFormat);
  const filename = item.status === 'stripped' ? `${stem}_clean${ext}` : item.name;
  triggerBlobDownload(item.currentBytes, formatMimeType(item.currentFormat), filename);
  showToast(`Downloaded "${filename}".`, 'success');
}

function removeOneStandaloneItem(itemId) {
  const idx = state.stripOnlyItems.findIndex((i) => i.id === itemId);
  if (idx === -1) return;
  revokeRecordUrl(state.stripOnlyItems[idx]);
  state.stripOnlyItems.splice(idx, 1);
  renderStripOnlyMode();
}

function formatStripOnlyBadges(item) {
  const meta = item.currentMeta;
  const pills = [];
  if (item.status === 'stripped' || !meta.hasMetadata) {
    pills.push(`<span class="meta-pill pill-clean">✓ Clean · 0 Metadata</span>`);
    if (item.initialMeta.tagCount > 0) {
      pills.push(`<span class="meta-pill">${item.initialMeta.tagCount} tags removed</span>`);
    }
    return pills.join('');
  }

  pills.push(`<span class="meta-pill pill-warn">⚠ ${meta.tagCount} Metadata Tags</span>`);
  if (meta.summary.model) {
    pills.push(`<span class="meta-pill pill-orig">${escapeHtml(meta.summary.model)}</span>`);
  }
  if (meta.summary.gps) {
    pills.push(`<span class="meta-pill pill-info">GPS</span>`);
  }
  if (meta.aiIndicatorCount > 0) {
    pills.push(`<span class="meta-pill pill-warn">AI Tag</span>`);
  }
  if (meta.hasC2pa) {
    pills.push(`<span class="meta-pill pill-warn">C2PA</span>`);
  }
  if (meta.hasExif) pills.push(`<span class="meta-pill">EXIF</span>`);
  if (meta.hasXmp) pills.push(`<span class="meta-pill">XMP</span>`);
  if (meta.hasIptc) pills.push(`<span class="meta-pill">IPTC</span>`);
  return pills.join('');
}

function renderStripOnlyMode() {
  const items = state.stripOnlyItems;
  const unstrippedCount = items.filter((i) => i.status === 'raw').length;
  const cleanCount = items.filter((i) => i.status === 'stripped').length;

  // Header tab badge
  els.stripTabBadge.hidden = items.length === 0;
  els.stripTabBadge.textContent = String(items.length);

  els.stripOnlyCountPill.textContent = `${items.length} photo${items.length === 1 ? '' : 's'} · ${cleanCount} clean`;
  els.stripOnlyClearBtn.disabled = items.length === 0;
  els.stripOnlyRemoveAllBtn.disabled = unstrippedCount === 0;
  els.stripOnlyDownloadZipBtn.disabled = items.length === 0;
  els.stripOnlyEmptyState.hidden = items.length > 0;

  if (items.length === 0) {
    els.stripOnlyList.innerHTML = '';
    return;
  }

  els.stripOnlyList.innerHTML = items
    .map((item, idx) => {
      const numStr = String(idx + 1).padStart(2, '0');
      const isClean = item.status === 'stripped' || !item.currentMeta.hasMetadata;
      const meta = item.currentMeta;
      const dims = meta.width && meta.height ? `${meta.width} × ${meta.height}` : '—';
      const saved = Math.max(0, item.initialBytes.length - item.currentBytes.length);

      return `
        <article class="strip-row ${isClean ? 'is-clean' : ''}" data-strip-id="${item.id}">
          <div class="thumb-wrap" data-strip-action="inspect" data-strip-id="${item.id}" title="Click to inspect metadata">
            <img src="${item.previewUrl}" alt="${escapeHtml(item.name)}" loading="lazy" />
            <span class="row-index-badge">#${numStr}</span>
          </div>

          <div class="strip-row-info">
            <div class="slot-top-line">
              <span class="file-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span>
              <span class="format-pill">${escapeHtml(item.currentFormat)}</span>
            </div>
            <div class="file-specs">
              <span>${dims}</span>
              <span>·</span>
              <span>${formatBytes(item.currentBytes.length)}</span>
              ${saved > 0 ? `<span class="size-delta">(${formatBytes(saved)} cleaned)</span>` : ''}
            </div>
            <div class="meta-badges">${formatStripOnlyBadges(item)}</div>
          </div>

          <div class="strip-row-actions">
            <button type="button" class="btn-remove-single ${isClean ? 'done' : ''}" data-strip-action="strip" data-strip-id="${item.id}" ${isClean ? 'disabled' : ''}>
              ${isClean ? '✓ Metadata Removed' : 'Remove Metadata'}
            </button>
            <button type="button" class="mini-btn" data-strip-action="inspect" data-strip-id="${item.id}">Inspect</button>
            ${
              isClean && item.initialMeta.hasMetadata
                ? `<button type="button" class="mini-btn" data-strip-action="restore" data-strip-id="${item.id}" title="Undo metadata removal">Undo</button>`
                : ''
            }
            <button type="button" class="mini-btn mini-btn-download" data-strip-action="download" data-strip-id="${item.id}">Download</button>
            <button type="button" class="mini-btn mini-btn-danger" data-strip-action="delete" data-strip-id="${item.id}" title="Remove from list">×</button>
          </div>
        </article>
      `;
    })
    .join('');
}

// ============================================================
// Event Wiring
// ============================================================
els.modeTabPair.addEventListener('click', () => setActiveMode('pair'));
els.modeTabStrip.addEventListener('click', () => setActiveMode('strip'));

// Standalone Strip-Only dropzone & events
els.browseStripOnlyBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  els.stripOnlyFileInput.click();
});
els.stripOnlyDropTrigger.addEventListener('click', () => {
  els.stripOnlyFileInput.click();
});
els.stripOnlyFileInput.addEventListener('change', async (e) => {
  await addStripOnlyFiles(e.target.files);
  els.stripOnlyFileInput.value = '';
});
els.stripOnlyDropzone.addEventListener('dragover', (e) => {
  e.preventDefault();
  els.stripOnlyDropzone.classList.add('drag-over');
});
els.stripOnlyDropzone.addEventListener('dragleave', (e) => {
  if (!els.stripOnlyDropzone.contains(e.relatedTarget)) {
    els.stripOnlyDropzone.classList.remove('drag-over');
  }
});
els.stripOnlyDropzone.addEventListener('drop', async (e) => {
  e.preventDefault();
  els.stripOnlyDropzone.classList.remove('drag-over');
  if (e.dataTransfer?.files?.length) {
    await addStripOnlyFiles(e.dataTransfer.files);
  }
});

els.stripOnlyKeepColor.addEventListener('change', (e) => {
  state.stripOnlyKeepColor = e.target.checked;
});

els.stripOnlyClearBtn.addEventListener('click', () => {
  for (const item of state.stripOnlyItems) revokeRecordUrl(item);
  state.stripOnlyItems = [];
  showToast('Cleared metadata remover list.', 'info');
  renderStripOnlyMode();
});

els.stripOnlyRemoveAllBtn.addEventListener('click', async () => {
  let count = 0;
  let totalTags = 0;
  for (const item of state.stripOnlyItems) {
    if (item.status === 'raw') {
      const res = await stripOneStandaloneItem(item.id, { silent: true });
      if (res) {
        count++;
        totalTags += res.removedTags;
      }
    }
  }
  if (count > 0) {
    showToast(`Removed metadata from ${count} photo${count > 1 ? 's' : ''} (${totalTags} tags stripped).`, 'success');
  }
  renderStripOnlyMode();
});

els.stripOnlyDownloadZipBtn.addEventListener('click', () => {
  if (state.stripOnlyItems.length === 0) return;
  const files = state.stripOnlyItems.map((item) => {
    const stem = item.name.replace(/\.[^.]+$/, '');
    const ext = formatExtension(item.currentFormat);
    return {
      name: item.status === 'stripped' ? `${stem}_clean${ext}` : item.name,
      bytes: item.currentBytes,
    };
  });
  const zipBytes = createZipArchive(files);
  const stamp = new Date().toISOString().slice(0, 10);
  const zipName = `metabridge_clean_photos_${stamp}.zip`;
  triggerBlobDownload(zipBytes, 'application/zip', zipName);
  showToast(`Downloaded ${files.length} photo${files.length > 1 ? 's' : ''} in "${zipName}".`, 'success');
});

els.stripOnlyList.addEventListener('click', async (e) => {
  const actionEl = e.target.closest('[data-strip-action]');
  if (!actionEl) return;
  const action = actionEl.dataset.stripAction;
  const itemId = Number(actionEl.dataset.stripId);

  if (action === 'strip') {
    await stripOneStandaloneItem(itemId);
  } else if (action === 'restore') {
    restoreOneStandaloneItem(itemId);
  } else if (action === 'download') {
    downloadOneStandaloneItem(itemId);
  } else if (action === 'delete') {
    removeOneStandaloneItem(itemId);
  } else if (action === 'inspect') {
    const idx = state.stripOnlyItems.findIndex((i) => i.id === itemId);
    if (idx !== -1) openInspectorModal(state.stripOnlyItems[idx], 'strip-only', idx + 1);
  }
});
function setupDropzone(zoneEl, triggerEl, fileInput, browseBtn, side) {
  browseBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    fileInput.click();
  });

  triggerEl.addEventListener('click', () => {
    fileInput.click();
  });

  fileInput.addEventListener('change', async (e) => {
    await addBulkFiles(e.target.files, side);
    fileInput.value = '';
  });

  zoneEl.addEventListener('dragover', (e) => {
    e.preventDefault();
    zoneEl.classList.add('drag-over');
  });

  zoneEl.addEventListener('dragleave', (e) => {
    if (!zoneEl.contains(e.relatedTarget)) {
      zoneEl.classList.remove('drag-over');
    }
  });

  zoneEl.addEventListener('drop', async (e) => {
    e.preventDefault();
    zoneEl.classList.remove('drag-over');
    if (e.dataTransfer?.files?.length) {
      await addBulkFiles(e.dataTransfer.files, side);
    }
  });
}

setupDropzone(
  els.originalDropzone,
  els.originalDropTrigger,
  els.originalFileInput,
  els.browseOriginalsBtn,
  'original'
);
setupDropzone(
  els.aiDropzone,
  els.aiDropTrigger,
  els.aiFileInput,
  els.browseAiBtn,
  'ai'
);

els.sortOriginalsBtn.addEventListener('click', () => sortColumn('original'));
els.clearOriginalsBtn.addEventListener('click', () => clearColumn('original'));
els.sortAiBtn.addEventListener('click', () => sortColumn('ai'));
els.clearAiBtn.addEventListener('click', () => clearColumn('ai'));

els.removeAllAiMetaBtn.addEventListener('click', removeAllAiMetadata);
els.copyAllPairsBtn.addEventListener('click', copyAllPairedRows);
els.downloadAllZipBtn.addEventListener('click', downloadAllZip);

els.resetAllBtn.addEventListener('click', () => {
  for (const row of state.rows) {
    revokeRecordUrl(row.original);
    revokeRecordUrl(row.ai);
  }
  state.rows = [];
  state.filter = 'all';
  showToast('Workspace cleared.', 'info');
  render();
renderStripOnlyMode();
});

els.matchByNameBtn.addEventListener('click', matchRowsByFilename);

function addEmptyLine() {
  state.rows.push({ id: nextRowId++, original: null, ai: null });
  state.filter = 'all';
  render();
renderStripOnlyMode();
}

els.addEmptyRowBtn.addEventListener('click', addEmptyLine);
els.emptyAddLineBtn.addEventListener('click', addEmptyLine);

// Processing option toggles
els.optUseOriginalFilename.addEventListener('change', (e) => {
  state.options.useOriginalFilename = e.target.checked;
  render();
renderStripOnlyMode();
});
els.optFallbackDate.addEventListener('change', (e) => {
  state.options.fallbackDate = e.target.checked;
  render();
renderStripOnlyMode();
});
els.optStripThumbnail.addEventListener('change', (e) => {
  state.options.stripThumbnail = e.target.checked;
});
els.optSyncDimensions.addEventListener('change', (e) => {
  state.options.syncDimensions = e.target.checked;
});
els.optKeepColorProfile.addEventListener('change', (e) => {
  state.options.keepColorProfile = e.target.checked;
});
els.optMatchOriginalFormat.addEventListener('change', (e) => {
  state.options.matchOriginalFormat = e.target.checked;
  showToast(
    e.target.checked
      ? 'Output will automatically match the Original image file type (JPEG/PNG/WebP).'
      : 'Keeping original AI image file type (100% lossless native injection).',
    'info'
  );
});

// Filter tabs
for (const btn of els.filterPills) {
  btn.addEventListener('click', () => {
    state.filter = btn.dataset.filter;
    render();
renderStripOnlyMode();
  });
}

// Single-slot file picker
els.slotFileInput.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  const pending = state.pendingSlotUpload;
  state.pendingSlotUpload = null;
  els.slotFileInput.value = '';
  if (file && pending) {
    await setRowSlotFile(pending.rowId, pending.side, file);
  }
});

// Delegated Row Actions
els.pairsList.addEventListener('click', async (e) => {
  const actionEl = e.target.closest('[data-action]');
  if (!actionEl) return;

  const action = actionEl.dataset.action;
  const rowId = Number(actionEl.dataset.rowId);
  const side = actionEl.dataset.side;

  if (action === 'pick-slot') {
    state.pendingSlotUpload = { rowId, side };
    els.slotFileInput.click();
  } else if (action === 'remove-slot') {
    removeSlot(rowId, side);
    pruneTrailingEmptyRows();
    render();
renderStripOnlyMode();
  } else if (action === 'move-slot') {
    const rowIdx = Number(actionEl.dataset.rowIdx);
    const delta = Number(actionEl.dataset.delta);
    moveSlot(rowIdx, side, delta);
  } else if (action === 'copy-row') {
    await copyMetadataForRow(rowId);
  } else if (action === 'strip-row') {
    const rowIdx = state.rows.findIndex((r) => r.id === rowId);
    const row = state.rows[rowIdx];
    if (row?.ai) {
      await stripSingleAiRecord(row.ai);
      showToast(`Line #${rowIdx + 1}: Stripped all metadata from "${row.ai.name}".`, 'success');
      render();
renderStripOnlyMode();
    }
  } else if (action === 'download-row') {
    downloadSingleAi(rowId);
  } else if (action === 'inspect') {
    const rowIdx = state.rows.findIndex((r) => r.id === rowId);
    const row = state.rows[rowIdx];
    const record = row?.[side];
    if (record) openInspectorModal(record, side, rowIdx + 1);
  } else if (action === 'compare-row') {
    const rowIdx = state.rows.findIndex((r) => r.id === rowId);
    const row = state.rows[rowIdx];
    if (row) openCompareModal(row, rowIdx + 1);
  }
});

// Drag-and-drop directly onto an individual row slot
els.pairsList.addEventListener('dragover', (e) => {
  const target = e.target.closest('[data-drop-row], .slot-empty');
  if (!target) return;
  e.preventDefault();
  target.classList.add('slot-drag-over');
});

els.pairsList.addEventListener('dragleave', (e) => {
  const target = e.target.closest('[data-drop-row], .slot-empty');
  if (!target) return;
  if (!target.contains(e.relatedTarget)) {
    target.classList.remove('slot-drag-over');
  }
});

els.pairsList.addEventListener('drop', async (e) => {
  const target = e.target.closest('[data-drop-row], .slot-empty');
  if (!target) return;
  e.preventDefault();
  target.classList.remove('slot-drag-over');
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  const rowId = Number(target.dataset.dropRow || target.dataset.rowId);
  const side = target.dataset.dropSide || target.dataset.side;
  if (rowId && side) {
    await setRowSlotFile(rowId, side, file);
  }
});

// Modal events
els.closeModalBtn.addEventListener('click', closeModal);
els.inspectorModal.addEventListener('click', (e) => {
  if (e.target === els.inspectorModal) closeModal();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !els.inspectorModal.hidden) {
    closeModal();
  }
});
els.copyJsonBtn.addEventListener('click', async () => {
  if (!state.activeModalJson) return;
  try {
    await navigator.clipboard.writeText(state.activeModalJson);
    showToast('Copied metadata JSON to clipboard.', 'success');
  } catch {
    showToast('Clipboard permission unavailable in this context.', 'warn');
  }
});

// Theme toggle
els.themeToggleBtn.addEventListener('click', () => {
  const root = document.documentElement;
  const next = root.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
  root.setAttribute('data-theme', next);
  try {
    localStorage.setItem('metabridge-theme', next);
  } catch {
    // ignore storage restriction
  }
});

// Initialize saved theme + initial render
try {
  const savedTheme = localStorage.getItem('metabridge-theme');
  if (savedTheme === 'light' || savedTheme === 'dark') {
    document.documentElement.setAttribute('data-theme', savedTheme);
  }
} catch {
  // ignore
}

render();
renderStripOnlyMode();
