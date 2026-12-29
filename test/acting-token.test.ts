import { afterEach, expect, it, vi } from 'vitest';
import { actingToken, CmsClient } from '../src/cms';
import { searchContacts, sensitivePaths } from '../src/contact-search';

const SIGNED_IN = JSON.stringify({ id: 7, role: 'editor', acting_token: 'v1.7.9.1900000000.mac' });
const request = (user?: string) => new Request('https://plugin.test/__plugin/admin', { headers: user === undefined ? {} : { 'x-cms-user': user } });
const calls: Array<{ url: string; init: RequestInit; headers: Headers }> = [];
const stub = (body: unknown = { pages: [], total: 0, sealed: false }) => {
  calls.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init, headers: new Headers(init.headers) });
    return Response.json(body);
  }));
};
afterEach(() => vi.unstubAllGlobals());

it('reads the signed token only from a well-formed user header', () => {
  expect(actingToken(request(SIGNED_IN))).toBe('v1.7.9.1900000000.mac');
  for (const user of [undefined, '', 'null', '{', '{"acting_token":5}', '{"id":7}']) expect(actingToken(request(user))).toBeNull();
});

const env = { CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'secret' };

it('proves the user to the CMS on every call, and never follows a redirect', async () => {
  stub();
  await new CmsClient(env, 'token').list('contact');
  await new CmsClient(env).list('contact');
  expect(calls.map((call) => call.headers.get('x-acting-user-token'))).toEqual(['token', null]);
  for (const call of calls) {
    expect(call.init.redirect).toBe('manual');
    expect(call.headers.get('x-plugin-secret')).toBeNull();
    expect(call.headers.get('x-cms-signature')).toMatch(/^v1=/);
  }
});

it('leaves the labelled fields out for someone who may not see them', async () => {
  stub();
  const paths = async (field: string, canReveal: boolean) => {
    await searchContacts(new CmsClient(env), { q: 'jane', field, limit: 20 }, canReveal);
    return (JSON.parse(String(calls.at(-1)!.init.body)) as { criteria: Array<{ path: string }> }).criteria.map((entry) => entry.path);
  };
  for (const field of ['contact', 'spouse', 'assistant']) {
    expect((await paths(field, false)).filter((path) => sensitivePaths.has(path)), field).toEqual([]);
    expect((await paths(field, true)).some((path) => sensitivePaths.has(path)), field).toBe(true);
  }
});
