// Drive Astro's built pages, including static content, motion and keyboard navigation.
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { chromium, firefox, webkit, type Browser, type BrowserType, type Page } from "playwright"
import { checkExamples } from "./check-examples.ts"
import { baseCount, catalog, groups } from "../src/data/catalog.ts"
import { DOCS, GITHUB, SITE_HOME, SOCIAL_CARD, START, WAFFLE_OS_URL } from "../src/home.ts"

const repoRoot = resolve(import.meta.dir, "../..")
const blobPrefix = `${GITHUB}/blob/main/`

const url = process.env.SITE_URL ?? "http://127.0.0.1:4323/"
const origin = new URL(url).origin
const engines: Record<string, BrowserType> = { chromium, firefox, webkit }
const selected = (process.env.ENGINES ?? "chromium").split(",").filter(Boolean)
const viewports = [
  { name: "small", width: 320, height: 680, touch: true, reduce: false },
  { name: "tablet portrait", width: 768, height: 1024, touch: true, reduce: false },
  { name: "laptop", width: 1024, height: 768, touch: false, reduce: false },
  { name: "phone", width: 390, height: 844, touch: true, reduce: false },
  { name: "phone, reduced motion", width: 390, height: 844, touch: true, reduce: true },
  { name: "tablet", width: 820, height: 1180, touch: true, reduce: false },
  { name: "desktop", width: 1440, height: 900, touch: false, reduce: false },
]
type Viewport = (typeof viewports)[number]
/** Generous cap for something that should happen within a few seconds. */
const HANG = 30_000
/** What the filter's first button asks for. */
const ALL_GROUPS = ""

interface Watch {
  errors: string[]
  foreign: string[]
  failed: string[]
}

async function open(browser: Browser, viewport: Viewport, javaScriptEnabled = true) {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    hasTouch: viewport.touch,
    javaScriptEnabled,
    reducedMotion: viewport.reduce ? "reduce" : "no-preference",
  })
  const page = await context.newPage()
  const watch: Watch = { errors: [], foreign: [], failed: [] }
  page.on("pageerror", (error) => watch.errors.push(error.message))
  page.on("console", (message) => {
    if (message.type() === "error") watch.errors.push(message.text())
  })
  page.on("request", (request) => {
    const target = request.url()
    if (!target.startsWith("data:") && new URL(target).origin !== origin) watch.foreign.push(target)
  })
  page.on("requestfailed", (request) =>
    watch.failed.push(`${request.url()} ${request.failure()?.errorText}`),
  )
  page.on("response", (response) => {
    if (response.status() >= 400) watch.failed.push(`${response.url()} ${response.status()}`)
  })
  return { context, page, watch }
}

async function overflowingText(page: Page) {
  return page.evaluate(() => {
    const limit = document.documentElement.clientWidth + 1
    const selector = "h1, h2, h3, p, li, a, dt, dd, span"
    const items = Array.from(document.querySelectorAll<HTMLElement>(selector))
      .filter(
        (element) =>
          !element.closest(
            "pre, .term, .code, .compare-wrap, .api__install, .stage, svg, [aria-hidden='true']",
          ),
      )
      .filter((element) => element.getBoundingClientRect().right > limit)
      .map(
        (element) =>
          `${element.tagName.toLowerCase()}: ${element.textContent?.trim().slice(0, 40)}`,
      )
    if (document.documentElement.scrollWidth > limit) {
      items.push(
        `document scrollWidth ${document.documentElement.scrollWidth} > clientWidth ${document.documentElement.clientWidth}`,
      )
    }
    return items
  })
}

async function brokenLinks(page: Page) {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll("a"))
      .map((link) => link.getAttribute("href") ?? "")
      .filter((href) => {
        if (!href || href === "#") return true
        if (!href.startsWith("#")) return false
        return !document.getElementById(href.slice(1))
      }),
  )
}

