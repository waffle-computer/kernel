/** The cases of `repaired.ts` about files: how much room they take, and what a caller may ask about them. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { ENXIO, Open } from "../../../kernel/abi/wire.ts"
import { Errno } from "../core.ts"
import { Program } from "./program.ts"
import { ColdFile } from "./cold-file.ts"
import { type Cases } from "./findings.ts"
import { access, blocksOf, close, fillAt, fstat, open, resize, stat } from "./programs.ts"

const [PAGE, MEGABYTE] = [4096, 1024 * 1024]
/** `stat` counts 512 bytes. */
const PAGE_BLOCKS = 8
/** Of the pages of a file so many have their places in the inode, and so many more in the first page of its map. */
const [DIRECT, MAPPED] = [7, 1024]
const HOLES = "/open/holes"
/** For `stat` of a link, and not of what it leads to. */
const ITSELF = 0

export const fileCases: Cases = {
  "an unsupported device has no driver to open"(f) {
    // TypeScript treats an unknown device as a source of zeros.
    const h = new Hand(false)
    const program = new Program(h)
    const path = "/open/unknown"
    f.equal("device", h.world.files.device(path, 1 << 20), 0)
    f.equal("open", program.open(path), ENXIO)
    f.equal("only its name", program.open(path, 0, 0, Open.PATH), 0)
    f.isWhole(h)
  },
  "a hole takes no room"(f) {
    const h = new Hand(false)
    const fd = open(h, HOLES, Open.CREAT)
    const has = (when: string, pages: number): void => {
      for (const errno of [fstat(h, fd), stat(h, HOLES)]) {
        f.equal(`stat ${when}`, errno, 0)
        f.equal(`its blocks ${when}`, blocksOf(h), pages * PAGE_BLOCKS)
      }
    }
    const put = (page: number): void =>
      f.equal(`write page ${page}`, fillAt(h, fd, page * PAGE, 1), 0)
    f.equal("make it long", resize(h, fd, 16 * MEGABYTE), 0)
    has("without contents", 0)
    // The last place of the inode, and the first and the last ones of each kind of page that has places.
    const [first, second] = [DIRECT, DIRECT + MAPPED]
    const places = [
      0,
      DIRECT - 1,
      first,
      first + 1,
      second - 1,
      second,
      second + MAPPED - 1,
      second + MAPPED,
    ]
    places.forEach((page, i) => {
      put(page)
      has(`with page ${page}`, i + 1)
    })
    f.equal("cut it behind a page of the map", resize(h, fd, second * PAGE), 0)
    has("up to there", 5)
    f.equal("cut it in a page", resize(h, fd, (first + 1) * PAGE + 1), 0)
    has("with a part of that page", 4)
    f.equal("cut it to one byte", resize(h, fd, 1), 0)
    has("with one byte", 1)
    f.equal("close", close(h, fd), 0)
    f.isWhole(h)
  },
  "a page that only the disk has takes room, and a hole beside it none"(f) {
    const h = new Hand(true)
    const fd = open(h, HOLES, Open.CREAT)
    f.equal("write behind a hole", fillAt(h, fd, 2 * PAGE, PAGE), 0)
    const isThere = new ColdFile(h, HOLES, 2)
    f.isTrue("nobody asks for the page before", !isThere.isAsked)
    f.equal("stat", stat(h, HOLES), 0)
    f.equal("its blocks", blocksOf(h), PAGE_BLOCKS)
    f.isTrue("nobody asks for the page then", !isThere.isAsked)
  },
  "a link takes no room"(f) {
    const h = new Hand(false)
    f.equal("stat", stat(h, "/l1", ITSELF), 0)
    f.equal("its blocks", blocksOf(h), 0)
  },
  "nobody can ask for a right that isn't there, whether the file is there or not"(f) {
    const h = new Hand(false)
    for (const path of ["/etc/passwd", "/etc/missing"])
      for (const mode of [8, 15, -1])
        f.equal(`${path}, ${mode}`, access(h, path, mode), Errno.INVAL)
    f.equal("all that there are", access(h, "/bin/tool", 7), 0)
  },
}
