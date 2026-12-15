import zlib from 'node:zlib';
import { ValidationError } from '../../../../core/auth/errors.js';

const MAX_STREAM_BYTES = 20 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 60 * 1024 * 1024;

/**
 * How many pages a PDF has, so a menu can be read a few pages at a time with
 * real progress. Looks only at the page tree: in the file itself, or in the
 * packed object streams newer PDFs keep it in. Nothing in the file is run.
 *
 * 0 when it cannot tell; the caller then reads the whole file in one go.
 */
export function countPdfPages(buffer) {
    const raw = buffer.toString('latin1');
    if (!raw.slice(0, 1024).includes('%PDF-')) throw new ValidationError('This file is not a PDF');
    if (/\/Encrypt\s+\d+\s+\d+\s+R/.test(raw)) {
        throw new ValidationError('This PDF is password-protected. Save a copy without a password, or upload photos of the menu');
    }

    const texts = [raw];
    let unpacked = 0;
    for (const m of raw.matchAll(/\/Type\s*\/ObjStm\b/g)) {
        const at = raw.indexOf('stream', m.index);
        if (at < 0) continue;
        let start = at + 'stream'.length;
        if (raw[start] === '\r') start += 1;
        if (raw[start] === '\n') start += 1;
        const end = raw.indexOf('endstream', start);
        if (end < 0) continue;
        try {
            const text = zlib.inflateSync(buffer.subarray(start, end), {
                maxOutputLength: MAX_STREAM_BYTES,
                finishFlush: zlib.constants.Z_SYNC_FLUSH,
            }).toString('latin1');
            unpacked += text.length;
            if (unpacked > MAX_UNPACKED_BYTES) break;
            texts.push(text);
        } catch {
            // Not deflated, or damaged: the other streams may still say.
        }
    }

    let total = 0; // the page tree's own count; the root has the largest
    let leaves = 0;
    for (const text of texts) {
        for (const m of text.matchAll(/<<[^<>]*\/Type\s*\/Pages\b[^<>]*>>/g)) {
            total = Math.max(total, Number(m[0].match(/\/Count\s+(\d+)/)?.[1]) || 0);
        }
        leaves += (text.match(/\/Type\s*\/Page(?![A-Za-z])/g) || []).length;
    }
    return total || leaves;
}
