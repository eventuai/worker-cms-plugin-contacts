import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from './signed-worker';
import { legacyQualitySlug, qualitySlug } from '../src/email-quality-records';
import { parseVerifierReport } from '../src/million-verifier';
import { renderView } from '../src/templates/liquid';

const KEY = { EMAIL_QUALITY_KEY: 'test-quality-key' };
const views = { async fetch(input: RequestInfo | URL) { try { return new Response(await readFile(fileURLToPath(new URL(`../views${new URL(String(input)).pathname}`, import.meta.url).href), 'utf8')); } catch { return new Response('not found', { status: 404 }); } } } as Fetcher;
const env = { CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'secret', MILLION_VERIFIER_KEY: 'mv-secret', VIEWS: views, ...KEY };

interface Page { id: number; page_type: string; name: string; slug: string; lect: Record<string, unknown> }
const contact = (id: number, ...emails: string[]): Page => ({ id, page_type: 'contact', name: `Contact ${id}`, slug: String(id), lect: { email: emails.map((email) => ({ email })) } });
const file = (id: number, name: string, status = 'finished') => ({ file_id: String(id), file_name: name, status, percent: 100, total_rows: 3, createdate: '2026-12-20 10:00:00' });

/** One stub for the CMS Plugin API and Million Verifier. */
function setup(pages: Page[], options: { files?: ReturnType<typeof file>[]; report?: string; upload?: unknown } = {}) {
  const uploads: Array<{ name: string; csv: string; key: unknown }> = [];
  const batches: Array<{ method: string; size: number }> = [];
  const state: Record<string, unknown> = {};
  const files = options.files ?? [];
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input)); const method = init?.method ?? 'GET'; const p = url.searchParams;
    if (url.hostname === 'api.millionverifier.com') return Response.json({ credits: 900, bulk_credits: 900, renewing_credits: 0 });
    if (url.hostname === 'bulkapi.millionverifier.com') {
      if (url.pathname.endsWith('/filelist')) return Response.json({ files, total: files.length });
      if (url.pathname.endsWith('/download')) return new Response(options.report ?? '{"error":"invalid_api_key"}\n');
      const form = init!.body as FormData; const upload = form.get('file_contents') as File;
      uploads.push({ name: upload.name, csv: await upload.text(), key: form.get('key') });
      if (options.upload) return Response.json(options.upload);
      files.push(file(500 + uploads.length, upload.name, 'in_progress'));
      return Response.json({ ...files.at(-1), error: '' });
    }
    if (url.pathname.startsWith('/__cms/state/')) {
      const key = url.pathname.split('/').pop()!;
      if (method === 'PUT') { state[key] = (JSON.parse(String(init!.body)) as { value: unknown }).value; return Response.json({ ok: true }); }
      return key in state ? Response.json({ key, value: JSON.stringify(state[key]) }) : Response.json({ error: 'not_found' }, { status: 404 });
    }
    if (url.pathname === '/__cms/pages') {
      const values = p.get('field_values')?.split(',');
      const matched = pages.filter((page) => page.page_type === p.get('page_type') && (!values || values.includes(String(page.lect[p.get('field_key')!]))));
      const offset = Number(p.get('offset') ?? 0); const limit = Number(p.get('limit'));
      const fields = p.get('fields')?.split(',');
      return Response.json({ total: matched.length, pages: matched.slice(offset, offset + limit).map((page) => fields ? Object.fromEntries(Object.entries(page).filter(([key]) => fields.includes(key))) : page) });
    }
    if (url.pathname === '/__cms/pages/batch') {
      const inputs = (JSON.parse(String(init!.body)) as { pages: Page[] }).pages;
      batches.push({ method, size: inputs.length });
      for (const input of inputs) {
        const found = pages.find((page) => page.id === input.id);
        if (method === 'PATCH') found!.lect = { ...found!.lect, ...input.lect };
        else pages.push({ ...input, id: 10_000 + pages.length });
      }
      return Response.json({ created: [], updated: [], errors: [], count: inputs.length });
    }
    throw new Error(`Unexpected ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fetcher);
  return { pages, uploads, batches, state, fetcher };
}

async function call(path: string, body?: Record<string, string>, user: Record<string, unknown> = { pii_reveal: true }, overrides: Record<string, unknown> = {}) {
  const response = await worker.fetch(new Request(`https://contacts.test/__plugin/admin/email-quality/verifier${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-plugin-secret': 'secret', 'x-cms-user': JSON.stringify(user) },
    ...(body ? { body: new URLSearchParams(body) } : {}),
  }), { ...env, ...overrides });
  const flash = new URL(response.headers.get('location') ?? '/', 'https://x').searchParams.get('flash') ?? '';
  const viewPath = response.headers.get('x-cms-view-path');
  const html = viewPath ? await renderView(views, viewPath, await response.clone().json() as Record<string, unknown>) : '';
  return { status: response.status, flash, html };
}

