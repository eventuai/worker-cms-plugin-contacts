// ============================================================
// Contact-quality report — ported from the legacy controller/admin/Report.mjs
// tier analysis. A contact's reachability tier counts its DIRECT contact
// methods (any phone, any direct email, any social media):
//   tier 1 = all three  ·  tier 2 = two  ·  tier 3 = one
//   tier 4 = only company-level contact (general phone/email/fax on a position)
//   tier 5 = no way to reach them
// It also lists direct emails and phones shared by several contacts, the most
// common companies and industries, and the contact types in tiers 4 and 5.
//
// The legacy user-usage report is NOT ported: it read the host's audit tables
// directly, which the Plugin API deliberately doesn't expose to plugins.
// ============================================================

import { CmsClient, contactRow, isHidden, items, organizationNameKey } from './cms';
import { MIN_PHONE_DIGITS } from './contact-duplicates';
import { ADMIN_BASE } from './contacts';
import { adminView } from '@lionrockjs/worker-cms-plugin';

const SCAN_LIMIT = 500;
/** Workers open at most six connections at once; one by one, 15,000 contacts outlast the CMS's 15 seconds. */
const SCAN_PARALLEL = 6;
const SAMPLES_PER_TIER = 8;
const MAX_DUPLICATES = 50;
const CONTACTS_PER_DUPLICATE = 10;
const TOP_COUNT = 20;

const TIER_LABELS: Record<number, string> = {
  1: 'Phone + email + social media',
  2: 'Two direct contact methods',
  3: 'One direct contact method',
  4: 'Company-level contact only',
  5: 'No contact method',
};

interface SharedAddress { value: string; count: number; contacts: Array<{ name: string; href: string }> }
interface Tally { name: string; count: number; href: string }

function share(addresses: Map<string, SharedAddress>, values: string[], contact: { name: string; href: string }): void {
  // One contact repeating its own address is not a duplicate.
  for (const value of new Set(values)) {
    const entry = addresses.get(value) ?? { value, count: 0, contacts: [] };
    entry.count += 1;
    if (entry.contacts.length < CONTACTS_PER_DUPLICATE) entry.contacts.push(contact);
    addresses.set(value, entry);
  }
}

function tally(tallies: Map<string, Tally>, key: string, name: string, href: string): void {
  const entry = tallies.get(key) ?? { name, count: 0, href };
  entry.count += 1;
  tallies.set(key, entry);
}

const byCount = <T extends { count: number }>(map: Map<string, T>): T[] => [...map.values()].sort((a, b) => b.count - a.count);
const duplicates = (addresses: Map<string, SharedAddress>) => byCount(addresses).filter(({ count }) => count > 1).slice(0, MAX_DUPLICATES)
  .map(entry => ({ ...entry, more: entry.count - entry.contacts.length }));

/** A person's own and related addresses; company-wide ones are shared by design. */
function directEmails(lect: Record<string, unknown>): string[] {
  return ['email', 'position', 'assistant', 'spouse'].flatMap(key => items(lect, key))
    .map(row => String(row.email ?? '').trim().toLowerCase())
    .filter(email => email.includes('@'));
}

function directPhones(lect: Record<string, unknown>): string[] {
  return [
    ...items(lect, 'phone').map(row => row.phone),
    ...items(lect, 'position').map(row => row.direct_phone),
    ...items(lect, 'assistant').flatMap(row => [row.mobile, row.work_phone]),
    ...items(lect, 'spouse').flatMap(row => [row.phone, row.mobile]),
  ].map(value => String(value ?? '').replace(/\D/g, '')).filter(digits => digits.length >= MIN_PHONE_DIGITS);
}

