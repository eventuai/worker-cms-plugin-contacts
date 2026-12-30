// The CMS masks names and contact details unless an administrator approved the
// plugin for the page type and the signed-in user may see personal data. A mask
// is nobody: comparing or saving one makes duplicates.

import { afterEach, expect, it, vi } from 'vitest';
import worker from './signed-worker';
import MANIFEST from '../src/manifest.json';

interface Page { id: number; page_type: string; name: string; slug: string; lect: Record<string, any> }
const VIEWS = { fetch: async () => new Response('not found', { status: 404 }) } as unknown as Fetcher;
const env = { CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'secret', EMAIL_QUALITY_KEY: 'key', MILLION_VERIFIER_KEY: 'mv', VIEWS };
const WRITE = ['contacts:create', 'contacts:update'];
const staff = (reveal: boolean) => JSON.stringify({ role: 'staff', permissions: WRITE, pii_reveal: reveal, acting_token: reveal ? 'may-see' : 'may-not' });

const CONTACT_KEY = /email|phone/i;
const part = (text: string) => (text.length <= 4 ? `${text[0]}***` : /[a-z]/i.test(text) ? `${text.slice(0, 2)}***${text.at(-1)}` : `${text[0]}***${text.at(-1)}`);
const partial = (text: string) => (text.includes('@') ? '***' : text.split(' ').map(part).join(' '));
function mask(value: unknown, show: (text: string) => string, secret = false): unknown {
  if (Array.isArray(value)) return value.map((item) => mask(item, show, secret));
  if (value && typeof value === 'object') {
    const person = Object.keys(value).some((key) => CONTACT_KEY.test(key));
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mask(item, show, secret || CONTACT_KEY.test(key) || (person && /(^|_)name$/.test(key)))]));
  }
  return secret && value ? show(String(value)) : value;
}

/** The fake host with its masking. `approved` are the revealed page types. */
function maskingCms(approved: string[] = ['contact', 'organization', 'email_quality']) {
  const pages: Page[] = [
    { id: 1, page_type: 'contact', name: 'Ada Lovelace', slug: 'ada', lect: { source: 'Fair', first_name: { en: 'Ada' }, last_name: { en: 'Lovelace' }, email: [{ email: 'ada@example.com' }], phone: [{ phone: '+85298765432' }], position: [{ email: '', organization_name: { en: 'Engines Ltd' } }] } },
    { id: 2, page_type: 'contact', name: 'Adam Love', slug: 'adam', lect: { first_name: { en: 'Adam' }, last_name: { en: 'Love' }, email: [{ email: 'adam@example.com' }], phone: [{ phone: '+85211115432' }] } },
    { id: 3, page_type: 'organization', name: 'Known Co', slug: 'known', lect: { name: { en: 'Known Co' }, general_email: 'info@known.example.com' } },
  ];
  const writes: string[] = []; const sent: string[] = []; const calls: Headers[] = [];
  vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
    const url = new URL(input); const method = init.method ?? 'GET';
    if (url.hostname.endsWith('millionverifier.com')) {
      if (method === 'POST') { sent.push(url.pathname); return Response.json({ file_id: 1 }); }
      return Response.json({ files: [], credits: 1 });
    }
    const headers = new Headers(init.headers);
    calls.push(headers);
    const show = headers.get('x-mask-style') === 'partial' ? partial : () => '***';
    const clear = (type: string) => show !== partial && approved.includes(type) && headers.get('x-acting-user-token') === 'may-see';
    const view = (page: Page) => {
      const lect = mask(page.lect, show) as Page['lect'];
      return clear(page.page_type) || JSON.stringify(lect) === JSON.stringify(page.lect) ? page : { ...page, name: show(page.name), slug: '***', lect };
    };
    const body = init.body ? JSON.parse(String(init.body)) : null;
    if (url.pathname.startsWith('/__cms/state')) return Response.json({ error: 'not_found' }, { status: 404 });
    if (url.pathname === '/__cms/content-meta') return Response.json({ taxonomies: [], tags: [] });
    if (url.pathname === '/__cms/pages/search') {
      const text = (page: Page, path: string) => JSON.stringify(path ? page.lect[path.split('[')[0]] ?? '' : [page.name, page.lect]).toLowerCase();
      const found = pages.filter((page) => page.page_type === body.page_type && (!body.criteria.length
        || body.criteria[body.operator === 'AND' ? 'every' : 'some']((entry: { term: string; path: string }) => text(page, entry.path).includes(entry.term.toLowerCase()))));
      return Response.json({ pages: found.map(view), total: found.length, sealed: headers.get('x-acting-user-token') === 'may-see' });
    }
    if (method === 'POST') {
      const inputs = (body.pages ?? [body]) as Page[];
      writes.push(...inputs.map((page) => page.page_type));
      const created = inputs.map((page, index) => ({ ...page, id: 100 + pages.length + index }));
      pages.push(...created);
      return Response.json({ page: view(created[0]), created: created.map(view), errors: [] });
    }
    const id = Number(/\/pages\/(\d+)/.exec(url.pathname)?.[1]);
    if (method !== 'GET') {
      writes.push(method);
      for (const change of body.pages ?? [{ ...body, id }]) Object.assign(pages.find((page) => page.id === change.id)!.lect, change.lect);
      return Response.json({ page: {}, updated: [], errors: [] });
    }
    if (id) return Response.json({ page: view(pages.find((page) => page.id === id)!) });
    const query = url.searchParams; const slugs = query.get('slugs')?.split(','); const fields = query.get('fields')?.split(','); const ids = query.get('ids')?.split(',');
    const found = pages.filter((page) => page.page_type === query.get('page_type') && (!slugs || slugs.includes(page.slug)) && (!ids || ids.includes(String(page.id))) && !query.has('field_key'))
      .map(view).map((page) => (fields ? Object.fromEntries(fields.map((key) => [key, page[key as keyof Page]])) : page));
    return Response.json({ pages: Number(query.get('offset') ?? 0) ? [] : found, total: found.length });
  });
  return { pages, writes, sent, calls };
}

