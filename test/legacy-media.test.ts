import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';

const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
let root = '';
afterEach(() => rmSync(root, { recursive: true, force: true }));

it('lists referenced files for upload, registers only those found and reports the rest', () => {
  root = mkdtempSync(join(tmpdir(), 'legacy-media-'));
  const [csv, site, out] = ['csv', 'public', 'out'].map(name => join(root, name));
  mkdirSync(csv);
  mkdirSync(join(site, 'media/cms/2025/1/2'), { recursive: true });
  writeFileSync(join(site, `media/cms/2025/1/2/${id}-card.jpg`), 'jpeg');
  writeFileSync(join(site, 'media/cms/2025/1/2/notes.pdf'), 'pdf!!');
  writeFileSync(join(site, 'media/cms/2025/1/2/unused.jpg'), 'not referenced');
  writeFileSync(join(csv, '1.csv'), `name,attachment,remark_file\nAda,/media/cms/2025/1/2/${id}-card.jpg,"/media/cms/2025/1/2/notes.pdf"\nBob,/media/cms/2025/1/2/${id}-card.jpg,/media/cms/2025/1/2/gone.jpg\nEve,/media/cms/../../secret.jpg,\n`);

  const report = execFileSync('node', ['scripts/legacy-media.mjs', csv, site, out], { encoding: 'utf8' });

  expect(report).toContain('2 of 3');
  expect(JSON.parse(readFileSync(join(out, 'upload-jpeg.json'), 'utf8')))
    .toEqual([{ key: `cms/2025/1/2/${id}-card.jpg`, file: join(site, `media/cms/2025/1/2/${id}-card.jpg`) }]);
  expect(JSON.parse(readFileSync(join(out, 'upload-pdf.json'), 'utf8'))).toHaveLength(1);
  expect(readFileSync(join(out, 'missing.txt'), 'utf8')).toBe('/media/cms/2025/1/2/gone.jpg\n');
  const sql = readFileSync(join(out, 'media-files.sql'), 'utf8');
  expect(sql).toContain(`INSERT OR IGNORE INTO media_files (key, url, filename, content_type, size) VALUES ('cms/2025/1/2/${id}-card.jpg', '/media/cms/2025/1/2/${id}-card.jpg', 'card.jpg', 'image/jpeg', 4);`);
  expect(sql).not.toMatch(/gone|unused|secret/);
});
