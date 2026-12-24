// Lightweight XMP XML extractor & AI-generation signature detector.

const AI_SIGNATURE_PATTERNS = [
  /midjourney/i,
  /dall[\s-]?e/i,
  /openai/i,
  /chatgpt/i,
  /stable[\s_-]?diffusion/i,
  /stability\.ai/i,
  /comfyui/i,
  /automatic1111/i,
  /invokeai/i,
  /novelai/i,
  /adobe\s*firefly/i,
  /firefly/i,
  /trainedalgorithmicmedia/i,
  /compositewithtrainedalgorithmicmedia/i,
  /algorithmicmedia/i,
  /c2pa/i,
  /jumbf/i,
  /google\s*(imagen|gemini|synthid)/i,
  /made\s*with\s*google\s*ai/i,
  /flux\.?1/i,
  /leonardo\.ai/i,
  /ideogram/i,
  /runwayml/i,
  /ai[\s_-]?generated/i,
  /negative\s*prompt:/i,
  /cfg\s*scale:/i,
];

const AI_TEXT_KEYS = new Set([
  'parameters',
  'prompt',
  'workflow',
  'sd-metadata',
  'dream',
  'generation_data',
  'negative_prompt',
  'seed',
  'steps',
  'sampler',
  'cfg scale',
  'model hash',
  'c2pa',
  'digital_source_type',
]);

function unescapeXml(str) {
  return str
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}

export function detectAiSignature(key, value) {
  const k = String(key || '').toLowerCase();
  const v = String(value || '');
  if (AI_TEXT_KEYS.has(k)) return true;
  if (k.includes('c2pa') || k.includes('jumbf') || k.includes('digitalsourcetype')) {
    return true;
  }
  for (const rx of AI_SIGNATURE_PATTERNS) {
    if (rx.test(k) || rx.test(v)) return true;
  }
  return false;
}

export function parseXmpXml(xmlText) {
  const entries = [];
  if (!xmlText || typeof xmlText !== 'string') return entries;

  const seen = new Set();
  const addEntry = (tag, value) => {
    const cleanVal = unescapeXml(value).replace(/\s+/g, ' ').trim();
    if (!cleanVal) return;
    const dedup = `${tag}=${cleanVal}`;
    if (seen.has(dedup)) return;
    seen.add(dedup);
    entries.push({
      group: detectAiSignature(tag, cleanVal) ? 'AI / Credentials' : 'XMP',
      tag,
      value: cleanVal.length > 400 ? `${cleanVal.slice(0, 400)}...` : cleanVal,
      isAiIndicator: detectAiSignature(tag, cleanVal),
    });
  };

  // Match key XMP attributes on rdf:Description or other elements: prefix:LocalName="value"
  const attrRegex = /\b([a-zA-Z0-9_-]+:[a-zA-Z0-9_-]+)\s*=\s*"([^"]+)"/g;
  let match;
  while ((match = attrRegex.exec(xmlText)) !== null) {
    const [, attrName, attrVal] = match;
    if (attrName.startsWith('xmlns:') || attrName === 'rdf:about' || attrName === 'rdf:parseType') {
      continue;
    }
    addEntry(attrName, attrVal);
  }

  // Match simple element values and rdf:Seq / rdf:Bag / rdf:Alt lists
  const interestingTags = [
    'xmp:CreatorTool',
    'xmp:CreateDate',
    'xmp:ModifyDate',
    'xmp:MetadataDate',
    'xmp:Rating',
    'xmp:Label',
    'dc:creator',
    'dc:description',
    'dc:title',
    'dc:rights',
    'dc:subject',
    'dc:format',
    'photoshop:DateCreated',
    'photoshop:Credit',
    'photoshop:Source',
    'photoshop:City',
    'photoshop:Country',
    'photoshop:AuthorsPosition',
    'tiff:Make',
    'tiff:Model',
    'tiff:Software',
    'aux:Lens',
    'exifEX:LensModel',
    'iptcExt:DigitalSourceType',
    'Iptc4xmpExt:DigitalSourceType',
    'plus:Licensor',
    'c2pa:manifest',
    'crs:Version',
  ];

  for (const tag of interestingTags) {
    const escaped = tag.replace(':', '\\:');
    const elemRegex = new RegExp(`<${escaped}\\b[^>]*>([\\s\\S]*?)</${escaped}>`, 'gi');
    while ((match = elemRegex.exec(xmlText)) !== null) {
      const inner = match[1];
      const liMatches = [...inner.matchAll(/<rdf:li\b[^>]*>([\s\S]*?)<\/rdf:li>/gi)];
      if (liMatches.length > 0) {
        const joined = liMatches.map((m) => unescapeXml(m[1])).filter(Boolean).join(', ');
        addEntry(tag, joined);
      } else {
        const stripped = inner.replace(/<[^>]+>/g, ' ').trim();
        addEntry(tag, stripped);
      }
    }
  }

  // Fallback check if XML mentions C2PA or trainedAlgorithmicMedia anywhere not captured above
  if (entries.length === 0 && xmlText.trim().length > 0) {
    const isAi = detectAiSignature('XMP', xmlText);
    entries.push({
      group: isAi ? 'AI / Credentials' : 'XMP',
      tag: 'XMP Packet',
      value: `${xmlText.length} chars raw XML`,
      isAiIndicator: isAi,
    });
  }

  return entries;
}
