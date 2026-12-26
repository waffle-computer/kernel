import { ThreadProperty } from "../../engine.ts"
import { fault } from "../../lock/changes.ts"
import { Source } from "../changes.ts"
import { PartProperty } from "../rules.ts"
import { EpollProperty } from "./rules.ts"

const { EPOLL } = Source
const { ANSWERS, TELLS } = EpollProperty

export const faults = [
  fault("told-of-more-than-it-asked-for", TELLS, EPOLL, "watch && count < most;", "watch;"),
  fault(
    "one-shot-used-up-without-a-note",
    TELLS,
    EPOLL,
    "kernel.set(at + W.Events, events & SETTINGS)",
    "words[at + W.Events] = events & SETTINGS",
  ),
  fault(
    "upper-half-of-a-number-lost",
    ANSWERS,
    EPOLL,
    "    words[row + W.DataHigh] = dataHigh\n",
    "",
  ),
  fault(
    "row-of-a-watch-emptied-without-a-note",
    PartProperty.TABLES,
    EPOLL,
    "    kernel.clear(row + 1, row + W.WORDS)\n",
    "    words.fill(0, row + 1, row + W.WORDS)\n",
  ),
  fault(
    "added-watch-counted-without-a-note",
    PartProperty.TABLES,
    EPOLL,
    "    kernel.set(watches, words[watches]! + 1)\n",
    "    words[watches]!++\n",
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
    "told-of-bytes-that-somebody-has-read",
    TELLS,
    EPOLL,
    "      if (news !== 0) emit(count++, news, ",
    "      emit(count++, Ready.In, ",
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
    "news-without-a-call",
    ThreadProperty.PROGRESS,
    EPOLL,
    "    kernel.set(epoll + E.LastReady, watch)\n    kernel.wakeWaiters(epoll + E.Wait)\n",
    "    kernel.set(epoll + E.LastReady, watch)\n",
  ),
]
