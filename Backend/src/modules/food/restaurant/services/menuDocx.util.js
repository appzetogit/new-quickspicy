import zlib from 'node:zlib';
import { ValidationError } from '../../../../core/auth/errors.js';

/**
 * A Word menu (.docx), read without running anything in it. A .docx is a zip:
 * the text is in word/document.xml, pasted pictures in word/media/. Only those
 * entries are unpacked, each with a size cap, so a crafted file cannot blow up
 * memory.
 */

const MAX_ENTRY_BYTES = 40 * 1024 * 1024;
const MAX_TEXT_CHARS = 120_000;
const MAX_PICTURES = 10;
const MAX_PICTURE_BYTES = 10 * 1024 * 1024;
const PICTURE_TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };

export const isDocx = (f) =>
    /officedocument\.wordprocessingml\.document/i.test(String(f?.mimetype || '')) || /\.docx$/i.test(String(f?.originalname || ''));

export const isOldWord = (f) => /^application\/msword$/i.test(String(f?.mimetype || '')) || /\.doc$/i.test(String(f?.originalname || ''));

/** The zip's entries from its central directory: { name, method, size, offset }. */
function zipEntries(buf) {
    // The end-of-central-directory record is in the last 64 KB + 22 bytes.
    let end = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i -= 1) {
        if (buf.readUInt32LE(i) === 0x06054b50) { end = i; break; }
    }
    if (end < 0) throw new ValidationError('This file is not a Word (.docx) file');
    const count = buf.readUInt16LE(end + 10);
    let at = buf.readUInt32LE(end + 16);
    const entries = [];
    for (let n = 0; n < count && at + 46 <= buf.length; n += 1) {
        if (buf.readUInt32LE(at) !== 0x02014b50) break;
        const method = buf.readUInt16LE(at + 10);
        const packed = buf.readUInt32LE(at + 20);
        const size = buf.readUInt32LE(at + 24);
        const nameLen = buf.readUInt16LE(at + 28);
        const extraLen = buf.readUInt16LE(at + 30);
        const commentLen = buf.readUInt16LE(at + 32);
        const offset = buf.readUInt32LE(at + 42);
        const name = buf.toString('utf8', at + 46, at + 46 + nameLen);
        entries.push({ name, method, packed, size, offset });
        at += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
}

function unpack(buf, entry) {
    if (entry.size > MAX_ENTRY_BYTES) throw new ValidationError('The Word file is too large to read');
    const at = entry.offset;
    if (at + 30 > buf.length || buf.readUInt32LE(at) !== 0x04034b50) throw new ValidationError('The Word file is damaged');
    const start = at + 30 + buf.readUInt16LE(at + 26) + buf.readUInt16LE(at + 28);
    const data = buf.subarray(start, start + entry.packed);
    if (entry.method === 0) return data;
    if (entry.method !== 8) throw new ValidationError('The Word file uses a packing this server cannot read. Save it again, or as a PDF');
    return zlib.inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES });
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
        const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
    }
    return ENTITIES[e.toLowerCase()] ?? m;
});

/** The document's words, one paragraph a line, table cells split by " | ". */
export function docxXmlToText(xml) {
    return decode(
        String(xml)
            // A cell's own paragraphs stay on its row's line.
            .replace(/<w:tc\b[^>]*>[\s\S]*?<\/w:tc>/g, (cell) => cell.replace(/<\/w:p>/g, ' '))
            .replace(/<w:tab\/>/g, '\t')
            .replace(/<w:br[^>]*\/>/g, '\n')
            .replace(/<\/w:tc>/g, ' | ')
            .replace(/<\/w:tr>/g, '\n')
            .replace(/<\/w:p>/g, '\n')
            .replace(/<[^>]+>/g, ''),
    )
        .split('\n')
        .map((line) => line.replace(/[ \t]+/g, ' ').replace(/(\s*\|\s*)+$/, '').trim())
        .filter(Boolean)
        .join('\n');
}

/** { text, pictures: [{ mimetype, buffer }] } from a .docx buffer. */
export function readDocx(buffer) {
    const entries = zipEntries(buffer);
    const doc = entries.find((e) => e.name === 'word/document.xml');
    if (!doc) throw new ValidationError('This file is not a Word (.docx) file');
    const text = docxXmlToText(unpack(buffer, doc).toString('utf8')).slice(0, MAX_TEXT_CHARS);
    const pictures = [];
    for (const e of entries) {
        if (pictures.length >= MAX_PICTURES) break;
        const ext = (e.name.match(/\.[a-z]+$/i)?.[0] || '').toLowerCase();
        if (!e.name.startsWith('word/media/') || !PICTURE_TYPES[ext] || e.size > MAX_PICTURE_BYTES) continue;
        pictures.push({ mimetype: PICTURE_TYPES[ext], buffer: unpack(buffer, e) });
    }
    return { text, pictures };
}
