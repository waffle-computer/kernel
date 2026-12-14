# Waffle landing site

These instructions run from the repository’s `site/` directory.

A static Astro landing page configured for Cloudflare Workers Static Assets at
<https://waffleos.dev/> (`waffle-site`, configured in `wrangler.jsonc`).
There is no server-side application, React hydration, or DC runtime in the
candidate build.

## Architecture

Astro builds the home and error pages and a social card.

- `src/layouts/Page.astro` supplies the head, canonical URLs, font rules and styles.
- `src/components/Home.astro` renders the page from `src/data/`. Examples use guide
  extracts and source strings. The smoke check compiles the rendered TypeScript against
  the workspace, so install at the repository root before running it.
- `src/scripts/home/iso.ts` projects SVG at build time for the page and `og.png`.
  The browser highlights commands and processes, and controls the tabs, menu and catalog.
  One motion button pauses both sections. Each section stops when out of view.
- Fonts live in `src/assets/` as instanced Latin subsets (sources and sizes in
  `docs/bun-patches.md`): `bricolage-grotesque-text.woff2`,
  `bricolage-grotesque-display.woff2`, `martian-mono.woff2` and the inlined
  `fredoka-wordmark.woff2`. Scripts and fonts receive content-hashed URLs under `dist/_astro/`; `public/_headers` supplies immutable caching for
  those URLs. HTML is revalidated. Font licenses are in `public/assets/FONTS-LICENSE.txt`.
- `public/robots.txt` and `public/sitemap.xml` list only `/`.

## Build and local development

Run these commands from `site/`, using the committed lockfile:

```sh
bun install --frozen-lockfile
bun run typecheck
bun run build
bun run dev --host 127.0.0.1
# Or serve the production build:
bun run preview --host 127.0.0.1 --port 4323
```

On the owner's PC, source the workspace environment first where required. Use
its shared heavy runner for builds and browser jobs; for example, replace the
plain build command above with:

```sh
bun /work/heavy-runner/current/run.js --host local --class build waffle-site-build -- bun run build
```

Serve `dist/` with the preview command above on port 4323. Reuse an existing task server if
that port is already owned; never stop another run's processes. `bun run preview` detaches the
server and prints its pid; stop it with `bun run preview stop` from `site/` when checks finish.

## Browser smoke check

After the production build, run all three engines against an automatically managed preview.

```sh
PLAYWRIGHT_BROWSERS_PATH=/work/cache/ms-playwright ENGINES=chromium,firefox,webkit \
bun /work/heavy-runner/current/run.js --class browser waffle-site-smoke -- bun run smoke
```

The checks cover the static fallback, presentation at 320 through 1440 pixels, motion
changes, keyboard navigation, copy feedback, source links, package filtering and the
designed 404 page. The smoke runner owns its preview unless SITE_URL is set.

Run new or changed checks two or three times before merging to catch races.

## Deploy, inspect, and roll back

Use the pinned Wrangler through `bun run wrangler`, not a global install or
`cf deploy`. Build and check the site first. Before a first deployment, verify
that the configured account and exact hostname are the intended target and
that no other service owns that hostname; do not replace unrelated DNS/routes.
`workers_dev` and preview URLs are disabled in the checked-in configuration.

On the owner's workstation, Wrangler has no login of its own. A scoped Cloudflare API
token lives in the owner's keyring under `service cloudflare-api-token`. This helper
reads that entry and passes it **only in the child command's environment**. It
disables shell tracing, never prints the token, and never writes a credential file.
Do not run it under an environment-dumping logger. If the lookup fails or returns
nothing, stop and ask the owner; do not read the `cf` login store, change
credentials, or fall back to an unrelated account.

```sh
with_cf_token() (
  set +x
  token="$(secret-tool lookup service cloudflare-api-token)" || exit
  test -n "$token" || exit 1
  CLOUDFLARE_API_TOKEN="$token" "$@"
)

# Packaging check, followed by the actual authorized publication:
with_cf_token bun run wrangler deploy --config wrangler.jsonc --dry-run
with_cf_token bun run wrangler deploy --config wrangler.jsonc

# Inspect the active deployment and available rollback versions:
with_cf_token bun run wrangler deployments list --config wrangler.jsonc
with_cf_token bun run wrangler versions list --config wrangler.jsonc

# Replace VERSION_ID with a verified prior known-good version:
with_cf_token bun run wrangler rollback VERSION_ID --config wrangler.jsonc
```

In CI or on another host, supply an already-authorized scoped
`CLOUDFLARE_API_TOKEN` through that environment's secret manager instead of
reading this workstation's keyring. `bun run deploy` is a build-and-publish
convenience command and also requires that credential environment.

After publication or rollback, fetch the live HTML and one hashed script/font
referenced by it. Verify HTTP 200, correct content, revalidation for HTML, and
`Cache-Control: public, max-age=31536000, immutable` for hashed assets. Recheck
`deployments list` and record the deployed version. A successful upload/dry run
alone does not verify the site. Rollback changes the active Worker version;
it is not a backup/restore of external data, DNS, or unrelated resources.

### Program registry credentials

`scripts/program-registry-hosting.ts` uses the same API token. The publisher and its
probe also need the `waffle-packages` R2 S3 key, kept in the keyring under
`service cloudflare-r2-waffle-packages` with `key access-key-id` and
`key secret-access-key`, and the account ID, which `cf accounts list` reports.
Run these from the repository root (see `docs/program-release.md`):

```sh
with_r2_key() (
  set +x
  id="$(secret-tool lookup service cloudflare-r2-waffle-packages key access-key-id)" || exit
  secret="$(secret-tool lookup service cloudflare-r2-waffle-packages key secret-access-key)" || exit
  test -n "$id" && test -n "$secret" || exit 1
  accounts="$(env -u CLOUDFLARE_API_TOKEN cf accounts list -q)" || exit
  account="$(printf '%s' "$accounts" | python3 -I -c 'import json, sys; t = sys.stdin.read(); a = json.loads(t[t.index("["):]); assert len(a) == 1; print(a[0]["id"])')" || exit
  R2_ACCOUNT_ID="$account" R2_ACCESS_KEY_ID="$id" R2_SECRET_ACCESS_KEY="$secret" "$@"
)

with_cf_token bun scripts/program-registry-hosting.ts check   # or apply
with_r2_key bun scripts/publish-program-registry.ts "$OUTPUT/assets"
with_cf_token with_r2_key bun scripts/program-registry-fixture.ts "$PROGRAM_TAG" \
  --catalog-sha256 "$CATALOG_SHA256" --probe-publish --consumer chromium
```
