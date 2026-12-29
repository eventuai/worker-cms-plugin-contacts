import { signedCmsFetch } from '@lionrockjs/worker-cms-plugin';
import { primaryEdmEmail, contactEmailOptions, isMaskedEmail } from './contact-email';
// ============================================================
// Contacts Suite CMS bridge.
//
// Shared Plugin API client/types and neutral lect readers live in
// @lionrockjs/worker-cms-plugin; this file adds the contact-specific
// flatteners the admin list, dedupe and typeahead flows share.
// ============================================================

import {
  CmsClient as BaseCmsClient,
  CmsApiError,
  CmsNotConfiguredError,
  attr,
  items,
  pointer,
  type CmsClientEnv,
  type CmsPage,
  type CmsPageInput,
} from '@lionrockjs/worker-cms-plugin';
import {
  withCredits,
  type CmsCreditMethods,
} from '@lionrockjs/worker-cms-plugin-decorator-credits';

/** Manifest id — must equal MANIFEST.id and the CMS-registered plugin id. */
export const PLUGIN_ID = 'contacts';

export {
  CmsApiError,
  CmsNotConfiguredError,
  attr,
  items,
  pointer,
  type CmsClientEnv,
  type CmsPage,
  type CmsPageInput,
};

/** A field's text in `language`, else in the first language that is filled in: new pages hold an empty default. */
export function localized(lect: Record<string, unknown>, key: string, language = 'en'): string {
  const value = lect[key] ?? '';
  if (typeof value !== 'object' || Array.isArray(value)) return String(value);
  const texts = value as Record<string, unknown>;
  return String([texts[language], ...Object.values(texts)].find(text => String(text ?? '').trim()) ?? '');
}

/** The host-signed `acting_token` of the user behind an admin request, or null. */
export function actingToken(request: Request): string | null {
  try {
    const user = JSON.parse(request.headers.get('x-cms-user') ?? '') as { acting_token?: unknown } | null;
    return typeof user?.acting_token === 'string' && user.acting_token ? user.acting_token : null;
  } catch {
    return null;
  }
}

/** A name, address or number the CMS masked: `***` or `co***n@ou***k.com`. */
export const isHidden = (value: unknown): boolean => typeof value === 'string' && value.includes('***');

/** The CMS masked a record of someone who may see it: the plugin itself is not approved. */
export class HiddenRecordsError extends Error {
  constructor() { super('The CMS hides names and contact details from this plugin. Ask an administrator to approve “See real names and contact details” for contact, organization and email_quality under Plugins → Contacts → Page types.'); }
}

export class CmsClient extends BaseCmsClient {
  declare credits: CmsCreditMethods['credits'];
  declare creditQuote: CmsCreditMethods['creditQuote'];
  declare chargeCredits: CmsCreditMethods['chargeCredits'];
  declare refundCredits: CmsCreditMethods['refundCredits'];
  declare reportCreditUsage: CmsCreditMethods['reportCreditUsage'];

  /** `actingToken` is the host's signed proof of the signed-in user. The CMS
   * lets a search match fields labelled as PII only when it names one who may see them.
   * `canRevealPii` says whether they may: someone who may not is sent partial
   * masks, enough to tell people apart, and for someone who may a masked record
   * is an error, because comparing or saving masks makes duplicates. */
  constructor(env: CmsClientEnv, actingToken?: string | null, canRevealPii?: boolean) {
    super({
      cmsUrl: env.CMS_URL,
      pluginSecret: env.PLUGIN_SECRET,
      pluginId: PLUGIN_ID,
      // Every call carries the plugin secret, so a redirect is never followed.
      fetcher: async (input, init) => {
        const response = await signedCmsFetch(env.PLUGIN_SECRET, input, {
          ...init, redirect: 'manual',
          headers: {
            ...init?.headers as Record<string, string>,
            ...(actingToken ? { 'x-acting-user-token': actingToken } : {}),
            ...(canRevealPii === false ? { 'x-mask-style': 'partial' } : {}),
          },
        });
        // No real slug holds asterisks, so this marks a masked record whatever its fields.
        if (canRevealPii && response.ok && (await response.clone().text()).includes('"slug":"***"')) throw new HiddenRecordsError();
        return response;
      },
    });
    return withCredits(this);
  }

  /** Bulk partial-lect update through `PATCH /__cms/pages/batch` (≤ 100 per
   *  call). The host merges, versions and commits the chunk atomically. */
  async batchUpdate(inputs: Array<{ id: number; lect: Record<string, unknown> }>): Promise<void> {
    if (!inputs.length) return;
    const result = await this.request<{ errors: Array<{ index: number; error: string }> }>(
      'PATCH',
      '/pages/batch',
      { body: { pages: inputs } },
    );
    if (result.errors.length) {
      const first = result.errors[0];
      throw new CmsApiError(400, first.error, 'PATCH', `/pages/batch[${first.index}]`);
    }
  }
}

