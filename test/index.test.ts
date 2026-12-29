// ============================================================
// Contacts suite tests — drive the plugin Worker directly with a mocked
// global fetch standing in for the CMS Plugin API ({CMS_URL}/__cms/*), the same
// pattern as the events plugin's suite. Client-view responses are rendered
// through the real Liquid templates so assertions cover the actual HTML.
// ============================================================

import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from './signed-worker';
import { renderView } from '../src/templates/liquid';

interface PluginEnv {
  CMS_URL?: string;
  PLUGIN_SECRET?: string;
  VERIFIER_API_URL?: string;
  VERIFIER_API_KEY?: string;
  EMAIL_QUALITY_KEY?: string;
  VIEWS: Fetcher;
}

const plugin = worker as { fetch(request: Request, env: PluginEnv): Promise<Response> };

function views(): Fetcher {
  return {
    async fetch(input: RequestInfo | URL): Promise<Response> {
      const url = typeof input === 'string' ? new URL(input) : input instanceof URL ? input : new URL(input.url);
      try {
        return new Response(await readFile(fileURLToPath(new URL(`../views${url.pathname}`, import.meta.url).href), 'utf8'));
      } catch {
        return new Response('not found', { status: 404 });
      }
    },
  } as Fetcher;
}

async function renderedText(response: Response): Promise<string> {
  if (response.headers.get('x-cms-client-view') !== '1') return response.text();
  const viewPath = response.headers.get('x-cms-view-path');
  if (!viewPath) throw new Error('Missing x-cms-view-path');
  const data = await response.clone().json() as Record<string, unknown>;
  return renderView(views(), viewPath, data);
}

function env(overrides: Partial<PluginEnv> = {}): PluginEnv {
  return { VIEWS: views(), CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'shared-secret', EMAIL_QUALITY_KEY: 'test-quality-key', ...overrides };
}

function request(path: string, init?: RequestInit): Request {
  const headers = new Headers(init?.headers);
  if (!headers.has('x-plugin-secret')) headers.set('x-plugin-secret', 'shared-secret');
  if (!headers.has('x-cms-user')) headers.set('x-cms-user', '{"pii_reveal":true}');
  return new Request(`https://contacts.test${path}`, { ...init, headers });
}

interface FakePage {
  id: number;
  page_type: string;
  name: string;
  page_id?: number | null;
  tags?: Array<{ id: number; name: string; taxonomy: string; taxonomy_slug: string }>;
  lect: Record<string, unknown>;
}

const SEALED = ['primary_email', 'email[*].email', 'position[*].email', 'spouse[*].email', 'assistant[*].email'];

/** Text stored at a search path such as `position[*].title`; the whole record when the path is empty. */
function textAt(page: FakePage, path: string, sealed: boolean): string {
  if (SEALED.includes(path) && !sealed) return '';
  if (!path) return `${page.name} ${JSON.stringify(page.lect, (key, value) => !sealed && (key === 'email' || key === 'primary_email') && typeof value === 'string' ? '' : value)}`;
  const [item, field] = path.split('[*].');
  return JSON.stringify(field ? (page.lect[item] as Array<Record<string, unknown>> ?? []).map(row => row[field] ?? '') : page.lect[item] ?? '');
}

/** Like the host: GET /pages cannot see inside sealed fields, POST /pages/search can. */
function searchPages(pages: FakePage[], body: { page_type: string; criteria: Array<{ term?: string; path?: string; tags?: string[] }>; operator?: string; sort?: string; order?: string; limit: number; page: number; sealed?: boolean }) {
  const sealed = body.sealed !== false;
  const matches = (page: FakePage) => {
    const results = body.criteria.map(({ term = '', path = '', tags = [] }) => textAt(page, path, sealed).toLowerCase().includes(term.toLowerCase())
      && tags.every(tag => page.tags?.some(({ id }) => String(id) === tag)));
    return !results.length || (body.operator === 'OR' ? results.some(Boolean) : results.every(Boolean));
  };
  const matched = pages.filter(page => page.page_type === body.page_type && matches(page));
  if (body.sort === 'name' || body.sort?.includes('[*]')) {
    const value = (page: FakePage) => body.sort === 'name' ? page.name : textAt(page, body.sort!, sealed);
    matched.sort((a, b) => value(a).localeCompare(value(b)) * (body.order === 'DESC' ? -1 : 1));
  }
  const offset = (body.page - 1) * body.limit;
  return { pages: matched.slice(offset, offset + body.limit), total: matched.length, sealed };
}

