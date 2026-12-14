# Waffle landing site

The static Astro landing page for Waffle runs on Cloudflare Workers at [waffleos.dev](https://waffleos.dev/).

## Run

Run `bun install --frozen-lockfile` at the repository root for the example type checks. Then run these commands in `site/`.

```sh
bun install --frozen-lockfile
bun run dev --host 127.0.0.1
```

## Build and check

```sh
bun run typecheck
bun run test
bun run build
ENGINES=chromium,firefox,webkit bun run smoke
```

The smoke check serves the static build on a free port and closes it after testing. Set `SITE_URL` to test an existing preview. CI runs Chromium on site changes.

[Provenance](../docs/bun-patches.md#waffle-landing-page) · [Waffle](../README.md)
