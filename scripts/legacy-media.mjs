// Prepare the Eventuai files referenced by a contact export for a CMS media bucket.
// Reads only; writes upload lists, SQL and a missing-file report to <output dir>.
// Usage: node scripts/legacy-media.mjs <csv dir> <eventuai public dir> <output dir>
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';

const TYPES = {
  '.jpg': ['jpeg', 'image/jpeg'],
  '.jpeg': ['jpeg', 'image/jpeg'],
  '.png': ['png', 'image/png'],
  '.pdf': ['pdf', 'application/pdf'],
  '.docx': ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
};

const [csvDir, publicDir, outDir] = process.argv.slice(2).map(path => resolve(path));
if (!outDir) {
  console.error('Usage: node scripts/legacy-media.mjs <csv dir> <eventuai public dir> <output dir>');
  process.exit(1);
}

const urls = new Set();
for (const name of readdirSync(csvDir).filter(name => name.endsWith('.csv'))) {
  for (const [url] of readFileSync(join(csvDir, name), 'utf8').matchAll(/\/media\/cms\/[\w./-]+/g)) {
    if (!url.includes('..')) urls.add(url);
  }
}

const uploads = {};
const sql = [];
const missing = [];
const unsupported = [];
for (const url of [...urls].sort()) {
  const type = TYPES[extname(url).toLowerCase()];
  if (!type) { unsupported.push(url); continue; }
  const file = join(publicDir, url);
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) { missing.push(url); continue; }
  const key = url.slice('/media/'.length);
  const filename = basename(url).replace(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-(?=.)/i, '');
  (uploads[type[0]] ??= []).push({ key, file });
  sql.push(`INSERT OR IGNORE INTO media_files (key, url, filename, content_type, size) VALUES ('${key}', '${url}', '${filename}', '${type[1]}', ${stat.size});`);
}

mkdirSync(outDir, { recursive: true });
for (const [name, files] of Object.entries(uploads)) {
  writeFileSync(join(outDir, `upload-${name}.json`), JSON.stringify(files, null, 1));
}
const lines = values => values.map(value => `${value}\n`).join('');
writeFileSync(join(outDir, 'media-files.sql'), lines(sql));
writeFileSync(join(outDir, 'missing.txt'), lines(missing));
console.log(`${sql.length} of ${urls.size} files found; ${missing.length} missing (missing.txt); ${unsupported.length} with an unsupported type.`);
if (unsupported.length) console.log(lines(unsupported));
