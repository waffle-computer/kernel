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

export const columns = ["Kernel", "User space", "Execution", "Shared state", "Trade-off"] as const
type Comparison = readonly [string, string, string, string, string, string]
export const approaches: readonly Comparison[] = [
  [
    "Whole machine",
    "Guest OS",
    "Guest binaries",
    "Emulate the machine",
    "Inside the VM",
    "Boot a disk image",
  ],
  [
    "Linux in Wasm",
    "Linux as Wasm",
    "Guest binaries",
    "Emulate the user CPU",
    "Linux processes",
    "Translate instructions",
  ],
  [
    "Per-tool WASI shims",
    "Host imports",
    "Wasm modules",
    "Host Wasm engine",
    "Up to each shim",
    "Integrate each tool",
  ],
  [
    "Waffle",
    "POSIX in the host",
    "Wasm processes",
    "Host Wasm engine",
    "One runtime per page",
    "Compile for Wasm",
  ],
]

export const systems = [
  {
    diagram: "fork",
    title: "Processes and terminals",
    text: "Wafflify lets prepared single-threaded programs resume on both sides of fork(). The kernel also runs pthreads and delivers signals to PTY foreground jobs.",
    label: "fork() · pthreads · termios",
    href: `${DOCS}/processes.md`,
  },
  {
    diagram: "storage",
    title: "Files and shared memory",
    text: "Web Locks give one tab a lease on an OPFS volume. Guests use flock and fcntl for files, memfd_create and MAP_SHARED for shared data.",
    label: "OPFS · VFS · 68 KiB lanes",
    href: `${DOCS}/vfs.md`,
  },
  {
    diagram: "socket",
    title: "Sockets and networking",
    text: "AF_UNIX sockets pass descriptors with SCM_RIGHTS. The Rust stack handles TCP, UDP and DNS forwarding. Add @waffle-os/relay for outbound connections.",
    label: "AF_UNIX · TCP · UDP",
    href: `${DOCS}/network.md`,
  },
  {
    diagram: "display",
    title: "Display and graphics",
    text: "WebGL2 presents shared pixels. The WebGPU bridge replays guest commands. The static Wayland C SDK builds clients for a compositor supplied by the OS.",
    label: "SHM · WebGL2 · WebGPU",
    href: `${DOCS}/guides/display-and-gpu.md`,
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
