import { readEmailQuality, qualityEmail, qualityStatus, type QualityKeyEnv } from './email-quality-records';
import { duplicateContacts } from './contact-duplicates';
import { contactEmailOptions, hiddenDetails, isMaskedEmail } from './contact-email';
import { SEARCH_FIELDS, SORTS, searchContacts } from './contact-search';
import manifest from './manifest.json';
// ============================================================
// Contacts admin: list + search, bulk delete, duplicate check and
// the typeahead JSON other plugin admins consume (the legacy HX equivalent).
// Contacts open in a read-only profile. Authoring uses the CMS page editor.
//
// Ported from the legacy controller/admin/Contact.mjs list/search surface.
// CSV import/export is handled by the generic import-export plugin. Search
// rides the Plugin API's advanced search (see contact-search.ts), so it
// covers names, emails, organizations and phone digits without a bespoke
// index.
// ============================================================

import { CmsClient, PLUGIN_ID, attr, contactRow, isHidden, items, localized, organizationDisplayName } from './cms';
import type { ContactsAccess } from './permissions';
import { adminView, parseCmsUser } from '@lionrockjs/worker-cms-plugin';

export const ADMIN_BASE = `/admin/plugins/${PLUGIN_ID}`;
const LIST_LIMIT = 200;

/** The list's search, filter and sort parameters, without anything unknown. */
export function listParams(source: { get(key: string): unknown }): URLSearchParams {
  const params = new URLSearchParams();
  const value = (key: string) => String(source.get(key) ?? '').trim();
  if (value('q')) params.set('q', value('q'));
  if (Object.hasOwn(SEARCH_FIELDS, value('field'))) params.set('field', value('field'));
  if (/^[1-9]\d*$/.test(value('tag'))) params.set('tag', value('tag'));
  if (Object.hasOwn(SORTS, value('sort'))) {
    params.set('sort', value('sort'));
    params.set('order', value('order') === 'desc' ? 'desc' : 'asc');
  }
  return params;
}

/** Contact tags grouped by taxonomy. Empty when the CMS cannot list tags yet. */
async function tagChoices(cms: CmsClient, selected: string) {
  const { taxonomies, tags = [] } = await cms.request<{
    taxonomies: Array<{ name: string; slug: string }>;
    tags?: Array<{ id: number; name: string; taxonomy_slug: string }>;
  }>('GET', `/content-meta?types=contact&tags=${manifest.contentTypes.taxonomyLists.contact.join(',')}`);
  return taxonomies.map(({ name, slug }) => ({
    label: name,
    tags: tags.filter(tag => tag.taxonomy_slug === slug).map(tag => ({ id: tag.id, name: tag.name, selected: String(tag.id) === selected })),
  })).filter(group => group.tags.length);
}