async function hrefs(page: Page) {
  return page.evaluate(() => Array.from(document.links, (link) => link.href))
}

/** A snapshot of everything the session changes: the terminal, gauges and block states. */
async function sessionState(page: Page) {
  return page.evaluate(
    () =>
      (document.getElementById("tty")?.innerHTML ?? "") +
      Array.from(document.querySelectorAll(".gauges dd"), (dd) => dd.textContent).join() +
      Array.from(document.querySelectorAll("#plate .cube, #plate .tag"), (node) =>
        node.getAttribute("class"),
      ).join(),
  )
}

/**
 * Tabs through the page. The skip link must come first, and each stop must draw an outline that no
 * clipping ancestor cuts and no other element covers.
 */
async function focusRings(page: Page, label: string) {
  // A fresh load puts the sequential focus starting point at the top of the document.
  await page.goto(url, { waitUntil: "load" })
  const problems: string[] = []
  const links = await page.evaluate(() => document.links.length)
  let stops = 0
  for (; stops < 90; stops++) {
    await page.keyboard.press("Tab")
    const report = await page.evaluate(inspectFocus)
    if (!report) break
    if (stops === 0)
      assert.equal(report.name, "a.skip", `${label}: the first tab stop is ${report.name}`)
    if (report.problem) problems.push(`${report.name}: ${report.problem}`)
    if (stops > 0 && report.name === "a.skip") break
  }
  assert.ok(stops >= links, `${label}: tabbing reached ${stops} stops for ${links} links`)
  assert.deepEqual(problems, [], `${label}: focus rings`)
}

/** Runs in the page: describes the focused element and anything that hides its focus ring. */
function inspectFocus() {
  const element = document.activeElement
  if (!(element instanceof HTMLElement) || element === document.body) return null
  element.scrollIntoView({ block: "center", behavior: "instant" })
  const name = `${element.tagName.toLowerCase()}${element.className ? `.${String(element.className).split(" ")[0]}` : ""}`
  const style = getComputedStyle(element)
  const width = parseFloat(style.outlineWidth)
  if (style.outlineStyle === "none" || width < 2) return { name, problem: "no outline" }
  const reach = width + parseFloat(style.outlineOffset)
  const box = element.getBoundingClientRect()
  const ring = {
    left: box.left - reach,
    top: box.top - reach,
    right: box.right + reach,
    bottom: box.bottom + reach,
  }
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const overflow = getComputedStyle(parent)
    const clip = parent.getBoundingClientRect()
    const clipsX = overflow.overflowX !== "visible"
    const clipsY = overflow.overflowY !== "visible"
    const outX = clipsX && (ring.left < clip.left - 0.5 || ring.right > clip.right + 0.5)
    const outY = clipsY && (ring.top < clip.top - 0.5 || ring.bottom > clip.bottom + 0.5)
    if (outX || outY)
      return {
        name,
        problem: `ring clipped by ${parent.tagName.toLowerCase()}.${parent.className}`,
      }
  }
  const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
  if (hit && !element.contains(hit) && !hit.contains(element)) return { name, problem: "covered" }
  return { name, problem: "" }
}

function headingSlugs(markdown: string): Set<string> {
  const counts = new Map<string, number>()
  const slugs = new Set<string>()
  for (const line of markdown.split("\n")) {
    const match = /^#{1,6}\s+(.+?)\s*$/.exec(line)
    if (!match) continue
    const base = (match[1] ?? "")
      .replace(/`([^`]*)`/g, "$1")
      .toLowerCase()
      .replace(/[^\w\s-]/g, "")
      .trim()
      .replace(/\s+/g, "-")
    if (!base) continue
    const seen = counts.get(base) ?? 0
    counts.set(base, seen + 1)
    slugs.add(seen === 0 ? base : `${base}-${seen}`)
  }
  return slugs
}

function brokenRepoDocLinks(links: readonly string[]): string[] {
  const broken: string[] = []
  for (const href of links) {
    if (!href.startsWith(blobPrefix)) continue
    const [relPath, fragment] = href.slice(blobPrefix.length).split("#")
    if (!relPath) continue
    const fullPath = resolve(repoRoot, relPath)
    if (!existsSync(fullPath)) {
      broken.push(`missing file: ${href}`)
      continue
    }
    if (!fragment || !relPath.endsWith(".md")) continue
    const slugs = headingSlugs(readFileSync(fullPath, "utf8"))
    if (!slugs.has(fragment)) broken.push(`missing fragment #${fragment} in ${relPath}`)
  }
  return broken
}