/** Fake Plugin API: GET /pages list (with naive q over unsealed JSON), POST /pages/search, GET/PUT /pages/:id, POST/DELETE /pages/batch. */
function fakeCms(pages: FakePage[], options: { persist?: boolean } = {}) {
  const puts: Array<{ id: number; body: Record<string, unknown> }> = [];
  const patches: Array<Array<{ id: number; lect: Record<string, unknown> }>> = [];
  const batches: Array<Record<string, unknown>> = [];
  const deletes: number[][] = [];
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
    if (url.pathname === '/__cms/pages' && (!init?.method || init.method === 'GET')) {
      const q = (url.searchParams.get('q') ?? '').toLowerCase();
      const type = url.searchParams.get('page_type');
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const limit = Number(url.searchParams.get('limit') ?? 50);
      const ids = url.searchParams.get('ids')?.split(',').map(Number);
      const matched = pages.filter((page) => page.page_type === type
        && (!ids || ids.includes(page.id))
        && (!q || textAt(page, '', false).toLowerCase().includes(q)));
      return Response.json({ pages: matched.slice(offset, offset + limit), total: matched.length });
    }
    if (url.pathname === '/__cms/pages/search') return Response.json(searchPages(pages, JSON.parse(String(init?.body))));
    if (url.pathname === '/__cms/content-meta') {
      const wanted = url.searchParams.get('tags')?.split(',') ?? [];
      const tags = new Map(pages.flatMap(page => page.tags ?? []).filter(tag => wanted.includes(tag.taxonomy_slug)).map(tag => [tag.id, tag]));
      return Response.json({
        taxonomies: [...new Map([...tags.values()].map(tag => [tag.taxonomy_slug, { name: tag.taxonomy, slug: tag.taxonomy_slug }])).values()],
        tags: [...tags.values()].map(({ id, name, taxonomy_slug }) => ({ id, name, taxonomy_slug })),
      });
    }
    if (url.pathname === '/__cms/pages/delete-batch' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { ids: number[] };
      deletes.push(body.ids);
      return Response.json({ ok: true, trashed: body.ids.length });
    }
    if (url.pathname === '/__cms/pages/batch' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      batches.push(body);
      const inputs = body.pages as Array<Record<string, unknown>>;
      const created = inputs.map((page, index) => ({ id: 900 + batches.length * 100 + index, ...page }));
      if (options.persist) pages.push(...created as unknown as FakePage[]);
      return Response.json({ pages: created, created, errors: [] });
    }
    if (url.pathname === '/__cms/pages/batch' && init?.method === 'PATCH') {
      const body = JSON.parse(String(init.body)) as { pages: Array<{ id: number; lect: Record<string, unknown> }> };
      patches.push(body.pages);
      for (const patch of body.pages) {
        const page = pages.find((entry) => entry.id === patch.id);
        if (page) page.lect = { ...page.lect, ...patch.lect };
      }
      return Response.json({ updated: body.pages, errors: [], count: body.pages.length });
    }
    const idMatch = url.pathname.match(/^\/__cms\/pages\/(\d+)$/);
    if (idMatch && init?.method === 'PUT') {
      puts.push({ id: Number(idMatch[1]), body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return Response.json({ page: { id: Number(idMatch[1]) } });
    }
    if (idMatch) {
      const page = pages.find((entry) => entry.id === Number(idMatch[1]));
      return page ? Response.json({ page }) : new Response('not found', { status: 404 });
    }
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetcher);
  return { puts, batches, deletes, patches, fetcher };
}

function contact(id: number, name: string, lect: Record<string, unknown> = {}): FakePage {
  return { id, page_type: 'contact', name, lect };
}

const ADA = contact(11, 'Ada Lovelace', {
  id: 'C-1001',
  region: 'Hong Kong',
  first_name: { en: 'Ada' },
  last_name: { en: 'Lovelace' },
  full_name: { en: 'Ada Lovelace' },
  email: [{ type: 'personal', email: 'ada@personal.example' }],
  phone: [{ type: 'mobile', phone: '+852 9876 5432' }],
  position: [{ organization_name: { en: 'Analytical Engines' }, title: { en: 'Director' }, email: 'ada@example.com' }],
  social_media: [{ type: 'instagram', url: 'https://instagram.com/ada' }],
});

const GRACE = contact(12, 'Grace Hopper', {
  full_name: { en: 'Grace Hopper' },
  position: [{ organization_name: { en: 'Navy' }, general_phone: '+1 555 0100' }],
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('contacts admin', () => {
  it('withholds personal email from the list, profile and typeahead payloads', async () => {
    fakeCms([{ ...ADA, lect: { ...ADA.lect, primary_email: 'ada@personal.example', attachment: '/media/private-card.jpg' } }]);
    const headers = { 'x-cms-user': JSON.stringify({ role: 'staff', permissions: ['contacts:update'], pii_reveal: false }) };
    for (const path of ['/contacts', '/contacts/11', '/contacts/search.json?q=ada', '/contacts/check-duplicate.json?name=Ada%20Lovelace']) {
      const response = await plugin.fetch(request('/__plugin/admin' + path, { headers }), env());
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).toContain('Ada Lovelace');
      expect(text).not.toContain('ada@personal.example');
      expect(text).not.toContain('/media/private-card.jpg');
      expect(text).not.toContain('primary-email');
    }
    for (const path of ['/email-quality', '/contacts/check-duplicate.json?email=ada%40personal.example']) {
      const response = await plugin.fetch(request('/__plugin/admin' + path, { headers }), env());
      expect(response.status).toBe(403);
    }
    const write = await plugin.fetch(request('/__plugin/admin/contacts/11/primary-email', {
      method: 'POST', headers, body: new URLSearchParams({ primary_email: 'ada@personal.example' }),
    }), env());
    expect(write.status).toBe(403);
  });

  it('lists and searches contacts with names linking to read-only profiles', async () => {
    fakeCms([ADA, GRACE]);
    const response = await plugin.fetch(request('/__plugin/admin/contacts?q=ada'), env());
    const html = await renderedText(response);

    expect(response.status).toBe(200);
    expect(html).toContain('Ada Lovelace');
    expect(html).toContain('Analytical Engines');
    expect(html).toContain('ada@personal.example');
    expect(html).toContain('href="/admin/plugins/contacts/contacts/11?q=ada"');
    expect(html).not.toContain('/admin/pages/11/edit');
    expect(html).toContain('data-privacy-table');
    expect(html).toContain('data-private-field="name"');
    expect(html).toContain('data-private-field="email"');
    expect(html).toContain('data-private-field="phone"');
    expect(html).not.toContain('Grace Hopper');
  });

  it('filters by tag and field, sorts by name or company, and keeps both while paging and saving', async () => {
    const tag = { id: 7, name: 'VIP', taxonomy: 'Contact Type', taxonomy_slug: 'contact-type' };
    const people = Array.from({ length: 201 }, (_, i) => ({ ...contact(1000 + i, `Person ${1000 + i}`, { position: [{ title: 'Director' }] }), tags: [tag] }));
    fakeCms([{ ...ADA, tags: [tag] }, GRACE, contact(16, 'Director Smith', {}), ...people]);
    const list = async (query: string) => renderedText(await plugin.fetch(request(`/__plugin/admin/contacts?${query}`), env()));

    const directors = await list('q=director&field=work&tag=7&sort=company&order=desc');
    expect(directors).toContain('202 contacts');
    expect(directors).not.toContain('Director Smith');
    expect(directors).toContain('href="/admin/plugins/contacts/contacts?q=director&amp;field=work&amp;tag=7&amp;sort=company&amp;order=desc&amp;offset=200"');
    expect(directors).toContain('href="/admin/plugins/contacts/contacts?q=director&amp;field=work&amp;tag=7&amp;sort=company&amp;order=asc"');
    expect(directors).toContain('href="/admin/plugins/contacts/contacts/11?q=director&amp;field=work&amp;tag=7&amp;sort=company&amp;order=desc"');
    expect(directors).toContain('<optgroup label="Contact Type"><option value="7" selected>VIP</option></optgroup>');
    expect(directors).toContain('<input type="hidden" name="tag" value="7">');

    const byName = await list('sort=name&order=asc');
    expect(byName.indexOf('Ada Lovelace')).toBeLessThan(byName.indexOf('Director Smith'));
    expect(byName.indexOf('Director Smith')).toBeLessThan(byName.indexOf('Grace Hopper'));
    expect(await list('sort=secret&field=nope&tag=x')).toContain('href="/admin/plugins/contacts/contacts?offset=200"');

    const form = new URLSearchParams({ q: 'director', field: 'work', tag: '7', sort: 'company', order: 'desc' });
    for (const [path, body] of [['bulk-delete', { ids: '11' }], ['11/primary-email', { primary_email: '' }]] as const) {
      const response = await plugin.fetch(request(`/__plugin/admin/contacts/${path}`, { method: 'POST', body: new URLSearchParams([...form, ...Object.entries(body)]), headers: { 'x-cms-user': '{"role":"admin","pii_reveal":true}' } }), env());
      expect(response.headers.get('location')).toContain('q=director&field=work&tag=7&sort=company&order=desc');
    }
  });

  it('shows a company that is filled in only in another language', async () => {
    const blank = { mis: '', 'zh-hant': '香港公司' };
    fakeCms([contact(18, '陳大文', { full_name: { mis: '', 'zh-hant': '陳大文' }, position: [{ organization_name: blank }] })]);
    for (const path of ['contacts', 'reports']) {
      expect(await renderedText(await plugin.fetch(request(`/__plugin/admin/${path}`), env()))).toContain('香港公司');
    }
  });

  it('finds contacts by a sealed email only for people who may see it', async () => {
    const { fetcher } = fakeCms([ADA, GRACE]);
    const hidden = { 'x-cms-user': JSON.stringify({ role: 'staff', permissions: ['contacts:read'], pii_reveal: false }) };
    for (const path of ['contacts?q=ada@personal', 'contacts?q=ada@personal&field=contact', 'contacts/search.json?q=ada@personal']) {
      expect(await (await plugin.fetch(request(`/__plugin/admin/${path}`), env())).text()).toContain('Lovelace');
      expect(await (await plugin.fetch(request(`/__plugin/admin/${path}`, { headers: hidden }), env())).text()).not.toContain('Lovelace');
    }
    expect(await (await plugin.fetch(request('/__plugin/admin/email-quality?q=ada@personal'), env())).text()).toContain('Lovelace');

    // A CMS that does not know the option would search the sealed fields anyway.
    const current = fetcher.getMockImplementation()!;
    fetcher.mockImplementation(async (input, init) => {
      const response = await current(input, init);
      if (!String(input).endsWith('/pages/search')) return response;
      const { sealed: _sealed, ...body } = await response.json() as { sealed: boolean };
      return Response.json(body);
    });
    const old = await renderedText(await plugin.fetch(request('/__plugin/admin/contacts?q=ada', { headers: hidden }), env()));
    expect(old).not.toContain('Lovelace');
    expect(old).toContain('Update the CMS');
  });

  it('renders populated contact fields, tags, event history and both business card scans', async () => {
    fakeCms([GRACE, {
      ...ADA,
      tags: [{ id: 2, name: 'Technology', taxonomy: 'Industry', taxonomy_slug: 'industry' }],
      lect: {
        ...ADA.lect,
        given_only_spacing: ' ',
        remarks: '  ',
        bio: { en: '  ', 'zh-hant': '傳記 & 資料' },
        optout_email: false,
        assistant: [{ name: { en: '' }, email: '' }, { work_phone: '+852 5555 0100' }],
        spouse: [{ mobile: '+852 5555 0200' }],
        event_history: [{}, { event_name: 'Annual dinner', rsvp: 'Accepted' }],
        attachment: '/media/files/card-front.jpg',
        attachment2: 'https://images.example/cards/back.jpg?x=1&y=2',
      },
    }]);
    const response = await plugin.fetch(request('/__plugin/admin/contacts/11?q=Ada&offset=200'), env());
    const html = await renderedText(response);

    expect(response.status).toBe(200);
    expect(html).toContain('href="/admin/plugins/contacts/contacts?q=Ada&amp;offset=200"');
    expect(html).toContain('href="/admin/pages/11/edit?return_to=%2Fadmin%2Fplugins%2Fcontacts%2Fcontacts%2F11%3Fq%3DAda%26offset%3D200"');
    expect(html).toContain('Ada Lovelace');
    expect(html).toContain('Analytical Engines');
    expect(html).toContain('傳記 &amp; 資料');
    expect(html).toContain('Email opt-out');
    expect(html).toContain('>false</dd>');
    expect(html).toContain('+852 5555 0100');
    expect(html).toContain('+852 5555 0200');
    expect(html).toContain('Technology');
    expect(html).toContain('Annual dinner');
    expect(html).toContain('Accepted');
    expect(html).toContain('src="/media/files/card-front.jpg"');
    expect(html).toContain('src="https://images.example/cards/back.jpg?x=1&amp;y=2"');
    expect(html).not.toContain('>Remarks<');
    expect(html).not.toContain('>Home addresses<');
    expect(html).not.toContain('<form');
    expect(html).not.toContain('Grace Hopper');
  });

  it('marks verified and eDM addresses and links phones, websites and guest records', async () => {
    const page = contact(17, 'Linked', {
      email: [{ email: 'good@example.com' }, { email: 'new@example.com' }],
      primary_email: 'good@example.com',
      phone: [{ phone: '+852 9876-5432' }, { phone: 'ext 12' }],
      spouse: [{ mobile: '+1 (555) 010-0000' }],
      assistant: [{ mobile: '+44 20 7946 0000', work_phone: '+44 20 7946 1111' }],
      position: [{ title: 'Director', website: 'example.com/team' }],
      social_media: [{ type: 'linkedin', url: 'https://linkedin.com/in/x' }, { type: 'wechat', url: 'javascript:alert(1)' }, { type: 'other', url: '@handle' }],
      event_history: [{ event_name: 'Gala', _guest: '40/41' }, { event_name: 'Old gala', _guest: '../../x' }],
    });
    const record = { id: 90, page_type: 'email_quality', name: 'Email quality record', lect: { email: 'good@example.com', status: 'verified' } };
    fakeCms([page, record]);
    const html = await renderedText(await plugin.fetch(request('/__plugin/admin/contacts/17'), env()));
    const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    expect(text).toContain('good@example.com eDM verified');
    expect(text).not.toContain('new@example.com eDM');
    for (const number of ['85298765432', '15550100000', '442079460000']) expect(html).toContain(`href="https://wa.me/${number}"`);
    expect(html.match(/wa\.me/g)).toHaveLength(3);
    expect(html).toContain('href="https://example.com/team"');
    expect(html).toContain('href="https://linkedin.com/in/x"');
    expect(html).not.toMatch(/href="[^"]*(?:javascript|handle)/);
    expect(html).toContain('href="/admin/plugins/events/rsvp/40/guests/41"');
    expect(html.match(/plugins\/events/g)).toHaveLength(1);

    const hidden = await renderedText(await plugin.fetch(request('/__plugin/admin/contacts/17', {
      headers: { 'x-cms-user': JSON.stringify({ role: 'staff', permissions: ['contacts:read'], pii_reveal: false }) },
    }), env()));
    expect(hidden).not.toContain('verified');
    expect(hidden).not.toContain('>eDM<');
    const noKey = await plugin.fetch(request('/__plugin/admin/contacts/17'), env({ EMAIL_QUALITY_KEY: undefined }));
    expect(await renderedText(noKey)).toContain('good@example.com');
  });

  it('links remark files and document cards, and hides them without PII access', async () => {
    const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
    const files = contact(13, 'Files', { attachment: `/media/cms/2025/1/2/${id}-card.pdf`, remark_file: `/media/cms/2025/1/2/${id}-meeting-notes.docx` });
    fakeCms([files]);
    const html = await renderedText(await plugin.fetch(request('/__plugin/admin/contacts/13'), env()));
    expect(html).toContain(`href="/media/cms/2025/1/2/${id}-meeting-notes.docx"`);
    expect(html).toContain('>meeting-notes.docx</a>');
    expect(html).toContain('>card.pdf</a>');
    expect(html).not.toContain('<img');

    const hidden = await renderedText(await plugin.fetch(request('/__plugin/admin/contacts/13', {
      headers: { 'x-cms-user': JSON.stringify({ role: 'staff', permissions: ['contacts:read'], pii_reveal: false }) },
    }), env()));
    expect(hidden).toContain('Remark file');
    expect(hidden).not.toContain(id);
  });

  it('serves sparse profiles to read-only users and excludes invalid card URLs', async () => {
    fakeCms([contact(13, 'Sparse contact', { attachment: 'javascript:alert(1)', position: [{}] })]);
    const response = await plugin.fetch(request('/__plugin/admin/contacts/13', {
      headers: { 'x-cms-user': JSON.stringify({ role: 'staff', permissions: ['contacts:read'] }) },
    }), env());
    const html = await renderedText(response);

    expect(response.status).toBe(200);
    expect(html).toContain('Sparse contact');
    expect(html).not.toContain('Edit contact');
    expect(html).not.toContain('Contact details');
    expect(html).not.toContain('Positions');
    expect(html).not.toContain('Business card');
    expect(html).not.toContain('javascript:');
  });

  it('returns not found for missing records and denies users without contact access', async () => {
    fakeCms([{ id: 13, page_type: 'organization', name: 'Organization', lect: {} }]);
    const missing = await plugin.fetch(request('/__plugin/admin/contacts/13'), env());
    const denied = await plugin.fetch(request('/__plugin/admin/contacts/13', {
      headers: { 'x-cms-user': JSON.stringify({ role: 'staff', permissions: [] }) },
    }), env());

    expect(missing.status).toBe(404);
    expect(denied.status).toBe(403);
  });

  it('keeps the empty-state message out of PII masking', async () => {
    fakeCms([]);
    const response = await plugin.fetch(request('/__plugin/admin/contacts'), env());
    const html = await renderedText(response);

    expect(response.status).toBe(200);
    expect(html).toContain('No contacts yet — create or import some.');
    expect(html).toContain('<tr data-table-filter-empty>');
  });

  it('detects duplicates by email and by name', async () => {
    fakeCms([ADA, GRACE]);
    const byEmail = await plugin.fetch(request('/__plugin/admin/contacts/check-duplicate.json?email=ada@example.com'), env());
    const emailResult = await byEmail.json() as { duplicates: Array<{ id: number }> };
    expect(emailResult.duplicates.map((entry) => entry.id)).toEqual([11]);

    const byName = await plugin.fetch(request('/__plugin/admin/contacts/check-duplicate.json?name=grace%20hopper'), env());
    const nameResult = await byName.json() as { duplicates: Array<{ id: number }> };
    expect(nameResult.duplicates.map((entry) => entry.id)).toEqual([12]);
  });

  it('detects duplicates by phone in any format and leaves out the contact being edited', async () => {
    const copy = contact(14, 'A. Lovelace', { position: [{ direct_phone: '9876-5432' }] });
    const near = contact(15, 'Someone else', { phone: [{ phone: '+852 1111 5432' }] });
    fakeCms([ADA, GRACE, copy, near]);
    const check = async (query: string, headers?: Record<string, string>) => {
      const response = await plugin.fetch(request(`/__plugin/admin/contacts/check-duplicate.json?${query}`, { headers }), env());
      return (await response.json() as { duplicates: Array<{ id: number; phone: string }> }).duplicates;
    };
    expect((await check('phone=%2B852%209876%205432')).map(({ id }) => id)).toEqual([11, 14]);
    expect((await check('phone=98765432&exclude=11')).map(({ id }) => id)).toEqual([14]);
    expect(await check('phone=5432')).toEqual([]);
    expect(await check('email=ada@example.com&exclude=11')).toEqual([]);
    const [masked] = await check('phone=98765432', { 'x-cms-user': JSON.stringify({ role: 'staff', permissions: ['contacts:read'], pii_reveal: false }) });
    expect(masked).toMatchObject({ id: 11, phone: '' });
  });

  it('returns at most nine duplicates', async () => {
    fakeCms(Array.from({ length: 12 }, (_, i) => contact(100 + i, 'Same Name')));
    const response = await plugin.fetch(request('/__plugin/admin/contacts/check-duplicate.json?name=same%20name'), env());
    expect((await response.json() as { duplicates: unknown[] }).duplicates).toHaveLength(9);
  });

  it('declares the duplicate warning script for the contact editor', async () => {
    const manifest = await (await plugin.fetch(request('/__plugin/manifest'), env())).json() as { assets: Array<{ path: string; editorTypes?: string[] }> };
    expect(manifest.assets).toContainEqual(expect.objectContaining({ path: '/assets/contact-duplicates.js', editorTypes: ['contact'] }));
    expect((await plugin.fetch(request('/assets/contact-duplicates.js'), env())).status).toBe(200);
  });

  it('declares the form script for the contact editor', async () => {
    const manifest = await (await plugin.fetch(request('/__plugin/manifest'), env())).json() as { assets: Array<{ path: string; editorTypes?: string[] }> };
    expect(manifest.assets).toContainEqual(expect.objectContaining({ path: '/assets/contact-form.js', editorTypes: ['contact'] }));
    expect((await plugin.fetch(request('/assets/contact-form.js'), env())).status).toBe(200);
  });

  it('suggests company, client and source values already in use', async () => {
    const { fetcher } = fakeCms([
      contact(21, 'A', { source: 'Website', position: [{ organization_name: { mis: 'Acme Ltd' }, client: { mis: 'Zed' } }, { organization_name: { mis: 'acme ltd ' } }] }),
      contact(22, 'B', { source: ' Referral', position: [{ organization_name: { mis: 'Other' }, client: { mis: 'Acme client' } }] }),
      contact(23, 'C', { source: 'Website' }),
      { id: 31, page_type: 'organization', name: 'Acme Holdings', lect: { name: { mis: 'Acme Holdings' } } },
    ]);
    const suggest = async (query: string) => {
      const response = await plugin.fetch(request(`/__plugin/admin/contacts/suggest.json?${query}`), env());
      return { status: response.status, values: response.ok ? (await response.json() as { values: string[] }).values : [] };
    };
    expect((await suggest('field=organization_name&q=acme')).values).toEqual(['Acme Holdings', 'Acme Ltd']);
    expect((await suggest('field=client&q=acme')).values).toEqual(['Acme client']);
    expect((await suggest('field=source')).values).toEqual(['Referral', 'Website']);
    expect((await suggest('field=email&q=ada')).status).toBe(400);
    const calls = fetcher.mock.calls.length;
    expect((await suggest('field=organization_name&q=a')).values).toEqual([]);
    expect(fetcher.mock.calls.length).toBe(calls);
  });

  it('serves the typeahead JSON', async () => {
    fakeCms([ADA, GRACE]);
    const response = await plugin.fetch(request('/__plugin/admin/contacts/search.json?q=navy'), env());
    const result = await response.json() as { contacts: Array<{ id: number; name: string }> };
    expect(result.contacts).toHaveLength(1);
    expect(result.contacts[0]).toMatchObject({ id: 12, name: 'Grace Hopper' });
  });

  it('renders the bulk-delete bar with row checkboxes for editors', async () => {
    fakeCms([ADA, GRACE]);
    const response = await plugin.fetch(request('/__plugin/admin/contacts'), env());
    const html = await renderedText(response);

    expect(html).toContain('id="contacts-bulk-form"');
    expect(html).toContain('action="/admin/plugins/contacts/contacts/bulk-delete"');
    expect(html).toContain('data-confirm="Delete the selected contacts?"');
    expect(html).toContain('name="ids" value="11" form="contacts-bulk-form"');
    expect(html).toContain('name="ids" value="12" form="contacts-bulk-form"');
    expect(html).toContain('data-bulk-select-all');
    expect(html).toContain('/admin/plugins/contacts/assets/contacts-bulk.js');
  });

  it('hides bulk delete from view-only users', async () => {
    fakeCms([ADA]);
    const response = await plugin.fetch(request('/__plugin/admin/contacts', {
      headers: { 'x-plugin-secret': 'shared-secret', 'x-cms-user': JSON.stringify({ role: '', permissions: ['contacts:read'] }) },
    }), env());
    const html = await renderedText(response);

    expect(response.status).toBe(200);
    expect(html).toContain('Ada Lovelace');
    expect(html).not.toContain('contacts-bulk-form');
    expect(html).not.toContain('contacts-bulk.js');
  });

  it('bulk-deletes the selected contacts and redirects back to the search', async () => {
    const { deletes } = fakeCms([ADA, GRACE]);
    const response = await plugin.fetch(request('/__plugin/admin/contacts/bulk-delete', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams([['ids', '11'], ['ids', '12'], ['q', 'ada']]),
    }), env());

    expect(response.status).toBe(303);
    const location = response.headers.get('Location') ?? '';
    expect(location).toContain('/admin/plugins/contacts/contacts?');
    expect(location).toContain('q=ada');
    expect(location).toContain(encodeURIComponent('Deleted 2 contacts').replace(/%20/g, '+'));
    expect(deletes).toEqual([[11, 12]]);
  });

  it('bounces an empty bulk-delete selection without calling the CMS', async () => {
    const { deletes } = fakeCms([ADA]);
    const response = await plugin.fetch(request('/__plugin/admin/contacts/bulk-delete', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(),
    }), env());

    expect(response.status).toBe(303);
    expect(response.headers.get('Location')).toContain('No');
    expect(deletes).toEqual([]);
  });

  it('forbids bulk delete for users without write access', async () => {
    const { deletes } = fakeCms([ADA]);
    const response = await plugin.fetch(request('/__plugin/admin/contacts/bulk-delete', {
      method: 'POST',
      headers: {
        'x-plugin-secret': 'shared-secret',
        'x-cms-user': JSON.stringify({ role: '', permissions: ['contacts:read'] }),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams([['ids', '11']]),
    }), env());

    expect(response.status).toBe(403);
    expect(deletes).toEqual([]);
  });

  it('serves the bulk-selection script at the bare and admin asset paths', async () => {
    fakeCms([]);
    for (const path of ['/assets/contacts-bulk.js', '/__plugin/admin/assets/contacts-bulk.js']) {
      const response = await plugin.fetch(request(path), env());
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/javascript');
      expect(await response.text()).toContain('contacts-bulk-form');
    }
  });

  it('declares and serves the stylesheet linked by every admin section', async () => {
    const assetPath = '/assets/contacts.css';
    const manifestResponse = await plugin.fetch(request('/__plugin/manifest'), env());
    const manifest = await manifestResponse.json() as { assets: Array<{ path: string }> };
    expect(manifest.assets.map((asset) => asset.path)).toContain(assetPath);

    const response = await plugin.fetch(new Request(`https://contacts.test${assetPath}`), env());
    expect(response.status).toBe(200);
    const css = await response.text();
    const adminAsset = await plugin.fetch(request(`/__plugin/admin${assetPath}`), env());
    expect(adminAsset.status).toBe(200);
    expect(await adminAsset.text()).toBe(css);

    const sections = new URL('../views/sections/', import.meta.url);
    for (const name of await readdir(fileURLToPath(sections.href))) {
      if (!name.endsWith('.liquid')) continue;
      const source = await readFile(fileURLToPath(new URL(name, sections).href), 'utf8');
      expect(source, name).toContain(`<link rel="stylesheet" href="/admin/plugins/contacts${assetPath}">`);
      expect(source, name).not.toMatch(/\sstyle\s*=|<style\b/i);
      for (const [className] of source.matchAll(/\bcontacts-m[bt]-\d+\b/g)) {
        expect(css, name).toContain(`.${className} {`);
      }
    }
  });

  it('denies viewers without contacts permissions', async () => {
    fakeCms([]);
    const response = await plugin.fetch(request('/__plugin/admin/contacts', {
      headers: { 'x-plugin-secret': 'shared-secret', 'x-cms-user': JSON.stringify({ role: 'viewer', permissions: [] }) },
    }), env());
    expect(response.status).toBe(403);
  });
});

