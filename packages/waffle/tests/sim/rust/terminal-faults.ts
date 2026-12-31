/**
 * Faults in the terminals of the core in Rust. Those with the name of one in `parts/terminal/faults.ts` do the same.
 *
 * For `group-in-front-changed-without-the-lock`, a change in Rust can't give the lock back and take it again. In its place the page
 * changes that word, which has no lock.
 */
import { join } from "node:path"
import { ThreadProperty } from "../engine.ts"
import { fault } from "../lock/changes.ts"
import { PartProperty } from "../parts/rules.ts"
import { TerminalProperty } from "../parts/terminal/properties.ts"
import { Crate } from "./crates.ts"

const {
  BURIAL,
  GROUPS,
  LINE,
  LOCK,
  NOTES,
  SCREENS,
  SESSIONS,
  SETTINGS_CALLS,
  SLAVE,
  TERMINAL_CALLS,
  TERMINAL_PAGE,
  TERMINALS,
} = Crate
const {
  ANSWERS,
  ECHO,
  ENDS,
  FRONT,
  GOES_ON,
  INPUT,
  LEFT,
  LINES,
  ROW,
  SCREEN,
  SETTINGS,
  STOPS,
  TURNS,
} = TerminalProperty

const ofOutput = [
  fault(
    "others-write-between-two-parts-of-a-call",
    TURNS,
    SLAVE,
    "!is_free(row.writer(), me)",
    "!is_free(row.writer(), me) && is_mine",
  ),
  fault(
    "turn-given-up-after-each-part",
    TURNS,
    SLAVE,
    "    if count == bytes {\n        pass_on(locked, row);\n        forget(locked, me.thread);\n    } else if !is_mine && (count > 0 || waits) {\n        let_nobody_print(locked, me, row);\n    }\n",
    "    if count > 0 {\n        pass_on(locked, row);\n        forget(locked, me.thread);\n    } else if !is_mine && waits {\n        let_nobody_print(locked, me, row);\n    }\n",
  ),
  fault(
    "new-settings-that-do-not-wait-for-a-writer",
    TURNS,
    SETTINGS_CALLS,
    "                if self.asked != request::TCSETS {\n                    self.after_writer()?;\n                }\n",
    "",
  ),
  fault(
    "turn-kept-by-a-writer-that-is-gone",
    GOES_ON,
    SLAVE,
    "        if terminal.writer().is(Some(thread)) {\n            pass_on(locked, terminal);\n        }\n",
    "",
  ),
  fault(
    "no-second-look-at-the-room",
    GOES_ON,
    SLAVE,
    "        want(locked, row, WRITER_ROOM.min(from.len() * 2));\n        // The page makes room without the lock. It may have done so before it could see that somebody waits.\n        count = print(locked, row, from);\n",
    "        want(locked, row, WRITER_ROOM.min(from.len() * 2));\n",
  ),
  fault(
    "print-says-that-all-went-in",
    ANSWERS,
    SLAVE,
    "        show(locked, terminal);\n        return Ok(count);\n",
    "        show(locked, terminal);\n        return Ok(from.len());\n",
  ),
  fault(
    "output-shown-before-it-counts",
    SCREEN,
    TERMINALS,
    "        locked.savepoint();\n",
    "        self.ends().shown().store(shown);\n        locked.savepoint();\n",
  ),
  fault(
    "page-told-of-output-only-when-it-has-all-before",
    SCREEN,
    SCREENS,
    "    terminal.save(locked, cursor.head);\n",
    "    let before = terminal.ends().shown().load();\n    let has_all = terminal.ends().out_tail().load() == before;\n    terminal.save(locked, if has_all { cursor.head } else { before });\n",
  ),
  fault(
    "printed-although-a-key-has-stopped-it",
    STOPS,
    SCREENS,
    "    if is_stopped(terminal) {\n        return 0;\n    }\n",
    "",
  ),
  fault(
    "output-of-an-ended-writer-never-told",
    SCREEN,
    NOTES,
    "    row.save(locked, shown_end(row));\n",
    "",
  ),
  fault(
    "output-dropped-by-each-interrupt",
    SCREEN,
    LINE,
    "    if shows(editing.line()) || !flushes {\n        return;\n    }\n",
    "    if !flushes && shows(editing.line()) {\n        return;\n    }\n",
  ),
  fault(
    "output-dropped-with-the-input",
    SCREEN,
    LINE,
    "    if what == Flush::Input {\n        return editing.end(end);\n    }\n",
    "",
  ),
]
const ofInput = [
  fault(
    "printed-text-taken-back-with-the-echo",
    ECHO,
    LINE,
    "    if !is_stopped(terminal) {\n        mark(editing.line());\n    }\n",
    "",
  ),
  // Of what programs print it still hears.
  fault(
    "page-not-told-of-an-echo",
    SCREEN,
    NOTES,
    "    let arrived = row.line().arrived().get();\n    noting_ends(locked, terminal, || {\n        if !is_through(locked, terminal) {\n            terminal.note(locked);\n        }\n    });\n    if !row.line().arrived().is(arrived) || has_input(row) {\n        wake_waiters(locked, row.read_wait());\n    }\n    if row.master().is(Master::Program) {\n        wake_waiters(locked, row.master_wait());\n    }\n    show(locked, terminal);\n",
    "    let arrived = row.line().arrived().get();\n    let is_echo = visible(row) == 0 && !is_stopped(row);\n    noting_ends(locked, terminal, || {\n        if !is_through(locked, terminal) {\n            terminal.note(locked);\n        }\n    });\n    if !row.line().arrived().is(arrived) || has_input(row) {\n        wake_waiters(locked, row.read_wait());\n    }\n    if row.master().is(Master::Program) {\n        wake_waiters(locked, row.master_wait());\n    }\n    if !is_echo {\n        show(locked, terminal);\n    }\n",
  ),
  fault(
    "nothing-shown-while-the-output-is-stopped",
    ECHO,
    LINE,
    "    if is_muted(&line) {\n        return true;\n    }\n",
    "    if is_muted(&line) || has_muted(line) {\n        return true;\n    }\n",
  ),
  fault(
    "any-key-starts-the-output-again",
    STOPS,
    LINE,
    "    if has(input, input_flag::IXANY) {\n        restart(line);\n    }\n",
    "    restart(line);\n",
  ),
  fault(
    "output-still-stopped-after-an-interrupt",
    STOPS,
    LINE,
    "    restart(editing.line());\n",
    "",
  ),
  fault(
    "input-kept-although-it-is-interrupted",
    INPUT,
    LINE,
    "        drop_input(editing.line());\n        back_to_mark(editing.line());\n",
    "        back_to_mark(editing.line());\n",
  ),
  fault(
    "input-dropped-by-any-new-settings",
    INPUT,
    SETTINGS_CALLS,
    "                if self.asked == request::TCSETSF {\n                    line::flush(locked, self.terminal, Flush::Input);\n                }\n",
    "                line::flush(locked, self.terminal, Flush::Input);\n",
  ),
  fault(
    "output-dropped-by-new-settings",
    SCREEN,
    SETTINGS_CALLS,
    "                if self.asked != request::TCSETS {\n                    self.after_writer()?;\n                }\n",
    "                if self.asked != request::TCSETS {\n                    self.after_writer()?;\n                    line::flush(locked, self.terminal, Flush::Output);\n                }\n",
  ),
  fault(
    "keys-dropped-that-nobody-has-looked-at",
    ECHO,
    LINE,
    "    if what != Flush::Output {\n        is_through(locked, id);\n    }\n",
    "    if what != Flush::Output {\n        let end = id.row().ends().raw_head().load();\n        locked.set(id.row().line().raw_tail(), end);\n    }\n",
  ),
  fault(
    "typed-over-keys-that-may-come-back",
    INPUT,
    TERMINAL_PAGE,
    "    let taken = row.ends().taken().load();\n",
    "    let taken = row.line().raw_tail().load();\n",
  ),
  fault(
    "keys-said-to-be-taken-before-it-counts",
    INPUT,
    LINE,
    "        editing.line().put(Line::raw_tail, raw_tail.wrapping_add(1));\n",
    "        editing.line().put(Line::raw_tail, raw_tail.wrapping_add(1));\n        terminal.ends().taken().without_lock().put(raw_tail.wrapping_add(1));\n",
  ),
  fault(
    "page-not-told-of-room-for-the-rest-of-a-paste",
    GOES_ON,
    LINE,
    "    if typed >= ring::RAW && !line.raw_tail().is(first) {\n        // The page may have more than there was room for, and goes on now.\n        show_page(locked, id);\n    }\n",
    "",
  ),
  // Whoever took the keys has ended before the page was told. The next one may also have to say up to where they are taken, and tells
  // the page then. Without that nothing goes wrong here: that one is buried too, and its burial always tells the page.
  fault(
    "page-not-told-again-when-a-worker-ends",
    GOES_ON,
    NOTES,
    "        terminal.show(locked);\n        locked.wake_screen();\n",
    "",
  ),
  // The keys that nobody has looked at go with the terminal. Here the others show too much.
  fault(
    "more-shown-than-typed-once-the-terminal-is-shut",
    ECHO,
    LINE,
    "    if !is_stopped(terminal) {\n        mark(editing.line());\n    }\n",
    "    if !is_stopped(terminal) {\n        mark(editing.line());\n    }\n    if terminal.asked_end().load() {\n        has_echoed(editing.line(), b'a', false, 0);\n    }\n",
  ),
  // Beside what the last keys before the one that stops the output have shown. This is also what the page may see.
  fault(
    "all-output-dropped-when-a-stopped-terminal-is-shut",
    SCREEN,
    LINE,
    "        edit.put(Line::out_head, terminal.line().stop_at().get());\n",
    "        edit.put(Line::out_head, terminal.ends().out_tail().load());\n",
  ),
  // Beside what the key that interrupts may throw away for want of room.
  fault(
    "keys-before-an-interrupt-always-left-out",
    INPUT,
    LINE,
    "        let taken = take(&mut editing, terminal.raw().byte(raw_tail));\n",
    "        let taken = if keys_before_signal(terminal) > 0 { Taken::Not } else { take(&mut editing, terminal.raw().byte(raw_tail)) };\n",
  ),
  fault(
    "all-finished-lines-read-at-once",
    LINES,
    SLAVE,
    "end.wrapping_sub(line.read_tail().get()) + 1",
    "readable(line) + 1",
  ),
  fault("read-ignores-the-least-count", LINES, SLAVE, "count >= needs.least as u32", "true"),
  // It asks for one more than it needs. With single keys it waits for that for ever.
  fault(
    "read-waits-although-there-are-enough-keys",
    GOES_ON,
    SLAVE,
    "count >= needs.least as u32",
    "count > needs.least as u32",
  ),
  fault("read-gives-up-too-early", LINES, SLAVE, "tenths as f64 * TENTH", "tenths as f64 * 60.0"),
  fault(
    "reader-with-some-keys-not-told-of-more",
    GOES_ON,
    SLAVE,
    "wait_if_it_may(locked, me, file, row.read_wait())?",
    "if until.is_some() { wait_alone(me.slot) } else { wait_if_it_may(locked, me, file, row.read_wait())? }",
  ),
  fault(
    "reader-not-told-of-new-keys",
    GOES_ON,
    NOTES,
    "    go_on(locked, terminal);\n    if row.asked_end().load() && !row.master().is(Master::Nobody) {\n        hang_up(locked, terminal);\n    }\n",
    "    if !is_through(locked, terminal) {\n        terminal.note(locked);\n    }\n    show(locked, terminal);\n    if row.asked_end().load() && !row.master().is(Master::Nobody) {\n        hang_up(locked, terminal);\n    }\n",
  ),
  // As in TypeScript. The first line is one that finds no other.
  fault(
    "reader-told-only-of-the-second-line",
    GOES_ON,
    NOTES,
    "    if !row.ends().taken().is(taken) {\n        show_page(locked, terminal);\n    }\n",
    "    if !row.ends().taken().is(taken) {\n        show_page(locked, terminal);\n    }\n    if super::line::finished_lines(row.line()) == 0 && !row.asked_end().load() {\n        if !is_through(locked, terminal) {\n            terminal.note(locked);\n        }\n        show(locked, terminal);\n        return;\n    }\n",
  ),
  // It wakes whoever may have been on the list.
  fault(
    "reader-told-with-the-next-change",
    GOES_ON,
    NOTES,
    "            serve(locked, terminal);\n",
    "            let row = terminal.row();\n            if super::line::finished_lines(row.line()) == 0 {\n                locked.set(&row.read_wait().waiting[0], 0);\n            } else {\n                for slot in 2..6 {\n                    locked.wake(ground::ids::Slot::at(slot));\n                }\n            }\n            serve(locked, terminal);\n",
  ),
  fault(
    "reader-off-its-list-and-not-told",
    GOES_ON,
    SESSIONS,
    "    // Somebody may have waited for a line that is theirs only now, or no longer.\n    wake_waiters(locked, row.read_wait());\n",
    "    locked.set(&row.read_wait().waiting[0], 0);\n",
  ),
  // Somebody had taken the reader off the list and ended before it woke it.
  fault("reader-not-told-at-a-burial", GOES_ON, BURIAL, "changed.is_ok()", "false"),
  // As in TypeScript, where it is a known fault.
  fault(
    "line-ends-a-read-that-asks-for-more",
    LINES,
    SLAVE,
    "step.is_later() && begun.is_none()",
    "step.is_later() && begun.is_none() || is_line",
  ),
  fault(
    "read-ends-as-soon-as-its-input-is-gone",
    LINES,
    SLAVE,
    "until.zip(now).is_some_and(|(until, now)| now >= until)",
    "until.is_some()",
  ),
  fault(
    "read-ends-with-nothing-although-keys-are-left",
    LINES,
    SLAVE,
    "    if there == 0 {\n        return wait_to_read(locked, me, file, begun, now);\n    }\n",
    "    if there == 0 || begun.is_some() && me.thread.reads_until().get().zip(now).is_some_and(|(until, now)| now >= until) {\n        return wait_to_read(locked, me, file, begun, now);\n    }\n",
  ),
  fault(
    "read-without-its-time-limit",
    GOES_ON,
    SLAVE,
    "        remember(locked, me, row, left, until);\n",
    "        remember(locked, me, row, left, None);\n        let _ = until;\n",
  ),
  fault(
    "read-gives-up-before-the-first-key",
    ENDS,
    SLAVE,
    "    let runs_from_start = !is_line_mode(settings) && settings.key(key::MIN) == 0;\n",
    "    let runs_from_start = !is_line_mode(settings);\n",
  ),
  fault(
    "reader-not-told-of-new-settings",
    GOES_ON,
    SETTINGS_CALLS,
    "                line::set(locked, row, told);\n                go_on(locked, self.terminal);\n",
    "                line::set(locked, row, told);\n",
  ),
]
const ofPrograms = [
  fault(
    "key-interrupts-the-session-and-not-the-group-in-front",
    ENDS,
    LINE,
    "terminal.foreground().get()",
    "terminal.session().get()",
  ),
  fault("new-size-sent-as-a-hang-up", ENDS, SESSIONS, "Signal::WINCH", "Signal::HUP"),
  fault(
    "every-group-without-a-shell-is-hung-up",
    ENDS,
    GROUPS,
    "!has_stopped(me.quiet(), group.group) || !is_orphaned(me.quiet(), group, Some(without))",
    "!is_orphaned(me.quiet(), group, Some(without))",
  ),
  fault(
    "writers-behind-are-always-held-back",
    ENDS,
    SLAVE,
    "has(row.settings().local().get(), local_flag::TOSTOP)",
    "true",
  ),
  fault(
    "reader-behind-reads",
    FRONT,
    SLAVE,
    "in_foreground(locked, me, file, Signal::TTIN, WhenDeaf::Fails)",
    "Ok(())",
  ),
  fault(
    "writer-behind-prints",
    FRONT,
    SLAVE,
    "        in_foreground(locked, me, file, Signal::TTOU, WhenDeaf::GoesOn)?;\n",
    "",
  ),
  fault(
    "end-of-the-shell-tells-nobody",
    ENDS,
    SESSIONS,
    "    let group = row.foreground().get();\n    release(locked, terminal);\n    if group != NOBODY {\n        signal_group(locked, group, Signal::HUP, None);\n    }\n",
    "    release(locked, terminal);\n",
  ),
  fault(
    "hang-up-tells-nobody",
    ENDS,
    SESSIONS,
    "    send(locked, leader, Signal::HUP);\n    send(locked, leader, Signal::CONT);\n",
    "",
  ),
  fault(
    "reader-behind-gets-an-error",
    ENDS,
    SESSIONS,
    "    if is_orphaned(locked.quiet(), group, None) {\n        return Packed::new(Err(Errno::EIO.into()));\n    }\n",
    "    if signal == Signal::TTIN {\n        return Packed::new(Err(Errno::EIO.into()));\n    }\n",
  ),
]
const ofTheRow = [
  // Burial finds a size that the page asked for, so what stays behind here is on the screen.
  fault(
    "notes-of-the-page-forgotten-when-a-worker-ends",
    SCREEN,
    LOCK,
    "            terminal.note(locked);\n",
    "",
  ),
  // No call asks any more whether typed keys could end somebody. So this is a write that always leaves them to TypeScript.
  fault(
    "write-with-typed-keys-left-to-typescript",
    ThreadProperty.NO_ERROR,
    TERMINAL_CALLS,
    "        if !file.row().flags().get().may_write() {\n            return Err(Errno::EBADF.into());\n        }\n",
    "        if line::waiting(file.row().terminal().get().row()) > 0 {\n            return Err(Refusal::NotHere.into());\n        }\n",
  ),
  fault(
    "nobody-looks-for-notes-after-the-lock",
    LEFT,
    LOCK,
    "    if global::notes().load() != 0 {\n        host::notes();\n    }\n",
    "",
  ),
  fault(
    "page-not-woken",
    PartProperty.CALLED,
    LOCK,
    "        global::screen_wake().wake();\n",
    "        global::screen_wake().add_one();\n",
  ),
  fault(
    "newer-size-forgotten",
    SETTINGS,
    NOTES,
    "        row.asked_size().without_lock().replace(asked, 0);\n",
    "        row.asked_size().without_lock().store(0);\n",
  ),
  // Only planted here.
  fault(
    "page-that-shuts-the-terminal-takes-the-group-from-the-front",
    ROW,
    TERMINAL_PAGE,
    "    terminal.row().asked_end().without_lock().store(true);\n",
    "    terminal.row().foreground().without_lock().store(ground::tables::processes::Pid(0));\n    terminal.row().asked_end().without_lock().store(true);\n",
  ),
  fault(
    "terminal-kept-by-a-session-without-a-leader",
    SETTINGS,
    SESSIONS,
    "    if !leads(process) {\n        return;\n    }\n",
    "    return;\n",
  ),
]

/**
 * This one is in no module, but in the calls that a program makes here. It has waited for the lock until its time was over, and doesn't
 * look any more whether there are keys by now.
 */
export const terminalFaultsInCalls = [
  fault(
    "read-gives-up-after-its-wait-for-the-lock",
    LINES,
    join(import.meta.dir, "at-terminal.ts"),
    "        again()\n        continue\n",
    "        again()\n        if (performance.now() >= this.until) return 0\n        continue\n",
  ),
]

export const terminalFaults = ofOutput.concat(ofInput, ofPrograms, ofTheRow)