async function checkControls(page: Page, label: string) {
  const menu = page.locator("#menu")
  if (await menu.isVisible()) {
    await menu.click()
    assert.ok(await page.locator("#links").isVisible())
    await touchTargets(page, label)
    await page.keyboard.press("Escape")
    assert.ok(await page.locator("#links").isHidden())
    await menu.click()
    await page.locator('#links a[href="#api"]').click()
    assert.ok(await page.locator("#links").isHidden())
  }
  await page.locator("#tab-vite").click()
  assert.ok(await page.locator("#panel-vite").isVisible())
  assert.ok(await page.locator("#panel-quickstart").isHidden())
  await page.locator("#tab-vite").focus()
  await page.keyboard.press("ArrowRight")
  assert.ok(await page.locator("#panel-storage").isVisible())
  assert.equal(await page.evaluate(() => document.activeElement?.id), "tab-storage")
  assert.equal(
    await page
      .locator(".code-tabs__ind")
      .first()
      .evaluate((el) => el.getAnimations().length),
    0,
  )

  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          document.body.dataset.clipboard = value
        },
      },
    })
  })
  const install = page.locator(".api__install")
  await install.locator("button").click()
  assert.equal(
    await page.locator("body").getAttribute("data-clipboard"),
    "bun add @waffle-os/runtime",
  )
  await page.locator("#panel-storage button").click()
  assert.equal(
    await page.locator("body").getAttribute("data-clipboard"),
    await page.locator("#panel-storage code").textContent(),
  )
  await page.locator("#tab-storage").press("End")
  assert.ok(await page.locator("#panel-wayland").isVisible())
  assert.equal(await page.locator("#panel-storage [role=status]").textContent(), "")
  await page.locator("#tab-wayland").press("Home")
  assert.ok(await page.locator("#panel-quickstart").isVisible())
  assert.equal(await page.locator(".code-tabs").count(), 1)
  for (const tab of await page.getByRole("tab").all()) {
    await tab.click()
    const panel = page.locator(".code:visible")
    assert.equal(await panel.getAttribute("id"), await tab.getAttribute("aria-controls"))
    assert.equal(
      await panel.locator("pre").evaluate((el) => getComputedStyle(el).whiteSpace),
      "pre",
    )
    assert.deepEqual(await overflowingText(page), [], label)
  }
  await page.locator("#tab-rust").click()
  assert.ok(await page.locator("#panel-rust").isVisible())
  assert.ok(await page.locator("#panel-quickstart").isHidden())

  const guide = readFileSync(resolve(repoRoot, "docs/sdk/rust.md"), "utf8")
  const rust = guide.match(/\x60{3}sh\n(cargo waffle build[\s\S]*?)\n\x60{3}/)?.[1]
  assert.ok(rust)
  assert.equal(await page.locator("#panel-rust code").textContent(), rust)
  await page.locator("#panel-rust button").click()
  assert.equal(await page.locator("body").getAttribute("data-clipboard"), rust)

  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { value: undefined })
  })
  await page.locator("#panel-rust button").click()
  assert.match(await page.locator("#panel-rust [role=status]").innerText(), /Select the code/)
  await checkFilter(page, label)
}

