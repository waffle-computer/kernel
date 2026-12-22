# 010. Distribute the runtime and programs separately

## Status

Accepted. Supersedes [ADR 001](001-install-as-an-exact-commit-git-dependency.md).

## Context

An exact Git pin identified the runtime source but made every consumer
install prepare its own Node entry points. Program families also need to
ship guest binaries and corresponding source on their own release schedule.

## Decision

Keep the monorepo root private. Publish [`@waffle-os/runtime`](../../packages/waffle/package.json)
on npm. Stage the generated Node entry points under `dist/` in the release
archive. Bun and browser exports resolve to TypeScript sources. The
[Node adapter](../guides/node-host.md) loads the prepared Worker entries.

Release programs independently. The program release pipeline in
[`waffle-computer/build-recipes`](https://github.com/waffle-computer/build-recipes) publishes
versioned `waffle-program-release/5` catalogs and family payloads under
`https://packages.waffleos.dev/v1/program-releases/<tag>/`.
The runtime supplies the kernel and guest interfaces. Installing the
runtime alone selects no command set.

[Qualification](../../packages/waffle/tooling/host-interface.ts)
requires exact equality between the program release's `runtime.waffleHostInterface` (and, for
historical npm-packaged families, the family manifest's `waffleHostInterface` beside a wildcard
runtime peer) and the runtime's `waffleHostInterface`.

## Consequences

Consumers can update a program family without reinstalling a compiler.
An interface change requires qualifying the program set against the new
runtime. A matching package version alone cannot establish compatibility.
See the [version matrix](../reference/compatibility.md) and
[program release procedure](../program-release.md).
