import { type CaseId, CaseId as CaseIds } from "./cases.ts"
import type { RemoteTerminal } from "../page/remote.ts"

export const Group = { LOCAL: "local", NETWORK: "network" } as const
export type Group = (typeof Group)[keyof typeof Group]

export interface TargetSpec {
  readonly id: string
  readonly name: string
  readonly group: Group
  readonly storage: string
  /** Page name under /t/ for targets our server hosts. */
  readonly page?: string
  readonly query?: string
  /** A public demo, visited as it is. */
  readonly demo?: { readonly url: string; readonly terminal: RemoteTerminal; readonly promptTimeoutMs: number }
  /** The demo is served from this machine: its URL is a path on the Waffle OS server. */
  readonly hosted?: boolean
  /** Hosted here, except that its programs come from the public package host. */
  readonly livePrograms?: boolean
  readonly bootOnly?: boolean
  readonly coldBoots: number
  readonly timingSessions: number
  /** Start a new page before the guest has started this many processes. */
  readonly maxForks?: number
  /** Cases that never return in this guest. They are timed as failures, and left out of the memory run. */
  readonly hangs?: readonly CaseId[]
}

const XTERM = ".xterm-rows"
export const TARGETS: readonly TargetSpec[] = [
  { id: "home", name: "One-Worker prototype + dash", group: Group.LOCAL, storage: "RAM", page: "home", query: "", coldBoots: 5, timingSessions: 1 },
  { id: "home-second", name: "One-Worker prototype, second instance per fork", group: Group.LOCAL, storage: "RAM", page: "home", query: "borrow=0", coldBoots: 5, timingSessions: 1 },
  { id: "waffle-opfs", name: "Waffle kernel + dash", group: Group.LOCAL, storage: "durable OPFS", page: "waffle", query: "fs=opfs", coldBoots: 5, timingSessions: 2 },
  { id: "waffle-memory", name: "Waffle kernel + dash", group: Group.LOCAL, storage: "RAM", page: "waffle", query: "fs=memory", coldBoots: 5, timingSessions: 2 },
  {
    id: "waffle-os", name: "Waffle OS (bash in Ghostty)", group: Group.LOCAL, storage: "durable OPFS", coldBoots: 5, timingSessions: 0, hosted: true, bootOnly: true,
    demo: { url: "/?shell=console", terminal: { screen: "waffle-os", prompt: String.raw`~ \$$`, dir: "/tmp/wb" }, promptTimeoutMs: 90_000 },
  },
  {
    id: "waffle-os-cdn", name: "Waffle OS, programs from its CDN", group: Group.NETWORK, storage: "durable OPFS", coldBoots: 5, timingSessions: 0, hosted: true, livePrograms: true, bootOnly: true,
    demo: { url: "/?shell=console", terminal: { screen: "waffle-os", prompt: String.raw`~ \$$`, dir: "/tmp/wb" }, promptTimeoutMs: 90_000 },
  },
  { id: "unkernel", name: "unkernel", group: Group.LOCAL, storage: "RAM", page: "unkernel", coldBoots: 5, timingSessions: 2 },
  { id: "v86", name: "v86", group: Group.LOCAL, storage: "RAM", page: "v86", coldBoots: 5, timingSessions: 2 },
  { id: "browserpod", name: "BrowserPod", group: Group.NETWORK, storage: "pod FS, ephemeral", page: "browserpod", coldBoots: 5, timingSessions: 1, maxForks: 44, hangs: [CaseIds.PIPE_MIN] },
  { id: "webcontainers", name: "WebContainers", group: Group.NETWORK, storage: "RAM", page: "webcontainers", coldBoots: 5, timingSessions: 1 },
  {
    id: "webvm", name: "WebVM / CheerpX", group: Group.NETWORK, storage: "IndexedDB overlay", coldBoots: 3, timingSessions: 1,
    demo: { url: "https://webvm.io/", terminal: { screen: XTERM, prompt: String.raw`(user|root)@[\w.-]*:.*[$#]$`, dir: "/tmp/wb" }, promptTimeoutMs: 120_000 },
  },
  {
    id: "jslinux", name: "JSLinux", group: Group.NETWORK, storage: "guest 9p overlay", coldBoots: 3, timingSessions: 1,
    demo: { url: "https://bellard.org/jslinux/vm.html?cpu=x86_64&url=alpine-x86_64.cfg&mem=256", terminal: { screen: "#term_container", prompt: String.raw`localhost:~#$`, dir: "/tmp/wb" }, promptTimeoutMs: 120_000 },
  },
  {
    id: "container2wasm", name: "container2wasm", group: Group.NETWORK, storage: "RAM", coldBoots: 1, timingSessions: 1,
    demo: { url: "https://ktock.github.io/container2wasm-demo/riscv64-debian.html?args=sh&net=none", terminal: { screen: XTERM, prompt: String.raw`(^|\n)\s*#$`, dir: "/tmp/wb" }, promptTimeoutMs: 240_000 },
  },
]
