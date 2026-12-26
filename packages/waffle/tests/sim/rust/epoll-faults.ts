/**
 * Faults in the epolls of the core in Rust. Those with the name of one in `parts/epoll/faults.ts` do the same. One of those can't be
 * written here: `row-of-a-watch-emptied-without-a-note`, because a watch that is set anew keeps its row, and nobody empties it.
 */
import { ThreadProperty } from "../engine.ts"
import { fault } from "../lock/changes.ts"
import { EpollProperty } from "../parts/epoll/rules.ts"
import { PartProperty } from "../parts/rules.ts"
import { Crate } from "./crates.ts"

const { EPOLL, WAITS, WATCHES } = Crate
const { ANSWERS, TELLS } = EpollProperty
const { PROGRESS } = ThreadProperty
const { TABLES } = PartProperty

export const epollFaults = [
  fault("told-of-more-than-it-asked-for", TELLS, EPOLL, "told < most", "told < MOST"),
  fault(
    "one-shot-used-up-without-a-note",
    TELLS,
    EPOLL,
    "        locked.set(row.events(), events.after_shot());\n",
    "        row.events().without_lock().put(events.after_shot());\n",
  ),
  fault(
    "dropped-watch-without-a-note",
    TABLES,
    WATCHES,
    "    me.set(row.epoll(), None);\n",
    "    row.epoll().without_lock().put(None);\n",
  ),
  fault(
    "lower-half-of-a-number-made-longer-with-its-sign",
    ANSWERS,
    EPOLL,
    "row.data_low().get() as u64",
    "row.data_low().get() as i32 as u64",
  ),
  fault("upper-half-of-a-number-lost", ANSWERS, WATCHES, "(asked.data >> u32::BITS) as u32", "0"),
  fault(
    "told-again-although-nothing-changed",
    TELLS,
    EPOLL,
    "news.is_any() && !events.is_edge()",
    "news.is_any()",
  ),
  fault("one-shot-that-is-told-again", TELLS, EPOLL, "news.is_any() && events.is_once()", "false"),
  fault(
    "told-of-bytes-that-somebody-has-read",
    TELLS,
    EPOLL,
    "    let news = news_of(locked, me.slot, now, watch)?;\n",
    "    let news = Ready::READ;\n",
  ),
  fault(
    "told-only-once",
    TELLS,
    EPOLL,
    "        // It is told again as long as it is so.\n        tell_again(locked, watch);\n",
    "",
  ),
  fault(
    "new-watch-without-a-look-for-bytes",
    TELLS,
    WATCHES,
    "news_of(me, thread, now, watch)?.is_any()",
    "false",
  ),
  // Only a new watch goes without its call here. So the last byte wakes the parent after all, and by then there is other news than
  // the change. The next one takes the call away for both.
  fault(
    "news-without-a-call",
    TELLS,
    WATCHES,
    "    if has_news && !row.is_ready().get() {\n        make_ready(me, watch);\n    }\n",
    "    if has_news && !row.is_ready().get() {\n        tell_again(me, watch);\n    }\n",
  ),
  fault(
    "write-without-a-call",
    PROGRESS,
    WAITS,
    "    if neighbours.is_some() || !IS_NEW {\n        wake_threads(me, list);\n    }\n",
    "",
  ),
  fault(
    "new-events-without-a-note",
    TELLS,
    WATCHES,
    "    me.set(row.events(), asked.events);\n",
    "    row.events().without_lock().put(asked.events);\n",
  ),
  fault(
    "added-watch-counted-without-a-note",
    TABLES,
    WATCHES,
    "    me.add(file.row().watches(), 1);\n",
    "    let watches = file.row().watches();\n    watches.without_lock().put(watches.get() + 1);\n",
  ),
  fault(
    "neighbour-on-the-list-changed-without-a-note",
    TABLES,
    WATCHES,
    "        me.set(&after.link_on(first).before, before);\n",
    "        after.link_on(first).before.without_lock().put(before);\n",
  ),
  fault(
    "changed-watch-twice-on-its-list",
    TABLES,
    WATCHES,
    "leave_files(me, watch);\n    ask(me, thread, now, watch, asked)",
    "ask(me, thread, now, watch, asked)",
  ),
  fault("told-and-still-the-last", TABLES, WATCHES, "    me.set(to_after, before);\n", ""),
]
