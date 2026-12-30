import { adminView } from '@lionrockjs/worker-cms-plugin';
import { contactDisplayName, contactEmails, isHidden, items, pointer, type CmsClient } from './cms';
import { MIN_PHONE_DIGITS } from './contact-duplicates';
import { primaryEdmEmail } from './contact-email';
import { sensitivePaths } from './contact-search';
import { qualityEmail, qualityStatus, readEmailQuality, type QualityKeyEnv } from './email-quality-records';
import { ADMIN_BASE, listParams } from './contacts';
import manifest from './manifest.json';
import type { ContactsAccess } from './permissions';

const groupNames: Record<string, string> = {
  position: 'Positions',
  email: 'Email addresses',
  phone: 'Phone numbers',
  social_media: 'Social media',
  home: 'Home addresses',
  other_address: 'Other addresses',
  spouse: 'Spouse',
  assistant: 'Assistants',
  nickname: 'Nicknames',
  event_history: 'Event history',
};

const fieldLabels: Record<string, string> = {
  prefer_language: 'Preferred language',
  optout_email: 'Email opt-out',
  optout_mobile: 'Mobile opt-out',
  primary_email: 'Primary eDM email',
  direct_phone_ext: 'Direct phone extension',
  group_rsvp: 'Group RSVP',
};

const emailKeys = ['email', 'general_email', 'primary_email'];
/** Mobile numbers, the only ones WhatsApp can reach (a contact's own list also holds them). */
const whatsAppPaths = ['phone[*].phone', 'spouse[*].phone', 'spouse[*].mobile', 'assistant[*].mobile'];

const cardKeys = ['attachment', 'attachment2'];

function fieldValues(value: unknown): string[] {
  const entries = value && typeof value === 'object' ? Object.values(value) : [value];
  return [...new Set(entries.flatMap(entry => {
    if (typeof entry !== 'string' && typeof entry !== 'number' && typeof entry !== 'boolean') return [];
    const value = String(entry).trim();
    return value ? [value] : [];
  }))];
}

function profileFields(lect: Record<string, unknown>, definitions: string[], canRevealPii: boolean, badges: (email: string) => string[], prefix = '') {
  return definitions.flatMap(definition => {
    const [key] = definition.replace(/^[@*]/, '').split(':');
    const isPointer = definition.startsWith('*');
    const isFile = definition.endsWith(':file');
    const values = fieldValues(isPointer ? pointer(lect, key) : lect[key]);
    if (!values.length) return [];
    const visibleValues = !canRevealPii && (isFile || sensitivePaths.has(prefix + key)) ? [values.find(isHidden) ?? '***'] : values;
    const title = key.replaceAll('_', ' ').replace(/\b(?:id|rsvp|url)\b/g, acronym => acronym.toUpperCase());
    const label = fieldLabels[key] ?? (isPointer ? `${title[0].toUpperCase()}${title.slice(1)} ID` : title[0].toUpperCase() + title.slice(1));
    const links = isFile ? (canRevealPii ? values.map(fileLink) : [])
      : key === 'website' || key === 'url' ? values.map(value => ({ href: websiteUrl(value), name: value })) : [];
    return [{
      label, values: visibleValues, links,
      badges: emailKeys.includes(key) && canRevealPii ? badges(values[0]).filter(badge => badge !== 'eDM' || (key !== 'primary_email' && !prefix.startsWith('spouse'))) : [],
      whatsApp: whatsAppPaths.includes(prefix + key) ? whatsAppUrl(values[0]) : '',
      isDate: key === 'date' || key === 'birthday', isDateTime: key === 'updated_at',
    }];
  });
}

function cardUrl(value: string): string {
  if (value.includes('\\') || /[\u0000-\u001f\u007f]/.test(value)) return '';
  if (value.startsWith('/') && !value.startsWith('//')) return value;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : '';
  } catch {
    return '';
  }
}

