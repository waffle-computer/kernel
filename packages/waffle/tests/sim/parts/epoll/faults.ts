import { ThreadProperty } from "../../engine.ts"
import { fault } from "../../lock/changes.ts"
import { Source } from "../changes.ts"
import { PartProperty } from "../rules.ts"
import { EpollProperty } from "./rules.ts"

const { EPOLL, KERNEL } = Source
const { TELLS } = EpollProperty

export const faults = [
  fault(
    "row-of-a-watch-emptied-without-a-note",
    TELLS,
    EPOLL,
    "    kernel.clear(row + 1, row + W.WORDS)\n",
    "    words.fill(0, row + 1, row + W.WORDS)\n",
  ),
  fault(
    "neighbour-on-the-list-changed-without-a-note",
    PartProperty.TABLES,
    EPOLL,
    "    if (next) kernel.set(this.linkOn(next, head) + Link.Previous, previous)\n",
    "    if (next) words[this.linkOn(next, head) + Link.Previous] = previous\n",
  ),
  fault(
    "told-again-although-nothing-changed",
    TELLS,
    EPOLL,
    "      else if (news !== 0 && !(events & EpollBit.ET)) this.ready(watch)\n",
    "      else if (news !== 0) this.ready(watch)\n",
  ),
  fault(
    "one-shot-that-is-told-again",
    TELLS,
    EPOLL,
    "      if (news !== 0 && events & EpollBit.ONESHOT) kernel.set(at + W.Events, events & SETTINGS)\n      // It is told again as long as it is so. Otherwise it waits for the next change.\n      else if",
    "      if",
  ),
  fault(
    "new-watch-without-a-look-for-bytes",
    TELLS,
    EPOLL,
    "    if (this.newsOf(row, slot) !== 0) this.ready(watch)\n    return 0\n",
    "    return 0\n",
  ),
  fault(
    "nobody-looks-again-after-a-death",
    TELLS,
    KERNEL,
    "    this.wakeEveryone()\n    if (this.handles?.mayReap) await this.handles.reapLater()\n",
    "    if (this.handles?.mayReap) await this.handles.reapLater()\n",
  ),
  fault(
    "news-without-a-call",
    ThreadProperty.PROGRESS,
    EPOLL,
    "    kernel.set(epoll + E.LastReady, watch)\n    kernel.wakeWaiters(epoll + E.Wait)\n",
    "    kernel.set(epoll + E.LastReady, watch)\n",
  ),
]
