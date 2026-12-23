import gettingStarted from "../../../docs/getting-started.md?raw"
import cpp from "../../../docs/cpp.md?raw"
import rust from "../../../docs/sdk/rust.md?raw"
import wayland from "../../../docs/sdk/wayland.md?raw"
import node from "../../../docs/guides/node-host.md?raw"
import { DOCS, START } from "../home"

function block(source: string, marker: string): string {
  const blocks = Array.from(source.matchAll(/```(?:ts|sh)\n([\s\S]*?)\n```/g), (match) => match[1]!)
  const code = blocks.find((text) => text.includes(marker))
  if (!code) throw new Error(`Missing guide example containing ${marker}`)
  return code
}

export const install = block(gettingStarted, "bun add")
const storage = `import { createRuntime } from "@waffle-os/runtime";

const runtime = createRuntime({
  filesystem: { storage: "opfs", name: "notes" },
});
try {
  const fs = runtime.filesystem;
  await fs.ready();
  const change = Promise.withResolvers<void>();
  const watch = fs.watch("/", {
    onBatch(batch) {
      console.log(batch);
      change.resolve();
    },
    onError: change.reject,
  });
  try {
    await Promise.all([
      fs.writeFileDurable("/note.txt", "saved\\n"),
      change.promise,
    ]);
  } finally {
    watch.close();
    await watch.closed;
  }
} finally {
  await runtime.dispose();
}`

const terminal = `import { createRuntime } from "@waffle-os/runtime";
import { defineProgramPackage } from "@waffle-os/runtime/programs";

const release = "https://packages.waffleos.dev/v1/program-releases/programs-v0.0.43/";
const catalog = await (await fetch(new URL("catalog.json", release))).json();
const { programs } = catalog.families.find((f: { name: string }) => f.name === "coreutils");
const { path, wasm, prepared } = programs.find((p: { id: string }) => p.id === "cat");
const tools = defineProgramPackage({
  name: "cat",
  programs: [{ path, wasm: new URL(wasm, release), prepared }],
});

const runtime = createRuntime({ programs: { onDemand: [tools] } });
try {
  const terminal = runtime.openTerminal({ cols: 80, rows: 24 });
  const cat = runtime.spawn("/usr/bin/cat", [], {
    terminal, deadlineMs: 10_000,
  });
  const decoder = new TextDecoder();
  const output = terminal.output.pipeTo(new WritableStream({
    write(bytes) {
      console.log(decoder.decode(bytes, { stream: true }));
    },
    close() { console.log(decoder.decode()); },
  }));
  const SIGINT = 2;
  const cancel = () => cat.signal(SIGINT).catch(console.error);
  window.addEventListener("keydown", cancel, { once: true });
  try {
    const input = new TextEncoder().encode("hello from cat\\n");
    let sent = 0;
    while (sent < input.length) {
      sent += terminal.write(input.subarray(sent));
      if (sent < input.length) await terminal.writable();
    }
    await Promise.all([output, cat.result.finally(() => terminal.close())]);
  } finally {
    window.removeEventListener("keydown", cancel);
    terminal.close();
  }
} finally {
  await runtime.dispose();
}`

const mount = block(node, "const mount")
  .split("\n")
  .map((line) => `  ${line}`)
  .join("\n")
const host = block(node, "nodeWorkers()").replace(
  /^  await runtime.filesystem.writeFile.*$/m,
  mount,
)
if (!host.includes(mount)) throw new Error("Node host mount is missing")

export interface Example {
  id: string
  label: string
  file: string
  code: string
  guide: string
}

export const embedding: readonly Example[] = [
  {
    id: "quickstart",
    label: "Quickstart",
    file: "app.ts",
    code: block(gettingStarted, "createRuntime("),
    guide: START,
  },
  {
    id: "vite",
    label: "Vite plugin",
    file: "vite.config.ts",
    code: block(gettingStarted, "waffle()"),
    guide: `${DOCS}/guides/bundlers.md`,
  },
  {
    id: "storage",
    label: "OPFS & watch",
    file: "workspace.ts",
    code: storage,
    guide: `${DOCS}/guides/persist-the-filesystem.md`,
  },
  {
    id: "processes",
    label: "Spawn & signals",
    file: "terminal.ts",
    code: terminal,
    guide: `${DOCS}/guides/terminals.md`,
  },
  {
    id: "node",
    label: "Node 26",
    file: "linux.ts",
    code: host,
    guide: `${DOCS}/guides/node-host.md`,
  },
]
export const native: readonly Example[] = [
  {
    id: "cpp",
    label: "C / C++20",
    file: "build.sh",
    code: [block(cpp, "waffle="), block(cpp, "cmake -S")].join("\n\n"),
    guide: `${DOCS}/cpp.md`,
  },
  {
    id: "rust",
    label: "Rust",
    file: "rust.sh",
    code: block(rust, "cargo waffle build"),
    guide: `${DOCS}/sdk/rust.md`,
  },
  {
    id: "wayland",
    label: "Wayland C",
    file: "wayland.sh",
    code: block(wayland, "pkg-config"),
    guide: `${DOCS}/sdk/wayland.md`,
  },
]
