// ============================================================
// Million Verifier bulk upload and report import, ported from the legacy
// controller/admin/EmailQuality.mjs. Only this Worker talks to the service: the
// key is part of its URLs, so it never reaches the browser or an error message.
//
// API: https://developer.millionverifier.com/ — errors arrive as
// {"error":"…"} with HTTP 200, also from the CSV download.
// ============================================================

import { adminView, pluginState, type PluginStateEnv } from '@lionrockjs/worker-cms-plugin';
import { attr, contactEmails, PLUGIN_ID, type CmsClient } from './cms';
import { primaryEdmEmail } from './contact-email';
import { ADMIN_BASE } from './contacts';
import { legacyQualitySlug, qualityEmail, qualitySlugs, qualityStatus, QUALITY_RECORD_NAME, type QualityInput, type QualityKeyEnv } from './email-quality-records';
import { csvRows, QualityImportError } from './quality-import';

export interface MillionVerifierEnv extends QualityKeyEnv, PluginStateEnv { MILLION_VERIFIER_KEY?: string }

interface VerifierFile { file_id: string | number; file_name: string; status: string; percent?: number; total_rows?: number; createdate?: string }

const BASE = `${ADMIN_BASE}/email-quality/verifier`;
const BULK = 'https://bulkapi.millionverifier.com/bulkapi/v2';
const SOURCE = 'Million Verifier';
const LIST = 500;
const BATCH = 100;
// Cloudflare Free allows 50 subrequests per request; leave some for the state writes.
const REQUESTS = 45;
const CONTACT_PAGES = 10;
const ROWS_PER_PASS = 1500;
const PREVIEW_ROWS = 200;

class VerifierError extends Error {}

async function callVerifier(url: string, init?: RequestInit, timeout = 15_000): Promise<string> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeout) });
    text = await response.text();
  } catch {
    throw new VerifierError('Million Verifier could not be reached. Try again later.');
  }
  const error = text.trimStart().startsWith('{') ? String((parseJson(text).error ?? '') || '') : '';
  if (error) throw new VerifierError(`Million Verifier: ${error}`);
  if (!response.ok) throw new VerifierError(`Million Verifier responded ${response.status}.`);
  return text;
}

function parseJson(text: string): Record<string, unknown> {
  try { return JSON.parse(text) as Record<string, unknown>; } catch { return {}; }
}

/** Marks this CMS's uploads, so sites sharing one account do not see each other's. */
const filePrefix = (env: MillionVerifierEnv): string => `contacts-${new URL(env.CMS_URL ?? '').host.replace(/[^a-z0-9.-]/gi, '-')}-`;

async function verifierFiles(env: MillionVerifierEnv): Promise<VerifierFile[]> {
  const { files } = parseJson(await callVerifier(`${BULK}/filelist?${new URLSearchParams({ key: env.MILLION_VERIFIER_KEY!, limit: '50' })}`));
  if (!Array.isArray(files)) throw new VerifierError('Million Verifier sent an unexpected file list.');
  return (files as VerifierFile[]).filter((file) => !file.file_name.startsWith('contacts-') || file.file_name.startsWith(filePrefix(env)));
}

const verifierState = (env: MillionVerifierEnv) => pluginState(env, PLUGIN_ID, { ttlMs: 0 });
const importedFiles = async (env: MillionVerifierEnv): Promise<string[]> => await verifierState(env).get<string[]>('verifier.imported') ?? [];

/** This CMS's uploads whose results are still to come. Sending again before they
 *  are saved would pay for the same addresses twice. */
function openFile(env: MillionVerifierEnv, files: VerifierFile[], imported: string[]): VerifierFile | undefined {
  return files.find((file) => file.file_name.startsWith(filePrefix(env)) && !['canceled', 'error'].includes(file.status) && !imported.includes(String(file.file_id)));
}

/** Slug → page id of every quality record; reads no address. */
async function recordIndex(cms: CmsClient, resend = false): Promise<{ ids: Map<string, number>; requests: number }> {
  const ids = new Map<string, number>();
  let requests = 0;
  for (let offset = 0; ; offset += LIST) {
    const { pages } = await cms.list('email_quality', { fields: ['id', 'slug'], limit: LIST, offset, count: false }); requests++;
    for (const page of pages) ids.set(page.slug!, page.id!);
    if (pages.length < LIST) break;
  }
  // Records set back to "unverified" by hand are sent again.
  for (let offset = 0; resend; offset += LIST) {
    const { pages } = await cms.list('email_quality', { fields: ['id', 'slug'], field: { key: 'status', values: ['unverified'] }, limit: LIST, offset, count: false }); requests++;
    for (const page of pages) ids.delete(page.slug!);
    if (pages.length < LIST) break;
  }
  return { ids, requests };
}

interface Scan { emails: string[]; invalid: number; contacts: number; total: number }