export async function contactsIndex(cms: CmsClient, env: QualityKeyEnv, views: Fetcher, url: URL, access: ContactsAccess, jsonOnly = false): Promise<Response> {
  const filters = listParams(url.searchParams);
  const { q = '', field = '', tag = '', sort = '', order = '' } = Object.fromEntries(filters);
  const flash = (url.searchParams.get('flash') ?? '').trim();
  // Search pages are whole multiples of the limit.
  const offset = Math.floor(Math.max(0, Number.parseInt(url.searchParams.get('offset') ?? '0', 10) || 0) / LIST_LIMIT) * LIST_LIMIT;
  const [{ pages, total }, tagGroups] = await Promise.all([
    searchContacts(cms, { q, field, tag, sort, order, limit: LIST_LIMIT, offset }, access.canRevealPii),
    tagChoices(cms, tag),
  ]);
  const rows = pages.map((page) => contactRow(page));
  if (access.canRevealPii) {
    const qualities = await readEmailQuality(cms, env, rows.flatMap(row => row.emails));
    for (const row of rows) {
      const quality = qualities.get(qualityEmail(row.email));
      if (quality) row.emailStatus = qualityStatus(quality.lect);
    }
  } else {
    for (const [index, row] of rows.entries()) {
      const hidden = hiddenDetails(pages[index].lect);
      row.email = hidden.email || (row.email ? '***' : '');
      row.phone ||= hidden.phone;
      row.emails = [];
      row.primaryEmail = '';
      row.primaryEmailOptions = [];
      row.primaryEmailAction = '';
      row.emailStatus = '';
    }
  }

  const params = (extra: Record<string, string>): string => {
    const search = new URLSearchParams(filters);
    for (const [key, value] of Object.entries(extra)) search.set(key, value);
    const encoded = search.toString();
    return encoded ? `?${encoded}` : '';
  };

  const sortLink = (key: string) => ({
    href: `${ADMIN_BASE}/contacts${params({ sort: key, order: sort === key && order === 'asc' ? 'desc' : 'asc' })}`,
    arrow: sort !== key ? '' : order === 'asc' ? '↑' : '↓',
    direction: sort !== key ? 'none' : order === 'asc' ? 'ascending' : 'descending',
  });
  const advanced = new URLSearchParams({ ...(q ? { search1: q } : {}), ...(tag ? { tags1: tag } : {}) });

  return adminView(views, 'Contacts', 'contacts', {
    q,
    flash,
    filters: [...filters].map(([name, value]) => ({ name, value })),
    isFiltered: Boolean(q || tag),
    sort: sort ? { key: sort, order } : null,
    sortName: sortLink('name'),
    sortCompany: sortLink('company'),
    fields: Object.entries(SEARCH_FIELDS).map(([value, { label }]) => ({ value, label, selected: value === field })),
    tagGroups,
    canCreate: access.canCreate,
    canSetPrimaryEmail: access.canUpdate && access.canRevealPii,
    canDelete: access.canDelete,
    rows: rows.map(row => ({
      ...row,
      viewHref: `${ADMIN_BASE}/contacts/${row.id}${params(offset ? { offset: String(offset) } : {})}`,
    })),
    total,
    count: rows.length,
    offset,
    hasPrev: offset > 0,
    hasNext: offset + rows.length < total,
    prevHref: `${ADMIN_BASE}/contacts${params({ offset: String(Math.max(0, offset - LIST_LIMIT)) })}`,
    nextHref: `${ADMIN_BASE}/contacts${params({ offset: String(offset + LIST_LIMIT) })}`,
    searchAction: `${ADMIN_BASE}/contacts`,
    bulkDeleteAction: `${ADMIN_BASE}/contacts/bulk-delete`,
    createHref: `/admin/pages/new?page_type=contact`,
    advancedSearchHref: `/admin/advanced-search/contact${advanced.size ? `?${advanced}` : ''}`,
  }, jsonOnly);
}

// ── Bulk delete ────────────────────────────────────────────────────────────────

/**
 * POST bulk-delete: `ids` (repeated) from the list's checkboxes, plus the
 * list's filters so the redirect lands back on the same search. The host's batch
 * endpoint scopes deletes to this plugin's page types and soft-deletes to
 * trash, so no page_type re-check is needed here.
 */
export async function bulkDeleteContacts(request: Request, cms: CmsClient): Promise<Response> {
  const form = await request.formData();
  const ids = [...new Set(form.getAll('ids').map((value) => Number(value)))]
    .filter((id) => Number.isInteger(id) && id > 0);
  const back = (flash: string): Response => {
    const search = listParams(form);
    search.set('flash', flash);
    return redirect(`${ADMIN_BASE}/contacts?${search.toString()}`);
  };
  if (!ids.length) return back('No contacts selected');
  await cms.batchRemove(ids);
  return back(`Deleted ${ids.length} contact${ids.length === 1 ? '' : 's'}`);
}

// ── Duplicate check ────────────────────────────────────────────────────────────

/**
 * `GET check-duplicate.json?email=&name=` — matches by any of the contact's
 * emails first, then by display name (legacy check_duplicate semantics).
 */