async function record(id: number, email: string, lect: Record<string, unknown> = {}, slug?: string): Promise<Page> {
  return { id, page_type: 'email_quality', name: 'Email quality record', slug: slug ?? await qualitySlug(KEY, email), lect: { email, quality: '100', status: 'verified', ...lect } };
}

afterEach(() => vi.unstubAllGlobals());

describe('Million Verifier', () => {
  it('shows what is left to verify, the credits and each file, without leaking the key', async () => {
    const f = setup([contact(1, 'new@example.com', 'done@example.com'), await record(50, 'done@example.com')], {
      files: [file(7, 'unverified-emails-legacy.csv'), file(8, 'contacts-cms.test-1.csv', 'in_progress'), file(9, 'contacts-other.test-1.csv')],
    });
    const { html } = await call('');
    expect(html).toContain('1 address to verify');
    expect(html).toContain('Import the results of contacts-cms.test-1.csv');
    expect(html).not.toContain('Send 1 address');
    expect(html).toContain('900');
    expect(html).toContain('unverified-emails-legacy.csv');
    expect(html).toContain('/verifier/results?file_id=7');
    expect(html).not.toContain('/verifier/results?file_id=8');
    expect(html).not.toContain('contacts-other.test-1.csv');
    expect(html).not.toContain('mv-secret');
    expect(f.uploads).toEqual([]);
  });

  it('uploads each address without a result once', async () => {
    const f = setup([
      contact(1, 'New@Example.com', 'done@example.com', 'old@example.com', 'bad,address@example.com', 'hidden\u200b@example.com'),
      contact(2, 'new@example.com', 'again@example.com'),
      { ...contact(3, 'legacy@example.com'), lect: { email: [{ email: 'legacy@example.com' }], email_status: 'verified' } },
      await record(50, 'done@example.com'),
      await record(51, 'old@example.com', {}, await legacyQualitySlug('old@example.com')),
      await record(52, 'again@example.com', { quality: '', status: 'unverified' }),
    ]);
    const page = (await call('')).html;
    expect(page).toContain('Send 2 addresses');
    expect(page).toContain('2 more cannot be sent');
    const sent = await call('/submit', { offset: '0' });
    expect(sent.status).toBe(303);
    expect(sent.flash).toContain('Sent 2 addresses');
    expect(f.uploads).toEqual([{ name: expect.stringMatching(/^contacts-cms\.test-.*\.csv$/), csv: 'email\nnew@example.com\nagain@example.com\n', key: 'mv-secret' }]);

    const repeated = await call('/submit', { offset: '0' });
    expect(repeated.flash).toContain('not been imported');
    expect(f.uploads).toHaveLength(1);
  });

  it('reports a refused upload and a missing key', async () => {
    setup([contact(1, 'a@example.com')], { upload: { error: 'insufficient_credits' } });
    expect((await call('/submit', { offset: '0' })).flash).toContain('insufficient_credits');
    const f = setup([contact(1, 'a@example.com')]);
    const { html } = await call('', undefined, undefined, { MILLION_VERIFIER_KEY: undefined });
    expect(html).toContain('MILLION_VERIFIER_KEY');
    expect((await call('/submit', { offset: '0' }, undefined, { MILLION_VERIFIER_KEY: undefined })).flash).toContain('MILLION_VERIFIER_KEY');
    expect(f.uploads).toEqual([]);
  });

  it('reads the report, skipping rows without a usable result', () => {
    const rows = parseVerifierReport('email,quality,result,free,role\nA@example.com,good,ok,1,0\nb@example.com,risky,catch_all,0,0\nc@example.com,bad,invalid,0,0\nd@example.com,,disposable,0,0\ne@example.com,,,,\nnonsense,good,ok,,\n');
    expect(rows.skipped).toBe(2);
    expect(rows.results.map(({ email, quality, status }) => [email, quality, status])).toEqual([
      ['a@example.com', '100', 'verified'], ['b@example.com', '50', 'risky'], ['c@example.com', '0', 'invalid'], ['d@example.com', '0', 'invalid'],
    ]);
    expect(() => parseVerifierReport('{"error":"invalid_api_key"}\n')).toThrow('invalid_api_key');
  });

  it('reviews results without writing, then saves them and allows the next upload', async () => {
    const f = setup([contact(1, 'a@example.com', 'b@example.com'), await record(50, 'b@example.com', { quality: '', status: 'unverified', contact_id: '1' })], {
      files: [file(7, 'contacts-cms.test-1.csv')], report: 'email,quality,result,free,role\na@example.com,good,ok,1,0\nb@example.com,bad,invalid,0,0\n',
    });
    const review = await call('/results?file_id=7');
    expect(review.html).toContain('a@example.com');
    expect(review.html).toContain('1 new, 1 replaced');
    expect(f.batches).toEqual([]);
    expect((await call('/submit', { offset: '0' })).flash).toContain('not been imported');

    const saved = await call('/results', { file_id: '7', start: '0' });
    expect(saved.flash).toContain('Saved 2 results');
    expect(f.pages.find((page) => page.lect.email === 'a@example.com')).toMatchObject({ slug: await qualitySlug(KEY, 'a@example.com'), name: 'Email quality record', lect: { quality: '100', status: 'verified', result: 'ok', source: 'Million Verifier' } });
    expect(f.pages.find((page) => page.id === 50)!.lect).toMatchObject({ quality: '0', status: 'invalid', contact_id: '1' });
    expect((await call('')).html).toContain('Imported');

    f.pages.push(contact(2, 'later@example.com'));
    expect((await call('/submit', { offset: '0' })).flash).toContain('Sent 1 address');
  });

  it('saves a large report in passes within the free plan request limit', async () => {
    const count = 4500;
    const f = setup([], { files: [file(7, 'x.csv')], report: 'email,quality\n' + Array.from({ length: count }, (_, i) => `a${i}@example.com,good`).join('\n') });
    let start = 0; let passes = 0;
    for (;;) {
      f.fetcher.mockClear();
      const result = await call('/results', { file_id: '7', start: String(start) });
      expect(f.fetcher.mock.calls.length).toBeLessThanOrEqual(50);
      passes++;
      if (result.status === 303) break;
      start = Number(result.html.match(/name="start" value="(\d+)"/)![1]);
    }
    expect(passes).toBe(3);
    expect(f.pages).toHaveLength(count);
    expect(f.batches.every(({ size }) => size <= 100)).toBe(true);
    f.batches.length = 0;
    await call('/results', { file_id: '7', start: '0' });
    expect(f.pages).toHaveLength(count);
    expect(f.batches.every(({ method }) => method === 'PATCH')).toBe(true);
  }, 30_000);

  it('refuses unfinished, unknown and other sites\' files, and people who may not edit', async () => {
    const f = setup([], { files: [file(8, 'contacts-cms.test-1.csv', 'in_progress'), file(9, 'contacts-other.test-1.csv')], report: 'email,quality\na@example.com,good' });
    for (const id of ['8', '9', '10', 'x']) expect((await call('/results', { file_id: id, start: '0' })).flash).toContain('not ready');
    const viewer = { role: 'staff', permissions: ['contacts:read'], pii_reveal: true };
    expect((await call('', undefined, viewer)).status).toBe(403);
    expect((await call('/submit', { offset: '0' }, viewer)).status).toBe(403);
    expect((await call('', undefined, { role: 'staff', permissions: ['contacts:read', 'contacts:update'], pii_reveal: false })).status).toBe(403);
    expect(f.uploads).toEqual([]); expect(f.batches).toEqual([]);
  });
});
