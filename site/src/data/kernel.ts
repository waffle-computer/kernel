import { DOCS, GITHUB, START, WAFFLE_OS_URL } from "../home"

export const sections = {
  why: "Architecture",
  kernel: "Kernel",
  api: "Embed & build",
  userland: "Software",
  status: "Compatibility",
} as const

export const footer = {
  "Getting started": START,
  Architecture: `${DOCS}/architecture.md`,
  "Host ABI": `${DOCS}/host-abi.md`,
  Reference: `${DOCS}/README.md#reference`,
  Status: `${DOCS}/status.md`,
  Compatibility: `${DOCS}/reference/compatibility.md`,
  "Waffle OS": WAFFLE_OS_URL,
  GitHub: GITHUB,
  "Font licenses": "/assets/FONTS-LICENSE.txt",
} as const

export const columns = [
  "Kernel",
  "User space",
  "Execution",
  "Shared state",
  "Footprint / model",
] as const
type Comparison = readonly [string, string, string, string, string, string]
export const approaches: readonly Comparison[] = [
  [
    "Whole-machine emulators (v86, QEMU)",
    "Guest OS",
    "Guest binaries",
    "Emulated CPU and devices",
    "Inside the VM",
    "Emulator and guest image",
  ],
  [
    "Linux in Wasm + CPU emulator (unkernel)",
    "Linux as Wasm",
    "ARM64 binaries",
    "Emulated user CPU",
    "Linux processes",
    "Kernel, emulator and Linux files",
  ],
  [
    "Linux in Wasm + Wasm userland (WasmLinux)",
    "Linux as Wasm",
    "Wasm programs",
    "Host Wasm engine",
    "Linux processes",
    "Kernel and recompiled userland",
  ],
  [
    "Per-tool WASI shims",
    "Host imports",
    "Wasm modules",
    "Host Wasm engine",
    "Up to each shim",
    "Shim and module per tool",
  ],
  [
    "Waffle",
    "Rust core in Wasm",
    "Wasm processes",
    "Host Wasm engine",
    "One runtime per page",
    "Shared kernel tables and reusable Workers",
  ],
]

export const systems = [
  {
    diagram: "A",
    title: "Processes and terminals",
    text: "A prepared program can fork. Only the calling thread resumes in the child. Waffle also runs pthreads and delivers signals to foreground jobs on PTYs.",
    label: "fork() · signals · PTYs",
    href: `${DOCS}/processes.md`,
  },
  {
    diagram: "B",
    title: "Files and shared memory",
    text: "Programs share a file cache. A disk Worker saves one volume per workspace. Web Locks give one tab an exclusive OPFS lease. Guests lock files with flock or fcntl.",
    label: "VFS · OPFS · locks",
    href: `${DOCS}/vfs.md`,
  },
  {
    diagram: "C",
    title: "Pipes and Unix sockets",
    text: "A pipe carries one stream. A blocking writer waits for room. Unix sockets carry bytes. This release does not support shared memory between programs, file descriptors in socket messages or readRects.",
    label: "Pipes · AF_UNIX",
    href: `${DOCS}/unix-sockets.md`,
  },
  {
    diagram: "D",
    title: "Network and display",
    text: "Previews reach guest servers through a service worker. Programs share loopback TCP and UDP. The page can grant outbound TCP and DNS.",
    label: "TCP · WebGL2 · WebGPU",
    href: `${DOCS}/network.md`,
    display:
      "WebGL2 presents pixels and WebGPU replays commands. The static Wayland C SDK builds clients for an OS compositor.",
  },
] as const

export const hosts = [
  ["Chromium", "OPFS persistence, process recycling and network previews"],
  ["Firefox", "Filesystem, process and loopback socket suites"],
  ["WebKit", "Storage, processes and single-file workers in Playwright"],
  ["Safari", "Requires JSPI and shared memory. Check the WebKit storage warning."],
  ["Node 26", "Worker threads, PTYs and host directory mounts on Linux"],
] as const

export const next = [
  "Use a program build that matches the runtime",
  "Serve Wasm files with compression",
  "Check JSPI before starting a runtime",
  "Sync important changes before leaving the page",
] as const