const open = (path: string, reveal: boolean, form?: Record<string, string>) => (worker as { fetch(request: Request, env: unknown): Promise<Response> }).fetch(
  new Request(`https://contacts.test/__plugin/admin/${path}`, { method: form ? 'POST' : 'GET', body: form && new URLSearchParams(form), headers: { 'x-plugin-secret': 'secret', 'x-cms-user': staff(reveal) } }), env);
const read = async (path: string, reveal: boolean) => { const body = await (await open(path, reveal)).json() as any; return body.data ?? body; };
const duplicates = async (query: string, reveal: boolean) => (await read(`contacts/check-duplicate.json?${query}`, reveal)).duplicates.map((entry: { id: number }) => entry.id);

afterEach(() => vi.unstubAllGlobals());

it('asks to open its own pages and for the page types that hold people', () => {
  expect(MANIFEST.capabilities).toEqual(['permit:own-pages', 'reveal:contact', 'reveal:organization', 'reveal:email_quality']);
});

it('shows and compares real details for someone who may see them', async () => {
  const { calls } = maskingCms();
  expect((await read('contacts?json=1', true)).rows).toMatchObject([{ name: 'Ada Lovelace', email: 'ada@example.com', phone: '85298765432' }, { name: 'Adam Love' }]);
  expect(await duplicates('email=ada@example.com', true)).toEqual([1]);
  expect(await duplicates('name=ada%20lovelace', true)).toEqual([1]);
  expect(calls.every((headers) => headers.get('x-acting-user-token') === 'may-see' && !headers.has('x-mask-style'))).toBe(true);
});

it('keeps one quality record per address however often a report is imported', async () => {
  const { pages, writes } = maskingCms();
  const records = () => pages.filter((page) => page.page_type === 'email_quality').map((page) => [page.lect.email, page.lect.quality]);
  for (let pass = 0; pass < 2; pass++) await open('email-quality/import/confirm', true, { csv: 'email,quality\nada@example.com,good' });
  expect(writes).toEqual(['email_quality']);
  await open('email-quality/import/confirm', true, { csv: 'email,quality\nada@example.com,bad' });
  expect(records()).toEqual([['ada@example.com', '0']]);
});

it('stops with what to approve, before it saves or pays for anything', async () => {
  for (const approved of [[], ['contact']]) {
    const { pages, writes, sent } = maskingCms(approved);
    pages.push({ id: 9, page_type: 'email_quality', name: 'Email quality record', slug: 'eqk-other', lect: { email: 'other@example.com', quality: '100' } });
    for (const [path, form] of [
      ['email-quality/verifier/submit', {}], ['email-quality/rekey', {}], ['organizations/backfill', {}], ['organizations', undefined],
    ] as const) {
      const shown = await (await open(path, true, form)).text();
      expect(shown, path).toContain('Plugins → Contacts → Page types');
    }
    expect(writes).toEqual([]);
    expect(sent).toEqual([]);
  }
});

it('sends nothing to the verifier when only contacts are hidden', async () => {
  const { writes, sent } = maskingCms(['organization', 'email_quality']);
  expect(await (await open('email-quality/verifier/submit', true, {})).text()).toContain('Contacts needs an approval');
  expect([...writes, ...sent]).toEqual([]);
});

it('refuses to import over a record it cannot read', async () => {
  const { writes } = maskingCms();
  await open('email-quality/import/confirm', true, { csv: 'email,quality\nada@example.com,good' });
  const { pages } = maskingCms(['contact', 'organization']);
  await open('email-quality/import/confirm', true, { csv: 'email,quality\nada@example.com,good' });
  const again = await open('email-quality/import/confirm', true, { csv: 'email,quality\nada@example.com,bad' });
  expect(await again.text()).toContain('Contacts needs an approval');
  expect(pages.filter((page) => page.page_type === 'email_quality')).toHaveLength(1);
  expect(writes).toEqual(['email_quality']);
});

it('tells people apart for someone who may not see them, and still warns of duplicates', async () => {
  const { calls } = maskingCms();
  expect((await read('contacts?json=1', false)).rows).toMatchObject([
    { name: 'A*** Lo***e', email: '***', phone: '+***2', primaryEmailOptions: [] },
    { name: 'A*** L***' },
  ]);
  expect(await duplicates('name=ada%20lovelace', false)).toEqual([1]);
  expect(await duplicates('name=ada', false)).toEqual([]);
  expect(await duplicates('phone=9876%205432', false)).toEqual([1]);
  expect(await duplicates('phone=22225432', false)).toEqual([]);
  expect((await open('contacts/check-duplicate.json?email=ada@example.com', false)).status).toBe(403);
  expect(calls.every((headers) => headers.get('x-mask-style') === 'partial')).toBe(true);
});

it('never offers or saves a masked name', async () => {
  const { writes } = maskingCms();
  expect(await read('contacts/suggest.json?field=organization_name&q=en', false)).toEqual({ values: [] });
  expect(await read('contacts/suggest.json?field=source', false)).toEqual({ values: ['Fair'] });
  expect((await open('organizations/backfill', false, {})).status).toBe(403);
  expect((await read('organizations?json=1', false)).canBackfill).toBe(false);
  const report = await read('reports?json=1', false);
  expect(report.tiers.map((tier: { count: number }) => tier.count)).toEqual([0, 2, 0, 0, 0]);
  expect(report.tops[0].rows).toEqual([]);
  expect(writes).toEqual([]);
});