describe('organizations', () => {
  function organization(id: number, name: string, lect: Record<string, unknown> = {}): FakePage {
    return { id, page_type: 'organization', name, lect: { name: { en: name }, ...lect } };
  }

  it('lists and searches organizations with people counts', async () => {
    fakeCms([
      organization(31, 'Analytical Engines', { website: 'https://ae.example', people: [{ _pointers: { contact: '11' } }, {}] }),
      organization(32, 'Navy'),
    ]);
    const response = await plugin.fetch(request('/__plugin/admin/organizations?q=analytical'), env());
    const html = await renderedText(response);
    expect(html).toContain('Analytical Engines');
    expect(html).toContain('https://ae.example');
    expect(html).not.toContain('>Navy<');
    // The blueprint's seeded empty people row is not a person.
    expect(html).toMatch(/<td[^>]*>1<\/td>/);
  });

  it('serves the organization typeahead JSON', async () => {
    fakeCms([organization(31, 'Analytical Engines', { legal_name: 'Analytical Engines Ltd' })]);
    const response = await plugin.fetch(request('/__plugin/admin/organizations/search.json?q=engines'), env());
    expect(await response.json()).toEqual({
      organizations: [{ id: 31, name: 'Analytical Engines', legalName: 'Analytical Engines Ltd', website: '' }],
    });
  });

  it('previews the backfill without writing', async () => {
    const { batches, patches } = fakeCms([structuredClone(ADA), structuredClone(GRACE), organization(32, 'NAVY')]);
    const response = await plugin.fetch(request('/__plugin/admin/organizations/backfill?json=1'), env());
    const { data } = await response.json() as { data: Record<string, unknown> };
    expect(data).toMatchObject({ positions: 2, contacts: 2, toCreate: 1, toLink: 1, samples: ['Analytical Engines'] });
    expect(batches).toHaveLength(0);
    expect(patches).toHaveLength(0);
  });

  it('creates missing organizations, links both ways, and is idempotent', async () => {
    const pages = [structuredClone(ADA), structuredClone(GRACE), organization(32, 'NAVY')];
    const { batches, patches } = fakeCms(pages, { persist: true });

    const first = await plugin.fetch(request('/__plugin/admin/organizations/backfill?json=1', { method: 'POST' }), env());
    const { data } = await first.json() as { data: Record<string, unknown> };
    expect(data).toMatchObject({ done: true, pass: { created: 1, peopleUpdated: 1, contactsLinked: 2 } });

    const created = pages.find((page) => page.page_type === 'organization' && page.name === 'Analytical Engines')!;
    expect(batches[0].pages).toEqual([{
      page_type: 'organization',
      name: 'Analytical Engines',
      lect: { name: { en: 'Analytical Engines' }, people: [{ role: 'Director', _pointers: { contact: '11' } }] },
    }]);
    const navy = pages.find((page) => page.id === 32)!;
    expect(navy.lect.people).toEqual([{ role: '', _pointers: { contact: '12' } }]);
    const ada = pages.find((page) => page.id === 11)!;
    expect((ada.lect.position as Array<Record<string, unknown>>)[0]._pointers).toEqual({ organization: String(created.id) });
    const grace = pages.find((page) => page.id === 12)!;
    expect((grace.lect.position as Array<Record<string, unknown>>)[0]._pointers).toEqual({ organization: '32' });

    const writes = batches.length + patches.length;
    const again = await plugin.fetch(request('/__plugin/admin/organizations/backfill?json=1', { method: 'POST' }), env());
    expect(await again.json()).toMatchObject({ data: { done: true, pass: { wrote: 0 } } });
    expect(batches.length + patches.length).toBe(writes);
  });

  it('forbids the backfill for users without write access', async () => {
    fakeCms([]);
    const response = await plugin.fetch(request('/__plugin/admin/organizations/backfill', {
      method: 'POST',
      headers: { 'x-cms-user': JSON.stringify({ id: 'u1', role: 'viewer', permissions: ['contacts:read'] }) },
    }), env());
    expect(response.status).toBe(403);
  });
});

