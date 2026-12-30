import { qualityImport, QualityImportError } from './quality-import';
import { qualityRekey } from './quality-rekey';
import { QualityKeyMissingError } from './email-quality-records';
// ============================================================
// Worker CMS plugin — "contacts" suite (CRM + email quality + reports).
//
// One Worker for the whole contact side of the system, to stay within the
// Cloudflare Free plan's per-request subrequest cap (50) and daily request
// budget (100k). Registers the `contact` content type (blueprint + taxonomies)
// so contacts are authored as CMS pages through the CMS editor; this plugin
// adds the surrounding machinery the generic editor doesn't have:
//
//   contacts       — list + search, duplicate check, typeahead JSON
//   organizations  — generic company records (list, typeahead, backfill
//                    from contact positions) other plugins extend
//   email-quality  — verification status over every contact's emails
//   reports        — contact-quality tier analysis
//
// CSV import/export is handled by the generic import-export plugin.
//
// Ported from the legacy Eventuai app: controller/admin/Contact.mjs,
// ContactAPI.mjs, EmailQuality.mjs, Report.mjs.
// ============================================================

import MANIFEST from './manifest.json';
import { CmsClient, actingToken, CmsApiError, CmsNotConfiguredError, HiddenRecordsError } from './cms';
import { ADMIN_BASE, bulkDeleteContacts, checkDuplicate, contactsIndex, searchJson, setPrimaryEmail, suggestJson } from './contacts';
import { contactProfile } from './contact-profile';
import { emailQualityIndex, setEmailStatus, submitToVerifier, type VerifierEnv } from './email-quality';
import { millionVerifier, type MillionVerifierEnv } from './million-verifier';
import { contactQualityReport } from './reports';
import { backfillPass, backfillPreview, organizationsIndex, organizationsSearchJson } from './organizations';
import { contactsAccessForRequest, forbidden } from './permissions';
import {
  adminView,
  handleTenantConfig,
  handleTenantEnroll,
  handleTenantRevoke,
  requireTenant,
  serveViewAsset,
  tenantClientEnv,
} from '@lionrockjs/worker-cms-plugin';

interface PluginEnv extends VerifierEnv, MillionVerifierEnv {
  PLUGIN_SECRET?: string;
  /** Base URL of the CMS Worker (for the Plugin API page read/write API). */
  CMS_URL?: string;
  /** Multi-tenant registry: `tenant:<cms origin>` → TenantConfig JSON. When
   *  unbound, CMS_URL + PLUGIN_SECRET form the single legacy tenant. */
  TENANTS?: KVNamespace;
  /** Plugin-owned Liquid templates and other view assets. */
  VIEWS: Fetcher;
}

export default {
  async fetch(request: Request, baseEnv: PluginEnv): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/__plugin/tenants/enroll') {
      return handleTenantEnroll(request, baseEnv, { pluginId: MANIFEST.id });
    }
    if (path === '/__plugin/tenants/revoke') {
      return handleTenantRevoke(request, baseEnv);
    }
    if (path === '/__plugin/tenants/config') {
      return handleTenantConfig(request, baseEnv, { tenantVars: MANIFEST.tenantVars });
    }

    // Secret-authenticated host calls resolve their tenant; downstream code
    // then runs against a tenant-scoped env, so every CmsClient built from
    // `env` is bound to the calling CMS only.
    let env = baseEnv;
    const secretRequired = path.startsWith('/__plugin/hooks/')
      || path.startsWith('/__plugin/publish/')
      || path.startsWith('/__plugin/admin');
    if (secretRequired) {
      const tenant = await requireTenant(request, baseEnv);
      if (tenant instanceof Response) return tenant;
      env = tenantClientEnv(baseEnv, tenant);
    }

    if (path === '/__plugin/manifest') {
      return Response.json(MANIFEST);
    }

    if (path.startsWith('/__plugin/views/')) {
      const assetPath = path.slice('/__plugin/views'.length) || '/';
      return serveViewAsset(env.VIEWS, assetPath);
    }

    // Static assets declared in the plugin manifest. The CMS fetches these at
    // this bare path — both when an admin approves one (hash pinning) and on
    // every proxied serve — before allowing them to run under CMS chrome.
    if (path.startsWith('/assets/')) {
      return serveViewAsset(env.VIEWS, path);
    }

    if (path.startsWith('/__plugin/hooks/')) {
      return new Response('ok');
    }

    if (path.startsWith('/__plugin/admin')) {
      try {
        return await handleAdmin(request, env, url);
      } catch (error) {
        if (error instanceof QualityImportError) return adminView(env.VIEWS, 'Import verifier results', 'error', { heading: 'Invalid verifier report', message: error.message });
        if (error instanceof QualityKeyMissingError) return adminView(env.VIEWS, 'Contacts', 'error', { heading: 'Email quality key not configured', message: error.message });
        if (error instanceof HiddenRecordsError) return adminView(env.VIEWS, 'Contacts', 'error', { heading: 'Contacts needs an approval', message: error.message });
        if (error instanceof CmsNotConfiguredError) {
          return adminView(env.VIEWS, 'Contacts', 'error', {
            heading: 'CMS link not configured',
            message: 'Set CMS_URL and PLUGIN_SECRET so the plugin can reach the CMS page API.',
          });
        }
        if (error instanceof CmsApiError) {
          return adminView(env.VIEWS, 'Contacts', 'error', {
            heading: `CMS responded ${error.status}`,
            message: error.message,
          });
        }
        throw error;
      }
    }

    return new Response('not found', { status: 404 });
  },
};

