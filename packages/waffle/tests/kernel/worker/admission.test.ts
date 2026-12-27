/** A large program that nobody vouches for is prepared in a Worker of its own. */
import { expect, test } from "bun:test"
import { AdmissionOffice } from "../../../kernel/worker/admission/office.ts"
import { admitted } from "../../../kernel/worker/admission/admitted.ts"
import { withSection } from "../../../kernel/worker/pack.ts"
import { bootReleased } from "../check.ts"
import { testReleased } from "../program-tests.ts"
import { sceneOf } from "../scene.ts"
import { sh } from "../../../kernel/worker/driver.ts"
import { large } from "./hog-programs.ts"

/** The store in memory takes 16 MiB, for both of them. */
const LARGE = 5 << 20
const start = (): Worker =>
  new Worker(new URL("../../../kernel/worker/admission/worker.ts", import.meta.url).href, {
    type: "module",
  })
const thrownBy = (work: () => unknown): unknown => {
  try {
    return work()
  } catch (error) {
    return error
  }
}
const broken = (bytes: number): Uint8Array => large(bytes).fill(0xff, bytes >> 1)

testReleased(
  "a large program runs, a broken one does not, and others have their turns meanwhile",
  async () => {
    const office = new AdmissionOffice(start)
    let sent = 0
    const host = await bootReleased({
      diagnostic: () => {},
      away: (source, checked) => {
        sent++
        return office.prepare(source, checked)
      },
    })
    const { root } = await sceneOf(host)
    root.mkdir("/work")
    root.put("/work/good", large(LARGE), 0o755)
    root.put("/work/bad", broken(LARGE), 0o755)
    root.put("/work/small", large(1000), 0o755)
    let turns = 0
    const counting = setInterval(() => turns++, 1)
    const status = async (name: string): Promise<string> =>
      (await sh(host, `/work/${name} 2>/dev/null; echo $?`)).out
    expect(await Promise.all([status("good"), status("bad"), status("good")])).toEqual([
      "0\n",
      "2\n",
      "0\n",
    ])
    clearInterval(counting)
    expect(turns).toBeGreaterThan(8)
    expect(sent).toBe(2)
    expect(await status("small")).toBe("0\n")
    expect(sent).toBe(2)
  },
  60_000,
)

testReleased(
  "the page hears why a prepared program is refused, but not when there was only no memory for it",
  async () => {
    const problems: string[] = []
    const failures = [new RangeError("no memory"), new WebAssembly.CompileError("refused")]
    const host = await bootReleased({
      diagnostic: () => {},
      complain: (problem) => void problems.push(problem),
      away: async (source) => {
        // The bytes go to the other Worker, and none stay.
        structuredClone(source, { transfer: [source.buffer] })
        throw failures.shift()
      },
    })
    const last = new TextEncoder().encode('{"waffle":"prepared"}')
    host.files.makeDirs("/work")
    await host.files.put("/work/copy", withSection(large(1 << 18), "waffle.start", last), 0o755)
    const heardAfter = async (): Promise<number> => {
      await sh(host, "/work/copy 2>/dev/null")
      return problems.length
    }
    expect([await heardAfter(), await heardAfter(), await heardAfter()]).toEqual([0, 1, 1])
    expect(problems[0]).toContain("prepared for another version")
  },
)

test("who waits for a Worker that breaks down is told, and the next one gets a new Worker", async () => {
  let started = 0
  const office = new AdmissionOffice(() => {
    started++
    return started === 1 ? new Worker("data:text/javascript,throw new Error()") : start()
  })
  const [first, second] = await Promise.allSettled([
    office.prepare(large(1000), false),
    office.prepare(large(1000), false),
  ])
  expect([first.status, second.status]).toEqual(["rejected", "fulfilled"])
})

testReleased(
  "the check of a program that was killed before anybody asked for it holds nobody up",
  async () => {
    let started = 0
    const office = new AdmissionOffice(() => {
      started++
      return start()
    })
    const host = await bootReleased({
      diagnostic: () => {},
      away: (source, checked, signal) => office.prepare(source, checked, signal),
    })
    const { root } = await sceneOf(host)
    root.mkdir("/work")
    root.put("/work/good", large(LARGE), 0o755)
    // Before its check a Worker finds out whether the page vouches for it.
    const { vouched } = host.image
    const numberOf = vouched.numberOf.bind(vouched)
    const killed = Promise.withResolvers<void>()
    vouched.numberOf = async (bytes) => {
      root.put("/work/looks", new Uint8Array(0))
      await killed.promise
      return numberOf(bytes)
    }
    const kills =
      "/work/good & until test -e /work/looks; do sleep 0.01; done; kill -9 $!; wait $!; echo $?"
    expect(await sh(host, kills)).toMatchObject({ out: "137\n" })
    killed.resolve()
    await Bun.sleep(1)
    expect(started).toBe(0)
    expect(await sh(host, "/work/good; echo $?")).toMatchObject({ out: "0\n" })
    expect(started).toBe(1)
  },
  60_000,
)

test("without memory to prepare it, a program is not called wrong", () => {
  const source = large(1000)
  const failing = (error: unknown) => () =>
    admitted(
      source,
      () => {
        throw error
      },
      false,
    )
  const full = new RangeError("Array buffer allocation failed")
  expect(thrownBy(failing(full))).toBe(full)
  // Firefox throws nothing but this text.
  expect(thrownBy(failing("out of memory"))).toBe("out of memory")
  expect(thrownBy(failing(new Error("no such number")))).toBeInstanceOf(WebAssembly.CompileError)
})