/** Addresses without a result on up to 5,000 contacts from `offset`. */
async function unverifiedEmails(cms: CmsClient, env: MillionVerifierEnv, offset: number): Promise<Scan> {
  const { ids, requests } = await recordIndex(cms, true);
  const found = new Set<string>();
  const checked = new Set<string>();
  let contacts = 0; let total = 0;
  const pagesLeft = Math.max(1, Math.min(CONTACT_PAGES, REQUESTS - 5 - requests));
  for (let i = 0; i < pagesLeft; i++) {
    const list = await cms.list('contact', { fields: ['slug', 'lect'], limit: LIST, offset: offset + contacts });
    total = list.total ?? 0;
    contacts += list.pages.length;
    for (const { lect = {} } of list.pages) {
      for (const email of contactEmails(lect)) found.add(email);
      // A contact-wide status from before per-address records still counts.
      if (['verified', 'invalid', 'risky', 'pending'].includes(attr(lect, 'email_status'))) checked.add(qualityEmail(primaryEdmEmail(lect)));
    }
    if (list.pages.length < LIST) break;
  }
  const inventory = [...found];
  const keyed = await qualitySlugs(env, inventory);
  const legacy = await Promise.all(inventory.map(legacyQualitySlug));
  const open = inventory.filter((email, i) => !ids.has(keyed[i]) && !ids.has(legacy[i]) && !checked.has(email));
  const emails = open.filter((email) => /^[!-~]+$/.test(email) && /^[^\s@,"]+@[^\s@,"]+\.[^\s@,"]+$/.test(email));
  return { emails, invalid: open.length - emails.length, contacts, total };
}

const redirect = (flash: string, offset = 0): Response => new Response(null, {
  status: 303,
  headers: { Location: `${BASE}?${new URLSearchParams({ ...(offset ? { offset: String(offset) } : {}), flash })}` },
});
const addresses = (count: number): string => `${count} address${count === 1 ? '' : 'es'}`;
const position = (value: unknown): number => Math.max(0, Number.parseInt(String(value ?? '0'), 10) || 0);

export async function millionVerifier(request: Request, cms: CmsClient, env: MillionVerifierEnv, views: Fetcher, url: URL, action: string, jsonOnly = false): Promise<Response> {
  if (!env.MILLION_VERIFIER_KEY) {
    if (request.method === 'POST' || action) return redirect('Set MILLION_VERIFIER_KEY to use Million Verifier.');
    return adminView(views, SOURCE, 'verifier', { configured: false }, jsonOnly);
  }
  try {
    if (action === 'submit' && request.method === 'POST') return await submit(request, cms, env);
    if (action === 'results') return await results(request, cms, env, views, url, jsonOnly);
  } catch (error) {
    if (error instanceof VerifierError || error instanceof QualityImportError) return redirect(error.message);
    throw error;
  }
  return overview(cms, env, views, url, jsonOnly);
}

async function overview(cms: CmsClient, env: MillionVerifierEnv, views: Fetcher, url: URL, jsonOnly: boolean): Promise<Response> {
  const offset = position(url.searchParams.get('offset'));
  const [scan, imported, files, credits] = await Promise.all([
    unverifiedEmails(cms, env, offset),
    importedFiles(env),
    verifierFiles(env).catch((error: unknown) => { if (error instanceof VerifierError) return error; throw error; }),
    callVerifier(`https://api.millionverifier.com/api/v3/credits?${new URLSearchParams({ api: env.MILLION_VERIFIER_KEY! })}`)
      .then((text) => parseJson(text).credits ?? '').catch(() => ''),
  ]);
  const error = files instanceof VerifierError ? files.message : '';
  const list = files instanceof VerifierError ? [] : files;
  const next = offset + scan.contacts;
  return adminView(views, SOURCE, 'verifier', {
    configured: true,
    flash: url.searchParams.get('flash') ?? '',
    error,
    credits,
    count: scan.emails.length,
    countLabel: addresses(scan.emails.length),
    invalid: scan.invalid,
    from: scan.contacts ? offset + 1 : 0,
    to: next,
    total: scan.total,
    offset,
    waiting: openFile(env, list, imported)?.file_name ?? '',
    nextHref: scan.contacts && next < scan.total ? `${BASE}?offset=${next}` : '',
    previousHref: offset ? BASE : '',
    files: list.map((file) => ({
      name: file.file_name,
      status: file.status.replaceAll('_', ' '),
      percent: file.percent ?? 0,
      rows: file.total_rows ?? '',
      created: file.createdate ?? '',
      imported: imported.includes(String(file.file_id)),
      resultsHref: file.status === 'finished' ? `${BASE}/results?file_id=${encodeURIComponent(file.file_id)}` : '',
    })),
  }, jsonOnly);
}

async function submit(request: Request, cms: CmsClient, env: MillionVerifierEnv): Promise<Response> {
  const offset = position((await request.formData()).get('offset'));
  const waiting = openFile(env, await verifierFiles(env), await importedFiles(env));
  if (waiting) return redirect(`The results of ${waiting.file_name} have not been imported yet. Import them before sending more addresses.`, offset);
  const { emails } = await unverifiedEmails(cms, env, offset);
  if (!emails.length) return redirect('No unverified addresses to send.', offset);
  const name = `${filePrefix(env)}${new Date().toISOString().replace(/[:.]/g, '-')}.csv`;
  const form = new FormData();
  form.set('key', env.MILLION_VERIFIER_KEY!);
  form.set('file_contents', new File([`email\n${emails.join('\n')}\n`], name, { type: 'text/csv' }));
  const reply = parseJson(await callVerifier(`${BULK}/upload`, { method: 'POST', body: form }, 60_000));
  if (!reply.file_id) throw new VerifierError('Million Verifier sent an unexpected reply. Check your files there before sending again.');
  return redirect(`Sent ${addresses(emails.length)} to Million Verifier.`, offset);
}

const QUALITY: Record<string, string> = {
  good: '100', risky: '50', bad: '0',
  ok: '100', catch_all: '50', unknown: '50', invalid: '0', disposable: '0',
};

/** Rows with an address and a known quality or result. */
export function parseVerifierReport(csv: string): { results: QualityInput[]; skipped: number } {
  if (csv.trimStart().startsWith('{')) throw new QualityImportError(`Million Verifier: ${String(parseJson(csv).error ?? 'unexpected report')}`);
  const [header = [], ...rows] = csvRows(csv);
  const columns = header.map((name) => name.replace(/^\uFEFF/, '').trim().toLowerCase());
  if (!columns.includes('email') || !(columns.includes('quality') || columns.includes('result'))) throw new QualityImportError('The report has no email and quality columns.');
  const results = new Map<string, QualityInput>();
  let skipped = 0;
  for (const row of rows) {
    const cell = (name: string): string => (row[columns.indexOf(name)] ?? '').trim();
    const email = qualityEmail(cell('email'));
    const quality = QUALITY[cell('quality').toLowerCase()] ?? QUALITY[cell('result').toLowerCase()];
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || quality === undefined) { skipped++; continue; }
    results.set(email, { email, quality, status: qualityStatus({ quality }), result: cell('result'), free: cell('free'), source: SOURCE });
  }
  return { results: [...results.values()], skipped };
}

async function results(request: Request, cms: CmsClient, env: MillionVerifierEnv, views: Fetcher, url: URL, jsonOnly: boolean): Promise<Response> {
  const form = request.method === 'POST' ? await request.formData() : null;
  const fileId = String(form ? form.get('file_id') : url.searchParams.get('file_id'));
  const file = (await verifierFiles(env)).find((entry) => String(entry.file_id) === fileId && entry.status === 'finished');
  if (!file) return redirect('That file is not ready or does not exist.');
  const report = parseVerifierReport(await callVerifier(`${BULK}/download?${new URLSearchParams({ key: env.MILLION_VERIFIER_KEY!, file_id: fileId, filter: 'all' })}`, undefined, 60_000));
  const { ids, requests: indexRequests } = await recordIndex(cms);
  const slugs = await qualitySlugs(env, report.results.map(({ email }) => email));
  const existing = async (i: number): Promise<number | undefined> => ids.get(slugs[i]) ?? ids.get(await legacyQualitySlug(report.results[i].email));
  const view = { action: `${BASE}/results`, backHref: BASE, fileId, name: file.file_name, total: report.results.length, skipped: report.skipped };

  if (!form) {
    const replaced = (await Promise.all(report.results.map((_, i) => existing(i)))).filter((id) => id !== undefined).length;
    const counts = { verified: 0, risky: 0, invalid: 0 } as Record<string, number>;
    for (const row of report.results) counts[row.status!]++;
    return adminView(views, 'Review results', 'verifier-results', {
      ...view, counts, replaced, created: report.results.length - replaced, start: 0,
      rows: report.results.slice(0, PREVIEW_ROWS), more: Math.max(0, report.results.length - PREVIEW_ROWS),
    }, jsonOnly);
  }

  const first = position(form.get('start'));
  let start = first;
  // File list and download came before the index.
  let requests = 2 + indexRequests;
  do {
    const creates = []; const updates = [];
    const end = Math.min(start + BATCH, report.results.length);
    for (let i = start; i < end; i++) {
      const lect = { ...report.results[i], checked_at: new Date().toISOString() };
      const id = await existing(i);
      if (id !== undefined) updates.push({ id, lect });
      else creates.push({ page_type: 'email_quality', name: QUALITY_RECORD_NAME, slug: slugs[i], lect });
    }
    if (creates.length) {
      const { errors } = await cms.batchCreate(creates); requests++;
      if (errors.length) throw new QualityImportError(`The CMS could not save ${errors.length} results (${errors[0].error}). Saved results are kept; import again to continue.`);
    }
    if (updates.length) { await cms.batchUpdate(updates); requests++; }
    start = end;
  } while (start < report.results.length && start - first < ROWS_PER_PASS && requests + 2 <= REQUESTS);

  if (start < report.results.length) return adminView(views, 'Continue import', 'verifier-results', { ...view, progress: true, start }, jsonOnly);
  await verifierState(env).put('verifier.imported', [...new Set([...await importedFiles(env), fileId])].slice(-200));
  return redirect(`Saved ${report.results.length} result${report.results.length === 1 ? '' : 's'}.`);
}