async function handleAdmin(request: Request, env: PluginEnv, url: URL): Promise<Response> {
  const rest = url.pathname.replace(/^\/__plugin\/admin\/?/, '');
  const segments = rest.split('/').filter(Boolean);
  if (segments[0] === 'views') {
    return serveViewAsset(env.VIEWS, `/${segments.slice(1).join('/')}`);
  }
  if (segments[0] === 'assets') {
    return serveViewAsset(env.VIEWS, `/assets/${segments.slice(1).join('/')}`);
  }

  const access = contactsAccessForRequest(request);
  if (!access.canRead) return forbidden();
  const jsonOnly = wantsJson(url);
  const cms = new CmsClient(env, actingToken(request), access.canRevealPii);
  const section = segments[0] || 'contacts';

  if (section === 'contacts') {
    const sub = segments[1] ?? '';
    if (!sub) return contactsIndex(cms, env, env.VIEWS, url, access, jsonOnly);
    if (sub === 'bulk-delete' && request.method === 'POST') {
      if (!access.canDelete) return forbidden();
      return bulkDeleteContacts(request, cms);
    }
    if (/^[1-9]\d*$/.test(sub) && segments[2] === 'primary-email' && request.method === 'POST') {
      if (!access.canUpdate || !access.canRevealPii) return forbidden();
      return setPrimaryEmail(request, cms, Number(sub));
    }
    if (sub === 'check-duplicate.json') return checkDuplicate(cms, url, access.canRevealPii);
    if (sub === 'search.json') return searchJson(cms, url, access.canRevealPii);
    if (sub === 'suggest.json') return suggestJson(cms, url);
    if (/^[1-9]\d*$/.test(sub) && segments.length === 2) {
      if (request.method !== 'GET') return new Response('method not allowed', { status: 405, headers: { Allow: 'GET' } });
      return contactProfile(cms, env, env.VIEWS, Number(sub), url, access, jsonOnly);
    }
  }

  if (section === 'organizations') {
    const sub = segments[1] ?? '';
    if (sub === 'search.json') return organizationsSearchJson(cms, url);
    if (sub === 'backfill') {
      // Creates organizations and updates contact positions, by their real names.
      if (!access.canCreate || !access.canUpdate || !access.canRevealPii) return forbidden();
      if (request.method === 'POST') return backfillPass(cms, env.VIEWS, jsonOnly);
      return backfillPreview(cms, env.VIEWS, jsonOnly);
    }
    return organizationsIndex(cms, env.VIEWS, url, access, jsonOnly);
  }

  if (section === 'email-quality') {
    if (!access.canRevealPii) return forbidden();
    if (segments[1] === 'import') {
      if (!access.canUpdate) return forbidden();
      return await qualityImport(request, cms, env, env.VIEWS, segments[2] === 'confirm', jsonOnly);
    }
    if (segments[1] === 'rekey') {
      if (!access.canUpdate) return forbidden();
      return qualityRekey(request, cms, env, env.VIEWS, jsonOnly);
    }
    if (segments[1] === 'verifier') {
      if (!access.canUpdate) return forbidden();
      return millionVerifier(request, cms, env, env.VIEWS, url, segments[2] ?? '', jsonOnly);
    }
    if (segments[1] === 'status' && request.method === 'POST') {
      if (!access.canUpdate) return forbidden();
      return setEmailStatus(request, cms, env);
    }
    if (segments[1] === 'submit' && request.method === 'POST') {
      if (!access.canUpdate) return forbidden();
      return submitToVerifier(cms, env, Math.max(0, Number.parseInt(url.searchParams.get('offset') || '0', 10) || 0));
    }
    return emailQualityIndex(cms, env.VIEWS, env, url, jsonOnly, access.canUpdate);
  }

  if (section === 'reports') {
    return contactQualityReport(cms, env.VIEWS, access.canRevealPii, jsonOnly);
  }

  return contactsIndex(cms, env, env.VIEWS, new URL(`${url.origin}${ADMIN_BASE}/contacts`), access, jsonOnly);
}

function wantsJson(url: URL): boolean {
  const format = url.searchParams.get('format');
  const json = url.searchParams.get('json');
  return format === 'json' || (url.searchParams.has('json') && json !== '0' && json !== 'false');
}

export { CmsReplay } from '@lionrockjs/worker-cms-plugin';
