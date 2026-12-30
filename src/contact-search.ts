import { CmsApiError, type CmsClient, type CmsPage } from './cms';
import manifest from './manifest.json';

export const sensitivePaths = new Set(Object.keys(manifest.contentTypes.sensitiveFields.contact.fields));

/** The legacy list's field choices, each covering the paths a person would expect. */
export const SEARCH_FIELDS: Record<string, { label: string; paths: string[] }> = {
  name: { label: 'Name', paths: ['first_name', 'middle_name', 'last_name', 'full_name', 'nickname[*].name'] },
  contact: { label: 'Email / phone', paths: ['email[*].email', 'position[*].email', 'position[*].general_email', 'phone[*].phone', 'position[*].direct_phone', 'position[*].general_phone'] },
  work: { label: 'Work', paths: ['position[*].organization_name', 'position[*].client', 'position[*].department', 'position[*].title', 'position[*].address'] },
  details: { label: 'Contact details', paths: ['id', 'source', 'region', 'nationality', 'gender', 'prefix', 'referral_by', 'remarks'] },
  home: { label: 'Home address', paths: ['home[*].address', 'home[*].phone'] },
  other_address: { label: 'Other address', paths: ['other_address[*].address'] },
  spouse: { label: 'Spouse', paths: ['spouse[*].name', 'spouse[*].email', 'spouse[*].phone'] },
  assistant: { label: 'Assistant', paths: ['assistant[*].name', 'assistant[*].email', 'assistant[*].mobile', 'assistant[*].work_phone'] },
  social_media: { label: 'Social media', paths: ['social_media[*].type', 'social_media[*].url'] },
};

export const SORTS: Record<string, string> = { name: 'name', company: 'position[*].organization_name' };

export interface ContactSearch {
  q?: string;
  field?: string;
  tag?: string;
  sort?: string;
  order?: string;
  limit: number;
  offset?: number;
}

/**
 * Emails are sealed in the CMS, and only its advanced search can look inside
 * them; the plain list `q` never matches one. `offset` must be a multiple of `limit`.
 */
export async function searchContacts(cms: CmsClient, search: ContactSearch, canRevealPii: boolean): Promise<{ pages: CmsPage[]; total: number }> {
  const { q = '', field = '', tag = '', sort = '', order = 'asc', limit, offset = 0 } = search;
  const tags = tag ? [tag] : [];
  const paths = q && field ? SEARCH_FIELDS[field].paths.filter(path => canRevealPii || !sensitivePaths.has(path)) : [''];
  const result = await cms.request<{ pages: CmsPage[]; total: number; sealed?: boolean }>('POST', '/pages/search', { body: {
    page_type: 'contact',
    criteria: q || tag ? paths.map(path => ({ term: q, path, tags })) : [],
    operator: 'OR',
    ...(sort ? { sort: SORTS[sort], order: order.toUpperCase() } : {}),
    limit,
    page: Math.floor(offset / limit) + 1,
    sealed: canRevealPii,
  } });
  // An older CMS ignores `sealed`, which would let anyone test for an address.
  if (q && !canRevealPii && result.sealed !== false) throw new CmsApiError(409, 'Update the CMS to search contacts without access to personal data');
  return result;
}