export async function checkDuplicate(cms: CmsClient, url: URL, canRevealPii: boolean): Promise<Response> {
  const email = (url.searchParams.get('email') ?? '').trim().toLowerCase();
  const name = (url.searchParams.get('name') ?? '').trim().toLowerCase();
  if (email && !canRevealPii) return new Response('Email lookup requires permission to reveal personal data.', { status: 403 });
  const phone = (url.searchParams.get('phone') ?? '').trim();
  if (isMaskedEmail(email)) return new Response('A masked email cannot be searched.', { status: 400 });
  if (!email && !name && !phone) return Response.json({ duplicates: [] });

  const exclude = Number(url.searchParams.get('exclude'));
  const matches = (await duplicateContacts(cms, email, name, phone, canRevealPii)).filter((page) => page.id !== exclude);
  return Response.json({
    duplicates: matches.slice(0, 9).map((page) => {
      const row = contactRow(page);
      return {
        id: row.id,
        name: row.name,
        email: canRevealPii ? row.email : '',
        phone: canRevealPii ? row.phone : '',
        organization: row.organization,
      };
    }),
  });
}

// ── Typeahead JSON (legacy HX contacts-search equivalent) ──────────────────────

/**
 * `GET search.json?q=` — consumed cross-plugin from the browser (same-origin
 * admin proxy), e.g. by the events plugin's add-from-contacts page.
 */
export async function searchJson(cms: CmsClient, url: URL, canRevealPii: boolean): Promise<Response> {
  const q = (url.searchParams.get('q') ?? '').trim();
  if (!q) return Response.json({ contacts: [] });
  const { pages } = await searchContacts(cms, { q, limit: 20 }, canRevealPii);
  return Response.json({
    contacts: pages.map((page) => {
      const row = contactRow(page);
      return { id: row.id, name: row.name, email: canRevealPii ? row.email : '', organization: row.organization, title: row.title };
    }),
  });
}

// ── Contact editor suggestions ─────────────────────────────────────────────────

/**
 * `GET suggest.json?field=&q=&lang=` — company, client and source values already
 * in use, for the contact editor. Companies and clients need two characters;
 * sources are few, so the ones on recent contacts are listed without a search.
 */
export async function suggestJson(cms: CmsClient, url: URL): Promise<Response> {
  const field = url.searchParams.get('field') ?? '';
  const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
  const lang = url.searchParams.get('lang') || 'en';
  if (!['organization_name', 'client', 'source'].includes(field)) return new Response('unknown field', { status: 400 });
  if (field !== 'source' && q.length < 2) return Response.json({ values: [] });

  const [contacts, organizations] = await Promise.all([
    cms.list('contact', { q: q || undefined, limit: 100, count: false }),
    field === 'organization_name' ? cms.list('organization', { q, limit: 20, count: false }) : { pages: [] },
  ]);
  const found = new Map<string, string>();
  for (const raw of [
    ...organizations.pages.map((page) => organizationDisplayName(page, lang)),
    ...contacts.pages.flatMap(({ lect }) => field === 'source'
      ? [attr(lect, 'source')]
      : items(lect, 'position').map((position) => localized(position, field, lang))),
  ]) {
    const value = raw.trim();
    const key = value.toLowerCase();
    if (value && !isHidden(value) && key.includes(q) && !found.has(key)) found.set(key, value);
  }
  return Response.json({ values: [...found.values()].sort((a, b) => a.localeCompare(b)).slice(0, 50) });
}

// ── Shared ─────────────────────────────────────────────────────────────────────

function redirect(location: string): Response {
  return new Response(null, { status: 303, headers: { Location: location } });
}

/** Change just the preferred eDM address; reject values no longer on this contact. */
export async function setPrimaryEmail(request: Request, cms: CmsClient, id: number): Promise<Response> {
  const form = await request.formData();
  const page = await cms.get(id);
  if (page.page_type !== 'contact') return new Response('not found', { status: 404 });
  const selected = String(form.get('primary_email') ?? '').trim();
  if (isMaskedEmail(selected)) return new Response('A masked email cannot be selected.', { status: 400 });
  if (isMaskedEmail(page.lect.primary_email)) return new Response('The primary email is hidden.', { status: 403 });
  const option = contactEmailOptions(page.lect).find(option => option.email.toLowerCase() === selected.toLowerCase());
  if (selected && !option) return new Response('Select an email currently belonging to this contact.', { status: 400 });
  await cms.request('PUT', `/pages/${id}`, { body: { lect: { primary_email: option?.email ?? '' } }, actingUserId: parseCmsUser(request.headers.get('x-cms-user')).id });
  const params = listParams(form);
  params.set('flash', 'Primary eDM email updated');
  return redirect(`${ADMIN_BASE}/contacts?${params}`);
}