/** Each button leaves exactly the entries that the catalog puts in its group, and the first one shows all again. */
async function checkFilter(page: Page, label: string) {
  const total = catalog.length
  for (const group of Object.keys(groups).concat(ALL_GROUPS)) {
    const expected = catalog
      .filter((entry) => group === ALL_GROUPS || entry.group === group)
      .map(({ name }) => name)
    assert.ok(expected.length > 0, `${label}: no entry in ${group}`)
    await page.locator(`button[data-filter="${group}"]`).click()
    const shown = await page.locator("#bom li:not([hidden]) .package").allTextContents()
    assert.deepEqual(shown, expected, `${label}: filter "${group}"`)
    assert.equal(
      await page.locator("[data-bom-count]").textContent(),
      `${expected.length} of ${total} entries`,
    )
  }
}

/** Names the buttons and links that are too small to touch right now. */
const smallTargets = (page: Page) =>
  page.evaluate(() =>
    Array.from(document.querySelectorAll("button,a"))
      .filter(
        (el) =>
          el.getClientRects().length &&
          (el.getBoundingClientRect().width < 44 || el.getBoundingClientRect().height < 44),
      )
      .map((el) => el.textContent?.trim() || el.id),
  )

/** A pressed button shrinks for a moment, so a small one gets time to have its size again. */
async function touchTargets(page: Page, label: string) {
  const deadline = Date.now() + HANG
  let small = await smallTargets(page)
  while (small.length > 0 && Date.now() < deadline) {
    await Bun.sleep(50)
    small = await smallTargets(page)
  }
  assert.deepEqual(small, [], `${label}: small touch targets`)
}

async function checkLinks(page: Page, label: string) {
  assert.deepEqual(await brokenLinks(page), [], label)
  const links = await hrefs(page)
  assert.equal(GITHUB, "https://github.com/waffle-computer/kernel")
  assert.deepEqual(brokenRepoDocLinks(links), [], label)
  for (const path of [
    "getting-started.md",
    "architecture.md",
    "host-abi.md",
    "status.md",
    "README.md#reference",
    "reference/compatibility.md",
  ]) {
    assert.ok(links.includes(`${DOCS}/${path}`), `${label}: missing ${path}`)
  }
  assert.ok(links.includes(GITHUB))
  assert.equal(await page.locator(".hero__actions a").first().getAttribute("href"), WAFFLE_OS_URL)
  for (const href of links) {
    if (href.includes("/blob/main/docs/")) assert.ok(href.startsWith(`${DOCS}/`), href)
    if (new URL(href).origin === origin) assert.doesNotMatch(new URL(href).pathname, /^\/old(\/|$)/)
  }
  assert.equal(await page.locator('meta[property="og:image"]').getAttribute("content"), SOCIAL_CARD)
  assert.equal(
    await page.locator('meta[name="twitter:image"]').getAttribute("content"),
    SOCIAL_CARD,
  )
  assert.equal(
    await page.locator('meta[name="twitter:card"]').getAttribute("content"),
    "summary_large_image",
  )
}

async function checkContent(page: Page, label: string) {
  assert.deepEqual(await overflowingText(page), [], label)
  await touchTargets(page, label)
  await checkLinks(page, label)
  assert.equal(await page.locator("#plate .floor").count(), 16)
  assert.equal(await page.locator("#tty > div").count(), 8)
  assert.ok(await page.getByText("Demo session").isVisible())
  assert.equal(await page.locator("#details .detail__plate svg").count(), 4)
  assert.equal(await page.locator(".compare tbody tr").count(), 5)
  assert.match(await page.locator(".compare__waffle").innerText(), /Waffle/)
  assert.match(await page.locator(".measure").innerText(), /313 KB on first load/)
  assert.match(await page.locator(".measure").innerText(), /428 KB gzip Wafflify/)
  assert.equal(await page.locator("#links .btn").getAttribute("href"), START)
  assert.equal(await page.locator(".compare thead th").count(), 6)
  assert.ok(await page.locator(".compare thead").isVisible())
  const git = page
    .locator("#bom li")
    .filter({ has: page.getByText("@waffle-os/git-wasi", { exact: true }) })
  assert.equal(await git.locator(".license").textContent(), "GPL-2.0-only")
  assert.ok(await git.locator(".license").isVisible())
  const base = await page.locator("#bom li").first().innerText()
  assert.ok(base.includes(`${baseCount} commands`), `${label}: ${base}`)
}

