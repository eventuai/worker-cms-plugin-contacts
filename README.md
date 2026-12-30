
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

## Approve names and contact details

The CMS sends `***` for every name, email and phone until an administrator
approves **See personal data (PII and SPI)** for `contact`, `organization`
and `email_quality` under **Plugins → Contacts → Page types**. Until then people
with PII reveal see a page saying what to approve instead of the contacts, so
nothing is matched against, saved over or sent to a verifier by mistake.

People also need `pii:reveal` to see the details. Without it they:

- see enough of a name to tell people apart (`A*** Lo***e`), with emails and
  phones hidden
- are still warned of duplicates by name and by phone (the last 7 digits, when
  any space falls before the last 4), but not by email
- get no company suggestions in the contact editor, and no top organizations in
  reports
- cannot run the organizations backfill, which works by real names

Verifier reports imported while the CMS hid emails, before this approval
existed, may have been saved as second records that nothing reads (their slug
ends in `-2`, `-3` and so on). Import those reports again, then delete the extra
records.

## Let staff work without content permissions

The CMS also checks each signed-in user's own role. Someone with only `contacts:`
permissions gets `403 forbidden_user_action` until an administrator approves **Let
its permissions open its pages** under **Plugins → Contacts → Page types**. Then
`plugin:access` and any `contacts:` permission are enough to work inside this plugin.
Refresh the manifest after deployment to see the approval.

Do not give these people `content:read` instead: it also opens every draft in the
CMS's own screens. The CMS page editor (**New contact**, **Edit**) still needs
`content:read` and `content:write`. The CMS cannot tell which `contacts:` permission
covers which action, so every admin route must check it.

## Contact list, profile and report

The list searches all fields or one group (name, email / phone, work, address, spouse, assistant, social media), filters by a contact tag, and sorts by name or organization. These stay in place while paging, opening a profile or saving. Emails are encrypted in the CMS, so searches go through `POST /__cms/pages/search`; people without PII reveal get no matches on them. **Deploy the CMS first**: sorting by organization, the tag list and searching without PII reveal need its `sort` paths, `content-meta?tags=` and `sealed` option.

The profile marks the eDM address and each address's quality status, and links WhatsApp, websites, social pages and the guest record of events archived by the events plugin. Events archived before that plugin stored the guest have no link.

Reports count contacts by quality, and list the top 20 organizations and industries, the contact types in tiers 4 and 5, and the 50 most shared direct emails and phones (PII reveal required). General company addresses are left out, and so are numbers under 7 digits.

## Per-email verification and verifier reports

Email quality now lives in private draft `email_quality` pages, keyed by an HMAC-SHA256 slug of the normalized address under the `EMAIL_QUALITY_KEY` secret. The page name is a fixed label, so neither the name nor the slug reveals the address, which is a sealed field. Set the same `EMAIL_QUALITY_KEY` on the Contacts and Events Workers, and never change it: a new key orphans every record. Records saved before the key existed (unkeyed SHA-256 slug, address as the name) are still read, are re-keyed whenever they are written, and are re-keyed in bulk from Email Quality → **Re-key records**. One address has one result shared across contacts; two addresses on the same contact can have different outcomes. Legacy contact-wide `email_status` remains a fallback for the current effective primary address, and the old status POST without an email retains its existing behavior.

