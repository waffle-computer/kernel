import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { cpus, hostname, totalmem } from "node:os"
import { join } from "node:path"
import { chromium, firefox, webkit, type Browser, type BrowserContext } from "playwright"
import { BrowserEngine, type HostMetadata, type ProcessMemorySample } from "./types.ts"

const MAX_TMPDIR_BYTES = 48
const DEFAULT_PLAYWRIGHT_CACHE = "/work/cache/ms-playwright"

export function ensurePlaywrightEnv(): void {
  if (!process.env.PLAYWRIGHT_BROWSERS_PATH) {
    process.env.PLAYWRIGHT_BROWSERS_PATH = DEFAULT_PLAYWRIGHT_CACHE
  }
}

export function createShortTmpDir(prefix = "ws-"): string {
  const root = "/work/tmp"
  const dir = mkdtempSync(join(root, prefix))
  if (Buffer.byteLength(dir) > MAX_TMPDIR_BYTES) {
    rmSync(dir, { recursive: true, force: true })
    throw new Error(`TMPDIR ${dir} exceeds ${MAX_TMPDIR_BYTES} bytes`)
  }
  return dir
}

export function captureHeavyRunnerStatus(): string {
  try {
    return execFileSync("bun", ["/work/heavy-runner/current/status.js"], {
      encoding: "utf8",
      timeout: 5000,
    }).trim()
  } catch (error) {
    return `unavailable: ${String(error)}`
  }
}

export function readLoadAvg(): string {
  try {
    return readFileSync("/proc/loadavg", "utf8").trim()
  } catch {
    return "unavailable"
  }
}

