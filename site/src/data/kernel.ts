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
    "POSIX in the host",
    "Wasm processes",
    "Host Wasm engine",
    "One runtime per page",
    "Core plus services and programs on demand",
  ],
]

export const systems = [
  {
    diagram: "A",
    title: "Processes and terminals",
    text: "Wafflify saves the continuation at fork() so a prepared single-threaded program resumes in both parent and child. Waffle also runs pthreads and delivers signals to foreground jobs on PTYs.",
    label: "fork() · signals · PTYs",
    href: `${DOCS}/processes.md`,
  },
  {
    diagram: "B",
    title: "Files and shared memory",
    text: "The kernel serves memory and OPFS volumes over 68 KiB shared buffers. Web Locks give one tab an exclusive OPFS lease. Guests lock files with flock or fcntl and share data with memfd_create and MAP_SHARED.",
    label: "VFS · OPFS · locks",
    href: `${DOCS}/vfs.md`,
  },
  {
    diagram: "C",
    title: "Pipes and Unix sockets",
    text: "Each pipe uses a 64 KiB shared-memory ring. Writers wait when it fills. AF_UNIX streams pass file descriptors with SCM_RIGHTS and report peer credentials through SO_PEERCRED.",
    label: "Pipes · AF_UNIX",
    href: `${DOCS}/unix-sockets.md`,
  },
  {
    diagram: "D",
    title: "Network and display",
    text: "Previews reach guest servers through a service worker. The translated Rust stack loads on demand for TCP, UDP and DNS. Add @waffle-os/relay for outbound connections.",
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
  ["macOS Safari", "Native Safari runs of the WASI thread suite"],
  ["iPhone Simulator Safari", "Thread tests with iOS shared memory limits"],
  ["Node 26", "Worker threads, PTYs and host directory mounts on Linux"],
] as const

export const next = [
  "Fork from multithreaded programs",
  "Upstream Git by default",
  "Waffle OS compositor and waffle-wgpu",
  "Optional JSPI suspension",
] as const