Email Quality → **Import verifier CSV** previews `email` (preferred over a person's `name`), `quality`, `result`, `free`, `source`, and `contact_id`. BOM/whitespace headers and legacy name-as-email files work. Scores map good/ok to 100, risky/unknown to 50, bad/invalid to 0. Conflicting duplicates and invalid scores/addresses fail before writes. Missing metadata stays unchanged; explicit blank values clear it. Reports may include addresses without a contact. Search by the exact email to inspect those records. Files are limited to 10 MB / 1,000 addresses; confirmation applies at most 20 writes per pass with an idempotent Continue import action.

Manual status changes on the quality screen apply to that address. Verifier submissions cover personal, work, general, assistant and spouse addresses on the current 100-contact page, deduplicate addresses, submit at most 20 unverified addresses per request and save omitted responses as pending. Repeat for remaining addresses and navigate to the next contact page. Contact rows show the effective address's stored status.

### Million Verifier

Email Quality → **Million Verifier** replaces the legacy Unverified Emails page. Set the key as a Worker secret (`wrangler secret put MILLION_VERIFIER_KEY`, or `.dev.vars` when self-hosting). It is never sent to the browser. Every CMS connected to this Worker uses the same account and credits, and can see files in it that were not uploaded from a CMS.

- **Send** uploads each contact address that has no quality record, or whose record is set to `unverified`, 5,000 contacts at a time. Addresses that are not plain ASCII are counted but not sent. Nothing more can be sent until the results of the last upload are imported, so the same addresses are not paid for twice. Addresses whose report row has no usable result stay unverified and are sent again.
- **Review and import** downloads a finished file, shows what will be saved, then saves up to 1,500 results per pass. Importing again is safe. Results replace earlier ones for the same address, including statuses set by hand.

Viewing the page needs `contacts:update` and permission to reveal personal data. `VERIFIER_API_URL` and `VERIFIER_API_KEY` still enable the per-page check with another service.

Refresh the Contacts manifest after deployment to register the new type. Refresh the Events manifest and approve its `email_quality` read delegation to show verification badges and use verified/invalid/risky results in its auto-send groups. No quality records are auto-published and no new JavaScript asset is required.

## Duplicate warning

While an email, phone or name is typed in the CMS contact editor, matching
contacts are listed under that field. Phones match in any format, with or
without the country code; the contact being edited is left out. The warning
never blocks saving. It needs a CMS that supports `editorTypes` assets: refresh
the plugin manifest after deployment and approve
`/assets/contact-duplicates.js` under Plugins → Contacts → assets, again after
each change to that file.

## Contact editor fields

Field types named `contacts/…` in the contact blueprint are Liquid templates in
`views/snippets/pagefield/contacts/`:

- `choice`: dropdowns for gender, prefix, nationality and social media type. A
  stored value that is not in the list is added to it, so saving never clears it.
- `suggest`: free text with suggestions. Suffix and region have a fixed list.
  Company, client and source come from existing records through
  `contacts/suggest.json`; company also searches organizations.
- `primary-email`: the contact's own addresses.
- `birthday`: a date picker, or a text box when the stored value is not a full date.

`/assets/contact-form.js` loads the suggestions and addresses. It also builds the
page name from first, middle and last name, until someone types a different page
name. A new contact whose name has no Latin letters gets a `contact-…` slug.
Refresh the plugin manifest after deployment and approve the script like the
duplicate warning above. Without it the dropdowns still work.

## Copy business cards and remark files from Eventuai

The CMS serves `/media/cms/…` only when the file is in its media bucket and
registered in `media_files`. Run this where the Eventuai `public` directory is
available; it only reads the export and the files:

```bash
node scripts/legacy-media.mjs <csv dir> <eventuai admin>/public <output dir>
```

Check `missing.txt`, then upload each generated list with its content type
(`upload-jpeg.json` → `image/jpeg`, `upload-png.json` → `image/png`,
`upload-pdf.json` → `application/pdf`, `upload-docx.json` →
`application/vnd.openxmlformats-officedocument.wordprocessingml.document`) and
register the files. Both commands are safe to repeat:

```bash
npx wrangler r2 bulk put <media bucket> --remote -f <output dir>/upload-jpeg.json --content-type image/jpeg
npx wrangler d1 execute <cms database> --remote --file <output dir>/media-files.sql
```

Like other CMS uploads, these files are then readable by anyone who has their
URL. Keep the output directory out of git; `data/` is ignored.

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

`HOST`, `PORT` and `CRON_PORT` go in `.env`; secrets (`EMAIL_QUALITY_KEY` (use the same value as `cms-plugin-events`) and optionally `MILLION_VERIFIER_KEY`) in `.dev.vars`.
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