export function collectHostMetadata(waffleCheckoutPath: string): HostMetadata {
  const cpuList = cpus()
  const osInfo = execFileSync("uname", ["-srm"], { encoding: "utf8" }).trim()
  const head = execFileSync("git", ["-C", waffleCheckoutPath, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim()
  const dirty =
    execFileSync("git", ["-C", waffleCheckoutPath, "status", "--porcelain"], {
      encoding: "utf8",
    }).trim().length > 0
  return {
    timestampUtc: new Date().toISOString(),
    hostname: hostname(),
    os: osInfo,
    arch: process.arch,
    cpuModel: cpuList[0]?.model ?? "unknown",
    cpuLogicalCores: cpuList.length,
    totalMemoryBytes: totalmem(),
    bunVersion: Bun.version,
    loadAvgBefore: readLoadAvg(),
    heavyRunnerStatusBefore: captureHeavyRunnerStatus(),
    waffleCheckoutPath,
    waffleHeadSha: head,
    waffleDirty: dirty,
  }
}

function listDescendantPids(rootPid: number): number[] {
  const seen = new Set<number>([rootPid])
  const queue = [rootPid]
  while (queue.length > 0) {
    const pid = queue.pop()!
    const children = readChildrenPids(pid)
    for (const child of children) {
      if (seen.has(child)) continue
      seen.add(child)
      queue.push(child)
    }
  }
  return Array.from(seen)
}

function readChildrenPids(pid: number): number[] {
  try {
    const text = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim()
    if (!text) return []
    return text
      .split(/\s+/)
      .map((item) => Number(item))
      .filter((value) => Number.isInteger(value) && value > 0)
  } catch {
    return []
  }
}

function readProcSmapsKb(pid: number): { rssKb: number; pssKb: number } {
  try {
    const text = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8")
    const rssMatch = /^Rss:\s+(\d+)\s+kB/m.exec(text)
    const pssMatch = /^Pss:\s+(\d+)\s+kB/m.exec(text)
    return {
      rssKb: rssMatch ? Number(rssMatch[1]) : 0,
      pssKb: pssMatch ? Number(pssMatch[1]) : 0,
    }
  } catch {
    return { rssKb: 0, pssKb: 0 }
  }
}

function readProcComm(pid: number): string {
  try {
    return readFileSync(`/proc/${pid}/comm`, "utf8").trim()
  } catch {
    return ""
  }
}

function isBrowserProcessComm(comm: string): boolean {
  const low = comm.toLowerCase()
  return (
    low.includes("chrome") ||
    low.includes("chromium") ||
    low.includes("headless") ||
    low.includes("firefox") ||
    low.includes("webkit") ||
    low.includes("wpe") ||
    low.includes("mini")
  )
}

export function measureProcessTreeMemory(rootPid: number | undefined): {
  rssBytes: number
  pssBytes: number
} | undefined {
  if (process.platform !== "linux") return undefined
  const pids = rootPid ? listDescendantPids(rootPid) : listDescendantPids(process.pid).filter((p) => isBrowserProcessComm(readProcComm(p)))
  if (pids.length === 0) return undefined
  let rssKb = 0
  let pssKb = 0
  for (const pid of pids) {
    const stats = readProcSmapsKb(pid)
    rssKb += stats.rssKb
    pssKb += stats.pssKb
  }
  return { rssBytes: rssKb * 1024, pssBytes: pssKb * 1024 }
}

export function getBrowserPid(browser: Browser): number | undefined {
  const proc = (browser as unknown as { process?: () => { pid?: number } | null }).process?.()
  return proc?.pid
}

export async function launchEngineBrowser(
  engine: BrowserEngine,
  tmpDir: string,
  extraChromiumArgs: readonly string[] = [],
): Promise<{
  browser?: Browser
  context: BrowserContext
  version: string
  rootPid?: number
  close: () => Promise<void>
}> {
  ensurePlaywrightEnv()
  const env = { ...process.env, TMPDIR: tmpDir, TMP: tmpDir, TEMP: tmpDir }
  if (engine === BrowserEngine.WEBKIT) {
    // WebKit needs a persistent context for OPFS.
    const profileDir = mkdtempSync(join(tmpDir, "wk-"))
    const context = await webkit.launchPersistentContext(profileDir, {
      headless: true,
      env,
    })
    const version = context.browser()?.version() ?? "webkit-unknown"
    return {
      context,
      version,
      close: async () => {
        await context.close().catch(() => {})
        rmSync(profileDir, { recursive: true, force: true })
      },
    }
  }
  const launcher = engine === BrowserEngine.CHROMIUM ? chromium : firefox
  const args =
    engine === BrowserEngine.CHROMIUM
      ? ["--disable-dev-shm-usage", "--enable-features=SharedArrayBuffer"].concat(extraChromiumArgs)
      : undefined
  const browser = await launcher.launch({ headless: true, env, args })
  const context = await browser.newContext()
  const rootPid = getBrowserPid(browser)
  return {
    browser,
    context,
    version: browser.version(),
    rootPid,
    close: async () => {
      await context.close().catch(() => {})
      await browser.close().catch(() => {})
    },
  }
}

export async function launchPersistentChromium(
  tmpDir: string,
  extraChromiumArgs: readonly string[] = [],
): Promise<{
  context: BrowserContext
  version: string
  rootPid?: number
  profileDir: string
  close: () => Promise<void>
}> {
  ensurePlaywrightEnv()
  const env = { ...process.env, TMPDIR: tmpDir, TMP: tmpDir, TEMP: tmpDir }
  const profileDir = mkdtempSync(join(tmpDir, "chr-"))
  const args = ["--disable-dev-shm-usage", "--enable-features=SharedArrayBuffer"].concat(extraChromiumArgs)
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: true,
    env,
    args,
    viewport: { width: 1280, height: 800 },
  })
  const browser = context.browser()
  const version = browser?.version() ?? "chromium-unknown"
  const rootPid = browser ? getBrowserPid(browser) : undefined
  return {
    context,
    version,
    rootPid,
    profileDir,
    close: async () => {
      await context.close().catch(() => {})
      rmSync(profileDir, { recursive: true, force: true })
    },
  }
}

export async function sampleBrowserMemory(
  page: import("playwright").Page,
  rootPid: number | undefined,
  baselineBlankPssBytes?: number,
): Promise<ProcessMemorySample> {
  const tree = measureProcessTreeMemory(rootPid)
  const pageMetrics = await page
    .evaluate(async () => {
      const perf = performance as unknown as {
        memory?: { usedJSHeapSize: number; totalJSHeapSize: number }
        measureUserAgentSpecificMemory?: () => Promise<{ bytes: number }>
      }
      let uaSpecificMemoryBytes: number | undefined
      if (perf.measureUserAgentSpecificMemory && globalThis.crossOriginIsolated) {
        try {
          uaSpecificMemoryBytes = (await perf.measureUserAgentSpecificMemory()).bytes
        } catch {
          uaSpecificMemoryBytes = undefined
        }
      }
      return {
        jsHeapUsedBytes: perf.memory?.usedJSHeapSize,
        jsHeapTotalBytes: perf.memory?.totalJSHeapSize,
        uaSpecificMemoryBytes,
      }
    })
    .catch(() => ({}))
  const deltaPssBytes =
    tree && baselineBlankPssBytes !== undefined
      ? Math.max(0, tree.pssBytes - baselineBlankPssBytes)
      : undefined
  return {
    ...pageMetrics,
    browserTreeRssBytes: tree?.rssBytes,
    browserTreePssBytes: tree?.pssBytes,
    baselineBlankPssBytes,
    deltaPssBytes,
  }
}
