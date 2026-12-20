import { searchContacts } from './contact-search';
import { CmsClient, contactEmails, contactNameKey, contactPhones, type CmsPage } from './cms';

/** Shorter numbers (extensions, half-typed input) are never treated as the same phone. */
export const MIN_PHONE_DIGITS = 7;

/** Same number with or without its country code. Both sides are digits only. */
function samePhone(a: string, b: string): boolean {
  return Math.min(a.length, b.length) >= MIN_PHONE_DIGITS && (a.endsWith(b) || b.endsWith(a));
}

/** Audit/identity inventory includes related addresses; recipient eligibility is separate. */
export async function duplicateContacts(cms: CmsClient, email: string, name: string, phone = ''): Promise<CmsPage[]> {
  const digits = phone.replace(/\D/g, '');
  // Stored numbers keep their spacing, so search by the last group and compare digits here.
  const phoneTerm = digits.length >= MIN_PHONE_DIGITS ? digits.slice(-4) : '';
  const matches = new Map<number, CmsPage>();
  for (const term of new Set([email, name, phoneTerm].filter(Boolean))) {
    let offset = 0;
    for (;;) {
      // Candidates are compared below, so a sealed match on a name or phone never shows.
      const { pages, total } = await searchContacts(cms, { q: term, limit: 500, offset }, true);
      for (const page of pages) {
        if ((email && contactEmails(page.lect).includes(email))
          || (name && contactNameKey(page) === name)
          || (phoneTerm && contactPhones(page.lect).some(stored => samePhone(stored, digits)))) matches.set(page.id, page);
      }
      offset += pages.length;
      if (!pages.length || offset >= total) break;
    }
  }
  return [...matches.values()];
}
