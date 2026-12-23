import { searchContacts } from './contact-search';
import { CmsClient, contactDisplayName, contactEmails, contactNameKey, contactPhones, isHidden, type CmsPage } from './cms';

/** Shorter numbers (extensions, half-typed input) are never treated as the same phone. */
export const MIN_PHONE_DIGITS = 7;

/** Same number with or without its country code. Both sides are digits only. */
function samePhone(a: string, b: string): boolean {
  return Math.min(a.length, b.length) >= MIN_PHONE_DIGITS && (a.endsWith(b) || b.endsWith(a));
}

const PHONE_PATHS = ['phone[*].phone', 'position[*].direct_phone', 'position[*].general_phone', 'home[*].phone'];

/** Contacts holding the number's last 7 digits, for someone who is shown no numbers to compare. */
async function hiddenPhoneMatches(cms: CmsClient, digits: string): Promise<CmsPage[]> {
  // Stored numbers keep their spacing, which most often falls before the last 4 digits.
  const terms = [digits.slice(-7, -4), digits.slice(-4)];
  const found = await Promise.all(PHONE_PATHS.map(path => cms.request<{ pages: CmsPage[] }>('POST', '/pages/search', {
    body: { page_type: 'contact', criteria: terms.map(term => ({ term, path, tags: [] })), operator: 'AND', limit: 20, page: 1 },
  })));
  return found.flatMap(({ pages }) => pages);
}

/** Whether a masked name (`A*** Lo***e`) could be this one. */
function readsAs(mask: string, name: string): boolean {
  const pattern = mask.split('***').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return isHidden(mask) && new RegExp(`^${pattern}$`, 'i').test(name);
}

/** Audit/identity inventory includes related addresses; recipient eligibility is separate. */
export async function duplicateContacts(cms: CmsClient, email: string, name: string, phone = '', canRevealPii = true): Promise<CmsPage[]> {
  const digits = phone.replace(/\D/g, '');
  // Stored numbers keep their spacing, so search by the last group and compare digits here.
  const phoneTerm = digits.length >= MIN_PHONE_DIGITS ? digits.slice(-4) : '';
  const matches = new Map<number, CmsPage>();
  if (phoneTerm && !canRevealPii) for (const page of await hiddenPhoneMatches(cms, digits)) matches.set(page.id, page);
  for (const term of new Set([email, name, phoneTerm].filter(Boolean))) {
    let offset = 0;
    for (;;) {
      // Candidates are compared below, so a sealed match on a name or phone never shows.
      const { pages, total } = await searchContacts(cms, { q: term, limit: 500, offset }, true);
      for (const page of pages) {
        if ((email && contactEmails(page.lect).includes(email))
          || (name && (contactNameKey(page) === name || (!canRevealPii && term === name && readsAs(contactDisplayName(page), name))))
          || (phoneTerm && contactPhones(page.lect).some(stored => samePhone(stored, digits)))) matches.set(page.id, page);
      }
      offset += pages.length;
      if (!pages.length || offset >= total) break;
    }
  }
  return [...matches.values()];
}