/** People type addresses without https://; anything that is not a plain web address stays text. */
function websiteUrl(value: string): string {
  const href = cardUrl(/^https?:\/\//i.test(value) ? value : `https://${value}`);
  return href && new URL(href).hostname.includes('.') ? href : '';
}

function whatsAppUrl(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  return digits.length >= MIN_PHONE_DIGITS ? `https://wa.me/${digits}` : '';
}

/** The events plugin stores `<guest list>/<guest>` when it archives an event. */
function guestField(row: Record<string, unknown>) {
  const [, list, guest] = /^(\d+)\/(\d+)$/.exec(String(row._guest ?? '')) ?? [];
  return guest ? [{ label: 'Guest record', values: [], links: [{ href: `/admin/plugins/events/rsvp/${list}/guests/${guest}`, name: 'Open guest' }] }] : [];
}

/** Uploads are stored as <uuid>-<original name>. */
function fileLink(value: string) {
  const path = value.split(/[?#]/)[0];
  return {
    href: cardUrl(value),
    name: path.split('/').pop()!.replace(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-(?=.)/i, '') || value,
    isDocument: /\.(?:pdf|docx?)$/i.test(path),
  };
}

export async function contactProfile(
  cms: CmsClient,
  env: QualityKeyEnv,
  views: Fetcher,
  id: number,
  url: URL,
  access: ContactsAccess,
  jsonOnly: boolean,
): Promise<Response> {
  if (!Number.isSafeInteger(id)) return new Response('not found', { status: 404 });
  const { pages } = await cms.list('contact', { ids: [id], includeTags: true, limit: 1, count: false });
  const page = pages.find(page => page.id === id && page.page_type === 'contact');
  if (!page) return new Response('not found', { status: 404 });

  const { lect } = page;
  const name = contactDisplayName(page);
  const qualities = access.canRevealPii && env.EMAIL_QUALITY_KEY ? await readEmailQuality(cms, env, contactEmails(lect)) : new Map();
  const edmEmail = qualityEmail(primaryEdmEmail(lect));
  const badges = (email: string): string[] => {
    const quality = qualities.get(qualityEmail(email));
    return [...(edmEmail && qualityEmail(email) === edmEmail ? ['eDM'] : []), ...(quality ? [qualityStatus(quality.lect)] : [])];
  };
  const fieldDefinitions = [];
  const groups = [];
  for (const definition of manifest.contentTypes.blueprint.contact) {
    if (typeof definition === 'string') {
      if (!cardKeys.some(key => definition.startsWith(`@${key}:`))) fieldDefinitions.push(definition);
      continue;
    }
    for (const [key, rowFields] of Object.entries(definition)) {
      const rows = items(lect, key)
        .filter(row => row && typeof row === 'object')
        .map(row => [
          ...profileFields(row, key === 'spouse' ? [...rowFields, '@mobile'] : rowFields, access.canRevealPii, badges, `${key}[*].`),
          ...(key === 'event_history' ? guestField(row) : []),
        ])
        .filter(row => row.length);
      if (rows.length) groups.push({ label: groupNames[key] ?? key, rows });
    }
  }
  const fields = profileFields(lect, fieldDefinitions, access.canRevealPii, badges);
  if (fields.length) groups.splice(groups[0]?.label === groupNames.position ? 1 : 0, 0, { label: 'Contact details', rows: [fields] });

  const tagsByTaxonomy = new Map<string, string[]>();
  for (const tag of page.tags ?? []) {
    const names = tagsByTaxonomy.get(tag.taxonomy) ?? [];
    names.push(tag.name);
    tagsByTaxonomy.set(tag.taxonomy, names);
  }
  const tagGroups = [...tagsByTaxonomy].map(([label, tags]) => ({ label, tags }));
  const cards = (access.canRevealPii ? cardKeys : []).flatMap(key => fieldValues(lect[key]).flatMap(value => {
    const card = fileLink(value);
    return card.href ? [card] : [];
  }));

  const params = listParams(url.searchParams);
  const offset = url.searchParams.get('offset');
  if (offset) params.set('offset', offset);
  const query = params.size ? `?${params}` : '';
  const backHref = `${ADMIN_BASE}/contacts${query}`;
  const profileHref = `${ADMIN_BASE}/contacts/${id}${query}`;

  return adminView(views, `View contact · ${name}`, 'contact-profile', {
    name, groups, tagGroups, cards, backHref,
    dateOptions: { dateStyle: 'medium', timeZone: 'UTC' },
    editHref: access.canUpdate ? `/admin/pages/${id}/edit?return_to=${encodeURIComponent(profileHref)}` : '',
  }, jsonOnly);
}
