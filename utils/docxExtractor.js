const zlib = require('zlib');

const EOCD_SIGNATURE = 0x06054b50;
const CD_SIGNATURE = 0x02014b50;
const LFH_SIGNATURE = 0x04034b50;

function decodeXmlEntities(str) {
  if (!str) return '';
  return str
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * Minimal pure-Node ZIP entry reader supporting Store (method 0) and Deflate (method 8).
 */
function readZipEntries(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw new Error('Invalid ZIP/DOCX buffer.');
  }

  let eocdOffset = -1;
  const minOffset = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= minOffset; i--) {
    if (buffer.readUInt32LE(i) === EOCD_SIGNATURE) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('DOCX archive directory signature not found.');
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  const entries = new Map();

  let ptr = cdOffset;
  for (let i = 0; i < totalEntries && ptr + 46 <= buffer.length; i++) {
    if (buffer.readUInt32LE(ptr) !== CD_SIGNATURE) break;
    const compressionMethod = buffer.readUInt16LE(ptr + 10);
    const compressedSize = buffer.readUInt32LE(ptr + 20);
    const nameLen = buffer.readUInt16LE(ptr + 28);
    const extraLen = buffer.readUInt16LE(ptr + 30);
    const commentLen = buffer.readUInt16LE(ptr + 32);
    const localHeaderOffset = buffer.readUInt32LE(ptr + 42);
    const entryName = buffer.toString('utf8', ptr + 46, ptr + 46 + nameLen);

    ptr += 46 + nameLen + extraLen + commentLen;

    if (localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(localHeaderOffset) !== LFH_SIGNATURE) {
      continue;
    }
    const lfhNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const compressedSlice = buffer.subarray(dataStart, dataStart + compressedSize);

    let data = null;
    if (compressionMethod === 0) {
      data = compressedSlice;
    } else if (compressionMethod === 8) {
      try {
        data = zlib.inflateRawSync(compressedSlice);
      } catch (_) {
        data = null;
      }
    }
    if (data) {
      entries.set(entryName, data);
    }
  }

  return entries;
}

function extractTextFromParagraphXml(pXml) {
  // Replace explicit breaks/tabs before stripping XML tags
  const withBreaks = pXml
    .replace(/<w:tab[^>]*\/>/g, '\t')
    .replace(/<w:(?:br|cr)[^>]*\/>/g, '\n');

  const parts = [];
  const textRe = /<w:t(?:\s+[^>]*)?>([\s\S]*?)<\/w:t>/g;
  let m;
  while ((m = textRe.exec(withBreaks)) !== null) {
    parts.push(decodeXmlEntities(m[1]));
  }
  if (parts.length === 0) {
    // Check direct raw breaks
    return '';
  }
  return parts.join('').replace(/[ \t]+\n/g, '\n').trim();
}

function parseDocxRels(relsXml) {
  const map = new Map();
  if (!relsXml) return map;
  const relRe = /<Relationship\b[^>]*\bId="([^"]+)"[^>]*\bTarget="([^"]+)"[^>]*\/?>/g;
  let m;
  while ((m = relRe.exec(relsXml)) !== null) {
    const target = m[2].replace(/^\/+/, '');
    const normalizedPath = target.startsWith('word/') ? target : `word/${target}`;
    map.set(m[1], normalizedPath);
  }
  return map;
}

function extractImageRelIds(xmlChunk) {
  const ids = [];
  const embedRe = /(?:r:embed|r:link)="([^"]+)"/g;
  let m;
  while ((m = embedRe.exec(xmlChunk)) !== null) {
    ids.push(m[1]);
  }
  return ids;
}

function parseTableXml(tblXml) {
  const rows = [];
  const rowRe = /<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g;
  let rMatch;
  while ((rMatch = rowRe.exec(tblXml)) !== null) {
    const cells = [];
    const cellRe = /<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g;
    let cMatch;
    while ((cMatch = cellRe.exec(rMatch[1])) !== null) {
      const pRe = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
      const cellLines = [];
      let pMatch;
      while ((pMatch = pRe.exec(cMatch[1])) !== null) {
        const line = extractTextFromParagraphXml(pMatch[1]);
        if (line) cellLines.push(line);
      }
      cells.push(cellLines.join('\n').trim());
    }
    if (cells.some((c) => c.length > 0)) {
      rows.push(cells);
    }
  }
  return rows;
}

/**
 * Extracts ordered content blocks (text lines, tables, embedded media) from a DOCX buffer.
 * Deliberately ignores word/header*.xml and word/footer*.xml to exclude repeating headers/footers.
 */
function extractDocxContent(buffer) {
  const entries = readZipEntries(buffer);
  const docBuf = entries.get('word/document.xml');
  if (!docBuf) {
    throw new Error('Invalid DOCX: word/document.xml is missing.');
  }

  const docXml = docBuf.toString('utf8');
  const relsXml = entries.get('word/_rels/document.xml.rels')?.toString('utf8') || '';
  const relsMap = parseDocxRels(relsXml);

  const bodyMatch = docXml.match(/<w:body\b[^>]*>([\s\S]*?)<\/w:body>/);
  const bodyXml = bodyMatch ? bodyMatch[1] : docXml;

  // Walk top-level <w:p> and <w:tbl> elements in document reading order
  const items = [];
  const images = [];
  const seenMediaPaths = new Set();

  const tokenRe = /<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/g;
  let match;
  while ((match = tokenRe.exec(bodyXml)) !== null) {
    const chunk = match[0];

    // Check embedded images inside this paragraph/table
    for (const relId of extractImageRelIds(chunk)) {
      const mediaPath = relsMap.get(relId);
      if (!mediaPath || seenMediaPaths.has(mediaPath)) continue;
      const mediaBuf = entries.get(mediaPath);
      if (mediaBuf && mediaBuf.length > 0) {
        seenMediaPaths.add(mediaPath);
        const ext = (mediaPath.split('.').pop() || 'png').toLowerCase();
        const mimeType = ext === 'jpg' || ext === 'jpeg'
          ? 'image/jpeg'
          : (ext === 'webp' ? 'image/webp' : 'image/png');
        const imgObj = {
          type: 'image',
          name: mediaPath,
          mimeType,
          buffer: mediaBuf,
        };
        images.push(imgObj);
        items.push(imgObj);
      }
    }

    if (chunk.startsWith('<w:tbl')) {
      const rows = parseTableXml(chunk);
      if (rows.length > 0) {
        items.push({ type: 'table', rows });
        // Also emit readable lines for text-based MCQ detection
        for (const r of rows) {
          const joined = r.filter(Boolean).join(' | ').trim();
          if (joined) items.push({ type: 'text', text: joined });
        }
      }
    } else {
      const text = extractTextFromParagraphXml(chunk);
      if (text) {
        for (const subLine of text.split('\n')) {
          const clean = subLine.trim();
          if (clean) items.push({ type: 'text', text: clean });
        }
      }
    }
  }

  const text = items
    .filter((it) => it.type === 'text')
    .map((it) => it.text)
    .join('\n');

  return { text, items, images };
}

module.exports = {
  readZipEntries,
  extractDocxContent,
};