export async function contactQualityReport(cms: CmsClient, views: Fetcher, canRevealPii: boolean, jsonOnly = false): Promise<Response> {
  const counts: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  const samples: Record<number, Array<{ name: string; organization: string; editHref: string }>> = { 1: [], 2: [], 3: [], 4: [], 5: [] };
  const emails = new Map<string, SharedAddress>();
  const phones = new Map<string, SharedAddress>();
  const organizations = new Map<string, Tally>();
  const industries = new Map<string, Tally>();
  const types: Record<number, Map<string, Tally>> = { 4: new Map(), 5: new Map() };
  const untyped: Record<number, number> = { 4: 0, 5: 0 };
  const listHref = (query: Record<string, string>) => `${ADMIN_BASE}/contacts?${new URLSearchParams(query)}`;
  let total = 0;

  const scan = (offset: number) => cms.list('contact', { limit: SCAN_LIMIT, offset, includeTags: true, count: offset === 0 });
  const first = await scan(0);
  for (let offset = 0; offset === 0 || offset < first.total;) {
    const batch = offset === 0 ? [first] : await Promise.all(
      Array.from({ length: SCAN_PARALLEL }, (_, i) => offset + i * SCAN_LIMIT).filter(start => start < first.total).map(scan));
    for (const page of batch.flatMap(({ pages }) => pages)) {
      const row = contactRow(page);
      const tier = contactTier(page.lect);
      counts[tier] += 1;
      if (samples[tier].length < SAMPLES_PER_TIER) samples[tier].push({ name: row.name, organization: row.organization, editHref: row.editHref });

      if (canRevealPii) {
        const contact = { name: row.name, href: `${ADMIN_BASE}/contacts/${page.id}` };
        share(emails, directEmails(page.lect), contact);
        share(phones, directPhones(page.lect), contact);
      }
      const organization = row.organization.trim();
      if (organization && !isHidden(organization)) tally(organizations, organizationNameKey(organization) || organization, organization, listHref({ q: organization, field: 'work' }));

      const tags = page.tags ?? [];
      for (const tag of tags) if (tag.taxonomy_slug === 'industry') tally(industries, String(tag.id), tag.name, listHref({ tag: String(tag.id) }));
      if (tier >= 4) {
        const typeTags = tags.filter(tag => tag.taxonomy_slug === 'contact-type');
        for (const tag of typeTags) tally(types[tier], String(tag.id), tag.name, listHref({ tag: String(tag.id) }));
        if (!typeTags.length) untyped[tier] += 1;
      }
    }
    total += batch.reduce((sum, { pages }) => sum + pages.length, 0);
    offset += batch.length * SCAN_LIMIT;
  }

  const percentOf = (count: number, all: number) => all ? Math.round((count / all) * 100) : 0;
  const quality = [
    { label: 'High', count: counts[1] + counts[2] },
    { label: 'Medium', count: counts[3] },
    { label: 'Low', count: counts[4] + counts[5] },
  ];
  return adminView(views, 'Reports — contact quality', 'reports', {
    backHref: `${ADMIN_BASE}/contacts`,
    total,
    quality: quality.map(entry => ({ ...entry, percent: percentOf(entry.count, total) })),
    tiers: [1, 2, 3, 4, 5].map((tier) => ({
      tier,
      label: TIER_LABELS[tier],
      count: counts[tier],
      percent: percentOf(counts[tier], total),
      samples: samples[tier],
      hasSamples: samples[tier].length > 0,
      types: tier >= 4 && counts[tier] ? [
        ...byCount(types[tier]),
        ...(untyped[tier] ? [{ name: 'No contact type', count: untyped[tier], href: '' }] : []),
      ].map(entry => ({ ...entry, percent: percentOf(entry.count, counts[tier]) })) : [],
    })),
    tops: [
      { label: 'Top organizations', rows: byCount(organizations).slice(0, TOP_COUNT) },
      { label: 'Top industries', rows: byCount(industries).slice(0, TOP_COUNT) },
    ],
    canRevealPii,
    shared: [
      { label: 'Emails on more than one contact', rows: duplicates(emails) },
      { label: 'Phones on more than one contact', rows: duplicates(phones) },
    ],
  }, jsonOnly);
}

/** Direct-method tier per the legacy analyzeContactTier rules. */
export function contactTier(lect: Record<string, unknown>): 1 | 2 | 3 | 4 | 5 {
  const has = (value: unknown): boolean => Boolean(String(value ?? '').trim());

  let hasPhone = items(lect, 'phone').some((entry) => has(entry.phone));
  let hasEmail = items(lect, 'email').some((entry) => has(entry.email));
  let hasGeneralOnly = false;
  for (const position of items(lect, 'position')) {
    if (has(position.direct_phone)) hasPhone = true;
    if (has(position.email)) hasEmail = true;
    if (has(position.general_phone) || has(position.general_email) || has(position.fax)) hasGeneralOnly = true;
  }
  for (const assistant of items(lect, 'assistant')) {
    if (has(assistant.mobile) || has(assistant.work_phone)) hasPhone = true;
    if (has(assistant.email)) hasEmail = true;
  }
  for (const spouse of items(lect, 'spouse')) {
    if (has(spouse.phone)) hasPhone = true;
    if (has(spouse.email)) hasEmail = true;
  }
  for (const home of items(lect, 'home')) {
    if (has(home.phone)) hasPhone = true;
  }
  const hasSocial = items(lect, 'social_media').some((entry) => has(entry.url));

  const methods = [hasPhone, hasEmail, hasSocial].filter(Boolean).length;
  if (methods === 3) return 1;
  if (methods === 2) return 2;
  if (methods === 1) return 3;
  if (hasGeneralOnly) return 4;
  return 5;
}