async function checkHome(browser: Browser, engine: string, viewport: Viewport) {
  const label = `${engine} ${viewport.name} /`
  const { context, page, watch } = await open(browser, viewport)
  try {
    await page.goto(url, { waitUntil: "load" })
    await page.evaluate(() => document.fonts.ready)
    await checkContent(page, label)
    if (viewport.reduce) await checkStill(page)
    if (viewport.name === "desktop") await checkMotion(page)
    await checkControls(page, label)
    if (viewport.name === "desktop") await focusRings(page, label)
    assert.deepEqual(watch.errors, [], label)
    assert.deepEqual(watch.failed, [], label)
    assert.deepEqual(watch.foreign, [], label)
    console.log(`${label}: ok`)
  } finally {
    await context.close()
  }
}

async function checkStill(page: Page) {
  assert.equal(await page.locator("#plate .cube.on:not(.shell)").count(), 3)
  assert.equal(await page.locator("#plate .pipe.on").count(), 2)
  assert.equal(await page.evaluate(() => document.getAnimations().length), 0)
  assert.ok(await page.locator("#pause").isHidden())
}

async function checkMotion(page: Page) {
  const pause = page.locator("#pause")
  await page.locator("#stage:not(.paused)").waitFor()
  await page.locator("#plate .comet").first().waitFor({ state: "attached", timeout: HANG })
  await pause.click()
  await page.locator("#stage.paused").waitFor()
  assert.equal(await pause.getAttribute("aria-label"), "Play animations")
  await page.locator("#details").scrollIntoViewIfNeeded()
  assert.equal(await page.locator("#details .detail__plate.paused").count(), 4)
  const frozen = await sessionState(page)
  await page.locator("#stage").scrollIntoViewIfNeeded()
  assert.equal(await sessionState(page), frozen)
  await pause.click()
  assert.equal(await pause.getAttribute("aria-label"), "Pause animations")
  await page.locator("#details").scrollIntoViewIfNeeded()
  await page.locator("#stage.paused").waitFor()
  const offscreen = await sessionState(page)
  await Promise.all(
    [
      "#detail-D .comet",
      "#detail-A .cube.done",
      "#detail-B .tick.read",
      "#detail-C .cube.wait",
    ].map((selector) =>
      page.locator(selector).first().waitFor({ state: "attached", timeout: HANG }),
    ),
  )
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.locator("#detail-D.paused").waitFor()
  assert.equal(await page.evaluate(() => document.getAnimations().length), 0)
  assert.equal(await sessionState(page), offscreen)
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.emulateMedia({ reducedMotion: "no-preference" })
  await page.locator("#stage:not(.paused)").waitFor()
  await page.waitForFunction(
    () =>
      document.querySelector("#tty > div:last-child")?.textContent?.includes("cat fork.py") &&
      document.querySelector("#count")?.textContent === "2" &&
      document.querySelector("#pipes")?.textContent === "0" &&
      document.querySelectorAll("#plate .cube.on").length === 2,
    undefined,
    { timeout: HANG },
  )
  const plate = page.locator("#plate svg")
  const desktop = await plate.getAttribute("viewBox")
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForFunction(
    (before) => document.querySelector("#plate svg")?.getAttribute("viewBox") !== before,
    desktop,
  )
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.waitForFunction(
    (before) => document.querySelector("#plate svg")?.getAttribute("viewBox") === before,
    desktop,
  )
}

