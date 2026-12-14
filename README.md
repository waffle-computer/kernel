# Waffle

Waffle is a POSIX and WASI kernel for WebAssembly programs in the browser and Node.js.

[![CI](https://github.com/waffle-computer/kernel/actions/workflows/ci.yml/badge.svg)](https://github.com/waffle-computer/kernel/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@waffle-os/runtime)](https://www.npmjs.com/package/@waffle-os/runtime)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[Website](https://waffleos.dev/) · [Getting started](docs/getting-started.md) · [Docs](docs/README.md) · [Release status](docs/status.md) · [Waffle OS](https://github.com/waffle-computer/os)

```sh
bun add @waffle-os/runtime @waffle-os/base
```

In Vite, [add `waffle()`](docs/getting-started.md#2-add-the-vite-plugin) for COOP and COEP headers. Create one runtime per page.

```ts
import { createRuntime } from "@waffle-os/runtime";
import { base } from "@waffle-os/base";
const runtime = createRuntime({ programs: { onDemand: [base] } });
try {
  await runtime.filesystem.writeFile("/hello.txt", "alpha\nhello from waffle\n");
  const { stdout, exit } = await runtime.run("/usr/bin/grep", ["waffle", "/hello.txt"]);
  console.log(new TextDecoder().decode(stdout.bytes).trim(), exit);
} finally {
  await runtime.dispose();
}
```

[Concepts](docs/concepts.md) · [Architecture](docs/architecture.md) · [Programs](docs/programs.md) · [Development](docs/development.md)

[MIT license](LICENSE) · [Third-party notices](docs/bun-patches.md) · [Security](SECURITY.md)