describe('email quality', () => {
  it('summarizes statuses and lists unverified contacts', async () => {
    fakeCms([
      contact(21, 'Verified Vera', { email: [{ email: 'vera@example.com' }], email_status: 'verified' }),
      contact(22, 'Unverified Uma', { email: [{ email: 'uma@example.com' }] }),
    ]);
    const response = await plugin.fetch(request('/__plugin/admin/email-quality'), env());
    const html = await renderedText(response);

    expect(html).toContain('Unverified emails (1)');
    expect(html).toContain('Unverified Uma');
    expect(html).not.toContain('Verified Vera');
    expect(html).toContain('VERIFIER_API_URL');
  });

  it('sets a manual status over the Plugin API', async () => {
    const { puts } = fakeCms([contact(22, 'Uma', { email: [{ email: 'uma@example.com' }] })]);
    const response = await plugin.fetch(request('/__plugin/admin/email-quality/status', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ contact_id: '22', status: 'verified' }),
    }), env());
    expect(response.status).toBe(303);
    expect(puts).toEqual([{ id: 22, body: { lect: { email_status: 'verified' } } }]);
  });

  it('submits unverified emails to the configured verifier and writes results back', async () => {
    const pages = [contact(22, 'Uma', { email: [{ email: 'uma@example.com' }] })];
    const creates: Array<Record<string, unknown>> = [];
    // One stub covering both the CMS Plugin API and the external verifier.
    const combined = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.origin === 'https://verify.test') {
        return Response.json([{ email: 'uma@example.com', status: 'verified' }]);
      }
      if (url.pathname === '/__cms/pages' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)); creates.push(body); return Response.json({ page: { id: 90, ...body } });
      }
      if (url.pathname === '/__cms/pages') {
        return Response.json({ pages, total: pages.length });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', combined);

    const response = await plugin.fetch(request('/__plugin/admin/email-quality/submit', {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret' },
    }), env({ VERIFIER_API_URL: 'https://verify.test/v1/verify', VERIFIER_API_KEY: 'key' }));

    expect(response.status).toBe(303);
    expect(creates).toEqual([expect.objectContaining({ page_type: 'email_quality', name: 'Email quality record', slug: expect.stringMatching(/^eqk-[0-9a-f]{64}$/), lect: expect.objectContaining({ email: 'uma@example.com', status: 'verified', quality: '100' }) })]);
  });
});