/** Audit and duplicate inventory, including assistant/spouse addresses. Never use for eDM eligibility. */
export function contactEmails(lect: Record<string, unknown>): string[] {
  const found = new Set<string>();
  for (const entry of items(lect, 'email')) {
    const email = String(entry.email ?? '').trim().toLowerCase();
    if (email && !isMaskedEmail(email)) found.add(email);
  }
  for (const position of items(lect, 'position')) {
    for (const key of ['email', 'general_email']) {
      const email = String(position[key] ?? '').trim().toLowerCase();
      if (email && !isMaskedEmail(email)) found.add(email);
    }
  }
  for (const key of ['assistant', 'spouse']) {
    for (const entry of items(lect, key)) {
      const email = String(entry.email ?? '').trim().toLowerCase();
      if (email && !isMaskedEmail(email) && email !== 'undefined') found.add(email);
    }
  }
  return [...found];
}

/** Every phone number (digits only) — phone items, positions, home rows. */
export function contactPhones(lect: Record<string, unknown>): string[] {
  const found = new Set<string>();
  const add = (value: unknown): void => {
    const digits = String(value ?? '').replace(/\D/g, '');
    if (digits && !isHidden(value)) found.add(digits);
  };
  for (const entry of items(lect, 'phone')) add(entry.phone);
  for (const position of items(lect, 'position')) {
    add(position.direct_phone);
    add(position.general_phone);
  }
  for (const home of items(lect, 'home')) add(home.phone);
  return [...found];
}

export function contactDisplayName(page: Pick<CmsPage, 'lect' | 'name'>, language = 'en'): string {
  const lect = page.lect;
  return localized(lect, 'full_name', language)
    || [localized(lect, 'first_name', language), localized(lect, 'last_name', language)].filter(Boolean).join(' ')
    || page.name;
}

export interface ContactRow {
  id: number;
  name: string;
  firstName: string;
  lastName: string;
  organization: string;
  title: string;
  email: string;
  emails: string[];
  phone: string;
  region: string;
  source: string;
  emailStatus: string;
  primaryEmail: string;
  primaryEmailOptions: Array<{ email: string; label: string; selected: boolean }>;
  primaryEmailAction: string;
  editHref: string;
}

/** Flat row for the admin list / export / typeahead. */
export function contactRow(page: Pick<CmsPage, 'id' | 'name' | 'lect'>, language = 'en'): ContactRow {
  const lect = page.lect;
  const firstPosition = items(lect, 'position').find((position) =>
    String(position.organization_name ?? '') !== '' || String(position.title ?? '') !== '') ?? {};
  const emails = contactEmails(lect);
  const phones = contactPhones(lect);
  return {
    id: page.id,
    name: contactDisplayName(page, language),
    firstName: localized(lect, 'first_name', language),
    lastName: localized(lect, 'last_name', language),
    organization: localized(firstPosition, 'organization_name', language),
    title: localized(firstPosition, 'title', language),
    email: primaryEdmEmail(lect),
    primaryEmail: isMaskedEmail(lect.primary_email) ? '' : attr(lect, 'primary_email'),
    primaryEmailOptions: contactEmailOptions(lect).map(option => ({ ...option, selected: option.email.toLowerCase() === attr(lect, 'primary_email').trim().toLowerCase() })),
    primaryEmailAction: `/admin/plugins/contacts/contacts/${page.id}/primary-email`,
    emails,
    phone: phones[0] ?? '',
    region: attr(lect, 'region'),
    source: attr(lect, 'source'),
    emailStatus: attr(lect, 'email_status'),
    editHref: `/admin/pages/${page.id}/edit?return_to=${encodeURIComponent(`/admin/plugins/${PLUGIN_ID}/contacts`)}`,
  };
}

/** Case-insensitive name key used for duplicate detection and import matching. */
export function contactNameKey(page: CmsPage): string {
  return contactDisplayName(page).trim().toLowerCase();
}

// ── Organizations ──────────────────────────────────────────────────────────────

/** Name key for matching organizations: case, punctuation and spacing ignored. */
export function organizationNameKey(name: string): string {
  return name
    .toLowerCase()
    .replaceAll('&', ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function organizationDisplayName(page: CmsPage, language = 'en'): string {
  return localized(page.lect, 'name', language) || page.name;
}

/** People rows that actually link a contact (skips the blueprint's seeded empty row). */
export function organizationPeople(lect: Record<string, unknown>): Array<{ contactId: string; role: string }> {
  return items(lect, 'people')
    .map((person) => ({ contactId: pointer(person, 'contact'), role: attr(person, 'role') }))
    .filter((person) => person.contactId !== '');
}

export interface OrganizationRow {
  id: number;
  name: string;
  legalName: string;
  website: string;
  email: string;
  phone: string;
  people: number;
  editHref: string;
}

export function organizationRow(page: CmsPage, language = 'en'): OrganizationRow {
  const lect = page.lect;
  return {
    id: page.id,
    name: organizationDisplayName(page, language),
    legalName: attr(lect, 'legal_name'),
    website: attr(lect, 'website'),
    email: attr(lect, 'general_email'),
    phone: attr(lect, 'general_phone'),
    people: organizationPeople(lect).length,
    editHref: `/admin/pages/${page.id}/edit?return_to=${encodeURIComponent(`/admin/plugins/${PLUGIN_ID}/organizations`)}`,
  };
}
