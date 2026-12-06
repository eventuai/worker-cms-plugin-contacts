
## Primary email for eDM

Each contact row shows its effective eDM email and badge. Users with
`contacts:update` can use the **Primary email for eDM** selector and Save button
in that row. Choices include personal, work, general work and assistant email;
spouse addresses are excluded. **Automatic** clears the preference. Removed or
stale selections fall back to the first eligible address in that order. The
same preference is used by contact rows/typeahead, verifier submission and the
events plugin's contact-to-guest copy/refresh.

The preference is `lect.primary_email`, declared in the contact blueprint. It
is changed with a partial CMS update, preserving other contact fields. Existing
guest snapshots are refreshed explicitly in events. Refresh both plugin
manifests after deployment to expose the new fields; no new JS approval is needed.

## Legacy duplicate checks and search navigation

`check-duplicate.json?email=&name=` pages through the complete CMS search candidate set rather than stopping after 50 candidates, then checks exact normalized email/name values. The inventory includes personal, work, general, assistant and spouse addresses; shared addresses can identify multiple contacts. eDM recipient selection and assistant-only CC remain separate from this inventory.

Contacts links to the host's contact-scoped advanced search, preserving the current search term. The host controls search permissions and feature availability and shows CSV export when the import-export plugin is enabled; the contacts plugin does not duplicate those engines.

## Per-email verification and verifier reports

Email quality now lives in private draft `email_quality` pages, keyed by an HMAC-SHA256 slug of the normalized address under the `EMAIL_QUALITY_KEY` secret. The page name is a fixed label, so neither the name nor the slug reveals the address, which is a sealed field. Set the same `EMAIL_QUALITY_KEY` on the Contacts and Events Workers, and never change it: a new key orphans every record. Records saved before the key existed (unkeyed SHA-256 slug, address as the name) are still read, are re-keyed whenever they are written, and are re-keyed in bulk from Email Quality → **Re-key records**. One address has one result shared across contacts; two addresses on the same contact can have different outcomes. Legacy contact-wide `email_status` remains a fallback for the current effective primary address, and the old status POST without an email retains its existing behavior.

Email Quality → **Import verifier CSV** previews `email` (preferred over a person's `name`), `quality`, `result`, `free`, `source`, and `contact_id`. BOM/whitespace headers and legacy name-as-email files work. Scores map good/ok to 100, risky/unknown to 50, bad/invalid to 0. Conflicting duplicates and invalid scores/addresses fail before writes. Missing metadata stays unchanged; explicit blank values clear it. Reports may include addresses without a contact. Search by the exact email to inspect those records. Files are limited to 10 MB / 1,000 addresses; confirmation applies at most 20 writes per pass with an idempotent Continue import action.

Manual status changes on the quality screen apply to that address. Verifier submissions cover personal, work, general, assistant and spouse addresses on the current 100-contact page, deduplicate addresses, submit at most 20 unverified addresses per request and save omitted responses as pending. Repeat for remaining addresses and navigate to the next contact page. Contact rows show the effective address's stored status.

Refresh the Contacts manifest after deployment to register the new type. Refresh the Events manifest and approve its `email_quality` read delegation to show verification badges and use verified/invalid/risky results in its auto-send groups. No quality records are auto-published and no new JavaScript asset is required.

## Self-host next to the CMS (workerd)

For a self-hosted CMS, running the plugin on the same server removes the
internet round trip on every `/__cms/*` call. [`scripts/build-workerd.mjs`](scripts/build-workerd.mjs)
bundles the worker and writes a standalone `config.capnp` from
[`wrangler.selfhost.toml`](wrangler.selfhost.toml) (Node and Miniflare run only
while building; add `--no-bundle` to reuse the last bundle), and
[`scripts/workerd.sh`](scripts/workerd.sh) keeps plain workerd running.

```bash
npm ci
npm run selfhost:build   # bundle + write config.capnp (private, gitignored)
npm run selfhost         # serve on 127.0.0.1:8794, cron socket on 127.0.0.1:8795
```

`HOST`, `PORT` and `CRON_PORT` go in `.env`; secrets (`EMAIL_QUALITY_KEY` (use the same value as `cms-plugin-events`)) in `.dev.vars`.
Regenerate with `npm run selfhost:build` after any code, config or secret change,
then restart (or `kill -USR2` the script to restart workerd in place). Local
state lives in `.wrangler/state/v3`; back it up.

1. **Reach the plugin from the CMS.** Register it in Admin → Plugins as
   `http://localhost:8794` (and add `localhost:8794=host.docker.internal:8794`
   to the CMS's `LOCAL_PLUGIN_ROUTES`, with `HOST=172.17.0.1` in `.env`), or
   serve it behind HTTPS on a public hostname.
2. **Move the tenant record.** If this plugin was previously enrolled on Cloudflare, copy its record with workerd stopped (or re-enroll from the CMS):

   ```bash
   # where Cloudflare credentials are available, using wrangler.toml:
   npx wrangler kv key get --remote --binding TENANTS "tenant:https://cms.example.com" > tenant.json
   # on the server:
   npx wrangler kv key put --local -c wrangler.selfhost.toml --binding TENANTS \
     "tenant:https://cms.example.com" "$(cat tenant.json)" && rm tenant.json
   ```
3. **Call the CMS directly.** Put the CMS's public origin and its local
   listening address in `.env`, then regenerate:

   ```bash
   CMS_ORIGIN=https://cms.example.com
   CMS_LOCAL_ADDRESS=127.0.0.1:8787
   ```

   Calls to that origin then go straight to the local port with
   `CF-Connecting-IP: 127.0.0.1`.
4. **Keep it running**, for example with systemd:

   ```ini
   [Service]
   WorkingDirectory=/var/www/worker-cms-plugins/contacts
   EnvironmentFile=/var/www/worker-cms-plugins/contacts/.env
   Environment=CRON_SECONDS=0
   ExecStart=/var/www/worker-cms-plugins/contacts/scripts/workerd.sh
   Restart=always
   ```

Differences from Cloudflare:

- **Outbound fetches reach public addresses only**, apart from the `CMS_LOCAL_ADDRESS` route.