describe('reports', () => {
  it('tiers contacts by direct contact methods', async () => {
    fakeCms([
      ADA,   // phone + email + social → tier 1
      GRACE, // general phone only → tier 4
      contact(31, 'Emmy Noether', { email: [{ email: 'emmy@example.com' }] }), // tier 3
      contact(32, 'Nameless', {}), // tier 5
    ]);
    const response = await plugin.fetch(request('/__plugin/admin/reports'), env());
    const html = await renderedText(response);

    expect(html).toContain('Tier 1 — Phone + email + social media');
    expect(html).toContain('Ada Lovelace');
    expect(html).toContain('Grace Hopper');
    expect(html).toContain('4 contacts');
  });

  it('reads large contact lists several pages at a time, counting each contact once', async () => {
    const { fetcher } = fakeCms(Array.from({ length: 4100 }, (_, i) => contact(5000 + i, `Person ${i}`)));
    const current = fetcher.getMockImplementation()!;
    let open = 0, most = 0;
    fetcher.mockImplementation(async (input, init) => {
      most = Math.max(most, ++open);
      await new Promise(resolve => setTimeout(resolve));
      open -= 1;
      return current(input, init);
    });
    const html = await renderedText(await plugin.fetch(request('/__plugin/admin/reports'), env()));
    expect(html).toContain('4100 contacts');
    expect(fetcher).toHaveBeenCalledTimes(9);
    expect(most).toBe(6);
  });

  it('lists shared emails and phones, top companies and industries, and contact types of hard-to-reach contacts', async () => {
    const industry = { id: 5, name: 'Finance', taxonomy: 'Industry', taxonomy_slug: 'industry' };
    const type = { id: 6, name: 'Client', taxonomy: 'Contact Type', taxonomy_slug: 'contact-type' };
    fakeCms([
      { ...contact(41, 'One', { email: [{ email: 'Shared@example.com' }, { email: 'shared@example.com' }], phone: [{ phone: '+852 9876 5432' }], position: [{ organization_name: 'Acme Ltd.', general_email: 'office@example.com' }] }), tags: [industry] },
      { ...contact(42, 'Two', { spouse: [{ email: 'shared@example.com' }], assistant: [{ mobile: '852-98765432' }], position: [{ organization_name: 'ACME Ltd', general_email: 'office@example.com' }] }), tags: [industry] },
      contact(43, 'Twice', { email: [{ email: 'twice@example.com' }], position: [{ email: 'twice@example.com' }] }),
      { ...contact(44, 'Four A', { position: [{ organization_name: 'Other', general_phone: '2222 3333' }] }), tags: [type] },
      contact(45, 'Four B', { position: [{ general_phone: '2222 3333' }] }),
      contact(46, 'Five', {}),
    ]);
    const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    const html = await renderedText(await plugin.fetch(request('/__plugin/admin/reports'), env()));
    expect(text(html)).toContain('shared@example.com 2 contacts One Two');
    expect(text(html)).toContain('85298765432 2 contacts One Two');
    expect(html).not.toContain('twice@example.com');
    expect(html).not.toContain('office@example.com');
    expect(html).not.toContain('22223333');
    expect(html).toContain('href="/admin/plugins/contacts/contacts/41"');
    expect(html).toContain('href="/admin/plugins/contacts/contacts?q=Acme+Ltd.&amp;field=work"');
    expect(text(html)).toContain('Acme Ltd. 2 Other 1');
    expect(html).toContain('href="/admin/plugins/contacts/contacts?tag=5"');
    expect(text(html)).toContain('Finance 2');
    expect(text(html)).toContain('Client 1 (50%) No contact type 1 (50%)');
    expect(text(html)).toContain('High 2 (33%)');
    expect(text(html)).toContain('Medium 1 (17%)');
    expect(text(html)).toContain('Low 3 (50%)');

    const hidden = await renderedText(await plugin.fetch(request('/__plugin/admin/reports', {
      headers: { 'x-cms-user': JSON.stringify({ role: 'staff', permissions: ['contacts:read'], pii_reveal: false }) },
    }), env()));
    expect(hidden).toContain('Acme Ltd.');
    expect(hidden).not.toContain('shared@example.com');
    expect(hidden).not.toContain('85298765432');
  });
});