async function checkStatic(browser: Browser, engine: string, compile: boolean) {
  const { context, page, watch } = await open(browser, viewports[0]!, false)
  try {
    await page.goto(url)
    await checkContent(page, engine)
    await checkStill(page)
    assert.equal(await page.locator(".code:visible").count(), 7)
    assert.equal(await page.locator("#details svg:visible").count(), 4)
    assert.equal(await page.locator("#bom li:visible").count(), catalog.length)
    assert.equal(await page.locator("button:visible").count(), 0)
    assert.deepEqual(watch.foreign, [])
    if (compile) {
      const ts = await page.locator('pre[data-language="ts"] code').allTextContents()
      assert.equal(ts.length, 4)
      await checkExamples(ts)
      const card = await page.request.get(new URL("/og.png", url).href)
      assert.equal(card.status(), 200)
      const png = await card.body()
      assert.equal(png.readUInt32BE(16), 1200)
      assert.equal(png.readUInt32BE(20), 630)
    }
  } finally {
    await context.close()
  }
}

async function checkMissing(browser: Browser, engine: string, viewport: Viewport) {
  const label = `${engine} ${viewport.name} missing page`
  const { context, page, watch } = await open(browser, viewport)
  try {
    const response = await page.goto(new URL("no-such-page/", url).href, { waitUntil: "load" })
    assert.equal(response?.status(), 404, `${label}: status ${response?.status()}`)
    // The previous landing page was removed; its address answers the designed 404 directly.
    const removed = await page.request.get(new URL("old/", url).href, { maxRedirects: 0 })
    assert.equal(removed.status(), 404, `${label}: /old/ status ${removed.status()}`)
    assert.ok(
      (await removed.text()).includes("<title>Page not found"),
      `${label}: /old/ is not the designed 404 page`,
    )
    const page404 = await page.evaluate(() => ({
      lang: document.documentElement.lang,
      title: document.title,
      heading: document.querySelector("h1")?.textContent ?? "",
      links: Array.from(document.links, (link) => link.getAttribute("href")),
    }))
    assert.equal(page404.lang, "en", `${label}: lang`)
    assert.ok(page404.title.includes("not found"), `${label}: title ${page404.title}`)
    assert.ok(page404.heading.length > 0, `${label}: no heading`)
    assert.ok(page404.links.includes(SITE_HOME), `${label}: no link to ${SITE_HOME}`)
    assert.ok(page404.links.includes(START), `${label}: no Getting started link`)
    assert.deepEqual(await overflowingText(page), [], `${label}: text spills past the right edge`)
    // Chromium logs the document's own 404 status as a console error; that status is the point.
    const unexpected = watch.errors.filter((text) => !text.includes("status of 404"))
    assert.deepEqual(unexpected, [], `${label}: browser errors`)
    assert.deepEqual(watch.foreign, [], `${label}: requests to another origin`)
    // The missing document's own 404 is the point; nothing the 404 page loads may fail.
    const broken = watch.failed.filter((entry) => !entry.includes("no-such-page/"))
    assert.deepEqual(broken, [], `${label}: failed requests`)
    console.log(`${label}: ok`)
  } finally {
    await context.close()
  }
}

async function checkEngine(engine: string, failures: string[]) {
  const browser = await engines[engine]!.launch()
  try {
    await checkStatic(browser, engine, engine === selected[0])
    for (const viewport of viewports) {
      for (const check of [checkHome, checkMissing]) {
        await check(browser, engine, viewport).catch((error: unknown) =>
          failures.push(
            engine +
              " " +
              viewport.name +
              " " +
              (error instanceof Error ? error.stack : String(error)),
          ),
        )
      }
    }
  } finally {
    await browser.close()
  }
}

const failures: string[] = []
for (const engine of selected) {
  assert.ok(engines[engine], `Unknown engine ${engine}`)
  await checkEngine(engine, failures)
}
assert.deepEqual(failures, [], `Site smoke check failed:\n${failures.join("\n")}`)
