# Browser dependency transport

Restoring Playwright's browser cache still leaves apt dependencies to install.
The [Ubuntu archive action](../.github/actions/ubuntu-main-archive/action.yml)
rewrites regional Ubuntu archive URLs in apt mirror and source files to
`https://archive.ubuntu.com/ubuntu`. It prints the resulting archive hosts.
The change avoids stalls seen on regional mirrors. Check apt logs before
attributing a slow install to a particular mirror.

The [browser install tests](../packages/waffle/tests/ci-browser-install.test.ts)
run the action's command against disposable apt files and check the browser jobs.