describe('contact CRUD permissions', () => {
  const as = (permissions: string[], role = 'staff') => JSON.stringify({ id: 'u1', role, permissions });

  function get(path: string, user: string): Request {
    return request(path, { headers: { 'x-plugin-secret': 'shared-secret', 'x-cms-user': user } });
  }

  function post(path: string, user: string, fields: Record<string, string> | string[][]): Request {
    return request(path, {
      method: 'POST',
      headers: { 'x-plugin-secret': 'shared-secret', 'x-cms-user': user, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields),
    });
  }

  it('resolves contact and organization taxonomy slugs to their display names', async () => {
    const response = await plugin.fetch(request('/__plugin/manifest'), env());
    const { contentTypes } = await response.json() as {
      contentTypes: { taxonomies: Record<string, string>; taxonomyLists: Record<string, string[]> };
    };
    const labels = (type: string) => contentTypes.taxonomyLists[type].map((slug) => {
      expect(slug).toMatch(/^[a-z]+(-[a-z]+)*$/);
      return contentTypes.taxonomies[slug];
    });
    expect(labels('contact')).toEqual([
      'Contact Type', 'Industry', 'Interest', 'Food Allergies', 'Email Status',
      'Phone Status', 'Event', 'Department', 'Role',
    ]);
    expect(labels('organization')).toEqual(['Organization Type', 'Industry']);
  });

  it('declares contacts:read/create/update/delete in the manifest', async () => {
    const manifest = await (await plugin.fetch(request('/__plugin/manifest'), env())).json() as { permissions: Array<{ value: string }> };
    expect(manifest.permissions.map((entry) => entry.value)).toEqual([
      'contacts:read', 'contacts:create', 'contacts:update', 'contacts:delete',
    ]);
  });

  it('read-only users see lists but no create/edit/delete controls', async () => {
    fakeCms([ADA, { id: 31, page_type: 'organization', name: 'AE', lect: { name: { en: 'AE' } } }]);
    const user = as(['contacts:read']);
    const contactsHtml = await renderedText(await plugin.fetch(get('/__plugin/admin/contacts', user), env()));
    expect(contactsHtml).toContain('Ada Lovelace');
    expect(contactsHtml).not.toContain('New contact');
    expect(contactsHtml).not.toContain('>Edit<');
    expect(contactsHtml).not.toContain('contacts-bulk-form');

    const orgHtml = await renderedText(await plugin.fetch(get('/__plugin/admin/organizations', user), env()));
    expect(orgHtml).not.toContain('New organization');
    expect(orgHtml).not.toContain('Create from contacts');
  });

  it('a write permission implies read', async () => {
    fakeCms([ADA]);
    const response = await plugin.fetch(get('/__plugin/admin/contacts', as(['contacts:delete'])), env());
    expect(response.status).toBe(200);
  });

  it('bulk delete needs contacts:delete, not update', async () => {
    const { deletes } = fakeCms([ADA]);
    const denied = await plugin.fetch(post('/__plugin/admin/contacts/bulk-delete', as(['contacts:update']), [['ids', '11']]), env());
    expect(denied.status).toBe(403);
    const allowed = await plugin.fetch(post('/__plugin/admin/contacts/bulk-delete', as(['contacts:delete']), [['ids', '11']]), env());
    expect(allowed.status).toBe(303);
    expect(deletes).toEqual([[11]]);
  });

  it('the email-quality status change needs contacts:update', async () => {
    fakeCms([ADA]);
    const response = await plugin.fetch(post('/__plugin/admin/email-quality/status', as(['contacts:read']), { id: '11', status: 'valid' }), env());
    expect(response.status).toBe(403);
  });

  it('admins keep full access whatever permissions are forwarded', async () => {
    fakeCms([ADA]);
    const html = await renderedText(await plugin.fetch(get('/__plugin/admin/contacts', as([], 'editor,admin')), env()));
    expect(html).toContain('New contact');
    expect(html).toContain('contacts-bulk-form');
  });
});

