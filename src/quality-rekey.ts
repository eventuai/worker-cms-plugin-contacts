import { adminView } from '@lionrockjs/worker-cms-plugin';
import { type CmsClient, type CmsPage } from './cms';
import { isLegacyQualityRecord, qualityEmail, qualitySlug, QUALITY_RECORD_NAME, type QualityKeyEnv } from './email-quality-records';

// Records created before EMAIL_QUALITY_KEY carry an unkeyed SHA-256 slug and
// the address as their name. Each pass renames a bounded batch of them.
// The list is ordered by updated_at DESC, so a re-keyed record moves to the
// front and the records after the scan keep their positions: the next pass
// resumes at `cursor`. A pass that reaches the end rescans from 0 until one
// full scan finds nothing left, which also catches records shifted by
// concurrent deletes.
const SUBREQUESTS = 45;
const LIST_SIZE = 500;
const ACTION = '/admin/plugins/contacts/email-quality/rekey';

export async function qualityRekey(request: Request, cms: CmsClient, env: QualityKeyEnv, views: Fetcher, jsonOnly = false): Promise<Response> {
  if (request.method !== 'POST') return adminView(views, 'Re-key email quality records', 'quality-rekey', { action: ACTION, cursor: 0, clean: true }, jsonOnly);
  const form = await request.formData();
  let cursor = Math.max(0, Number.parseInt(String(form.get('cursor') ?? '0'), 10) || 0);
  let clean = cursor === 0 || form.get('clean') === '1';
  let requests = 0; let rekeyed = 0; let reachedEnd = false;
  scan: while (requests < SUBREQUESTS) {
    const params = new URLSearchParams({ page_type: 'email_quality', limit: String(LIST_SIZE), offset: String(cursor) });
    const { pages } = await cms.request<{ pages: CmsPage[] }>('GET', `/pages?${params}`); requests++;
    for (const page of pages) {
      if (isLegacyQualityRecord(page)) {
        const email = qualityEmail(page.lect.email || page.name);
        if (email) {
          if (requests >= SUBREQUESTS) break scan;
          clean = false;
          await cms.update(page.id, { name: QUALITY_RECORD_NAME, slug: await qualitySlug(env, email) }); requests++; rekeyed++;
        }
      }
      cursor++;
    }
    if (pages.length < LIST_SIZE) { reachedEnd = true; break; }
  }
  const done = reachedEnd && clean;
  if (reachedEnd && !done) { cursor = 0; clean = true; }
  return adminView(views, 'Re-key email quality records', 'quality-rekey', { action: ACTION, hasPass: true, rekeyed, done, cursor, clean }, jsonOnly);
}
