import test from 'node:test';
import assert from 'node:assert/strict';

import { docXml, zipOf } from '../../../../utils/testZip.js';
import { docxXmlToText, isDocx, isOldWord, readDocx } from './menuDocx.util.js';

const p = (text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
const row = (...cells) => `<w:tr>${cells.map((c) => `<w:tc>${p(c)}</w:tc>`).join('')}</w:tr>`;

test('Word text keeps paragraphs as lines and table cells apart', () => {
    const xml = docXml(`${p('Starters &amp; Soups')}<w:tbl>${row('Paneer Tikka', '220')}${row('Veg Soup', '120')}</w:tbl>${p('Tea<w:tab/>20')}`);
    assert.equal(docxXmlToText(xml), 'Starters & Soups\nPaneer Tikka | 220\nVeg Soup | 120\nTea 20');
    assert.equal(docxXmlToText(docXml(p('&#8377;150 &#x20B9;90'))), '₹150 ₹90');
});

test('a .docx is unpacked for its text and pictures, packed or stored', () => {
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    for (const store of [false, true]) {
        const buffer = zipOf({ '[Content_Types].xml': '<Types/>', 'word/document.xml': docXml(p('Dal Makhani 180')), 'word/media/image1.jpeg': jpg, 'word/media/x.emf': 'skip' }, { store });
        const { text, pictures } = readDocx(buffer);
        assert.equal(text, 'Dal Makhani 180');
        assert.equal(pictures.length, 1);
        assert.equal(pictures[0].mimetype, 'image/jpeg');
        assert.deepEqual(pictures[0].buffer, jpg);
    }
});

test('files that are not a .docx are refused with a clear reason', () => {
    assert.throws(() => readDocx(Buffer.from('just some text, not a zip at all')), /not a Word \(\.docx\) file/);
    assert.throws(() => readDocx(zipOf({ 'xl/workbook.xml': '<x/>' })), /not a Word \(\.docx\) file/);
    assert.ok(isDocx({ originalname: 'Menu.DOCX' }));
    assert.ok(isDocx({ mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }));
    assert.ok(isOldWord({ originalname: 'menu.doc' }));
    assert.ok(!isOldWord({ originalname: 'menu.docx' }));
});
