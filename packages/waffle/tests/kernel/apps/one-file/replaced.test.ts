/** Another Worker starts a program while the page replaces it by one whose contents come later. */
import { expect, test } from "bun:test"
import { ETXTBSY } from "../../../../kernel/abi/wire.ts"
import { Pending } from "../../../../kernel/late/pending.ts"
import { isSameSource, sourceOf } from "../../../../kernel/late/source.ts"
import { Errno, Files, NONE, PAGE_OWNER, Signal } from "../../core.ts"
import { sceneOf } from "../../scene.ts"
import { clear, later, put } from "./changes.ts"
import { patient } from "./other-process.ts"
import { LOOKED_AT, ONE, OTHER, TWO } from "./programs.ts"
import { EXECS, HANG_MS, NOTHING, world } from "./world.ts"

const [, PATH] = EXECS
test(
  "whatever that start came to, the next one runs the new program",
  async () => {
    const [first, second] = [await sourceOf(ONE), await sourceOf(TWO)]
    const { host, run, other, isClean } = await world({ isApart: true })
    const { files, kernel } = host
    const scene = await sceneOf(host)
    const page = new Files(kernel.memory, kernel.at, PAGE_OWNER + 1)
    const contents = async (source: Int32Array) => (isSameSource(source, first) ? ONE : TWO)
    const pending = new Pending(kernel, page, { contents }, (ino, source, bytes) =>
      page.patient(() => page.fillContents(ino, source, bytes)),
    )
    files.questions.tell = (question) => pending.ask(question)

    const ends = new Set<number>()
    for (let step = 0, end = 0; end !== NONE; step++) {
      const dir = `/work/replaced-${step}`
      const one = `${dir}/one`
      await put(other, dir)
      await patient(() => other.unlink(one))
      scene.make([later(one, first, ONE.length)])
      expect(await run(dir, PATH, NOTHING, 0)).toBe(LOOKED_AT)
      end = await run(dir, PATH, () => scene.tryMaking(later(one, second, TWO.length)), step)
      if (end !== NONE) {
        ends.add(end)
        expect(await run(dir, PATH, NOTHING, 0)).toBe(OTHER)
      }
      await clear(other, dir)
      await isClean()
    }
    // Never a mixture of both. In the Worker that gets it, no call is left that could say why it can't run.
    const known: readonly number[] = [LOOKED_AT, OTHER, ETXTBSY, Errno.NOEXEC, Signal.KILL]
    expect(Array.from(ends).filter((end) => !known.includes(end))).toEqual([])
    expect(ends).toContain(Signal.KILL)
  },
  HANG_MS,
)