describe('primary eDM email preference', () => {
  const person = () => contact(21, 'Pat & Co', {
    primary_email: 'WORK@example.com',
    email: [{ email: 'personal@example.com' }],
    position: [{ email: 'work@example.com', general_email: 'office@example.com' }],
    assistant: [{ email: 'pa@example.com' }], spouse: [{ email: 'spouse@example.com' }],
    bio: { en: 'Keep this' },
  });
  it('renders eligible choices, the selected address, and a read-only effective-email badge', async () => {
    fakeCms([person()]);
    const response = await plugin.fetch(request('/__plugin/admin/contacts'), env());
    const html = await renderedText(response);
    expect(html).toContain('Primary email for eDM');
    expect(html).toContain('<option value="work@example.com" selected>');
    expect(html).toContain('value="pa@example.com"');
    expect(html).not.toContain('spouse@example.com');
    expect(html).toContain('>eDM</span>');
    const readOnly = await plugin.fetch(request('/__plugin/admin/contacts', { headers: { 'x-cms-user': JSON.stringify({ role: 'viewer', permissions: ['contacts:read'], pii_reveal: true }) } }), env());
    const readHtml = await renderedText(readOnly);
    expect(readHtml).toContain('work@example.com');
    expect(readHtml).not.toContain('name="primary_email"');
  });
  it('saves a case-insensitive eligible selection as a partial update, and can clear it', async () => {
    const { puts } = fakeCms([person()]);
    for (const value of ['PA@EXAMPLE.COM', '']) {
      const result = await plugin.fetch(request('/__plugin/admin/contacts/21/primary-email', { method: 'POST', body: new URLSearchParams({ primary_email: value, q: 'Pat' }) }), env());
      expect(result.status).toBe(303);
      expect(result.headers.get('location')).toContain('q=Pat');
    }
    expect(puts.map(put => put.body)).toEqual([{ lect: { primary_email: 'pa@example.com' } }, { lect: { primary_email: '' } }]);
  });
  it('rejects foreign addresses and viewers without update permission', async () => {
    const { puts } = fakeCms([person()]);
    const invalid = await plugin.fetch(request('/__plugin/admin/contacts/21/primary-email', { method: 'POST', body: new URLSearchParams({ primary_email: 'spouse@example.com' }) }), env());
    expect(invalid.status).toBe(400);
    const denied = await plugin.fetch(request('/__plugin/admin/contacts/21/primary-email', { method: 'POST', headers: { 'x-cms-user': JSON.stringify({ role: 'viewer', permissions: ['contacts:read'] }) }, body: new URLSearchParams({ primary_email: '' }) }), env());
    expect(denied.status).toBe(403);
    expect(puts).toHaveLength(0);
  });
});
