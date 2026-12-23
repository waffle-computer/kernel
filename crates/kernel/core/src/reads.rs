//! `read`, and the reading of files. As in TypeScript, a reader takes no lock: it looks at the file's sequence word, copies to
//! the stage, and looks again. So what comes to the program is of this file, and one step shows one state of it. A long read
//! has several steps, and another process may write between two of them, as on Linux, which copies page by page.
//!
//! A position that another process has too moves under the lock, together with the copy. A later step goes on only where the one
//! before has stopped: when somebody else has read on, the call ends with what it has. So what one read gets is in one piece.
//!
//! A page that is only on disk is asked for as TypeScript does it, in the row that each process has for that. The disk Worker
//! answers and wakes whoever waits.
use crate::calls::{Caller, is_called};
use crate::held::{Opened, opened};
use crate::path::type_of;
use crate::pipes::{self, may_wait, wait_on};
use abi::layout::{
    access, area, file, file_kind, file_type, global, handle, head as header, inode, kernel, load,
    load_state, page, step, store, told,
};
use abi::{Answer, Reply};
use ground::area::Area;
use ground::at;
use ground::lock::Held;
use ground::rows::*;
use ground::table::*;

const WORD: u32 = 4;
const PAGE: u32 = store::PAGE_BYTES as u32;
const PAGE_WORDS: u32 = PAGE / WORD;
const DIRECT: u32 = store::DIRECT_PAGES as u32;
/// The disk Worker is asked for so much of a file at once. The pages of more might not fit in memory together.
const LONGEST: u32 = 1 << 20;
const TRIES: u32 = 64;

/// Up to `bytes` onto the stage, and how many. `bytes` is all that the call still wants, which may be more than one step brings.
#[unsafe(no_mangle)]
pub extern "C" fn read(caller: u32, fd: i32, bytes: u32, how: u32) -> Reply {
    let me = Caller::of(caller);
    let open = opened(me, fd, how);
    if get(open.row + file::KIND) != file_kind::REGULAR {
        return pipes::read(me, fd, bytes, how);
    }
    if !is_usual(me, open) || is_called(me) {
        return Reply::only(Answer::NOT_HERE);
    }
    read_file(me, open.row, bytes, how)
}
/// Another thread could close it meanwhile, and whoever watches files wants to hear of reads.
#[inline(always)]
fn is_usual(me: Caller, open: Opened) -> bool {
    let is_open = open.flags & kernel::FILE_PATH_ONLY == 0
        && open.flags >> kernel::FILE_ACCESS & access::READ != 0;
    is_open && may_wait(me) && get(head(header::WATCHED)) & told::READ == 0
}

/// The open file behind a descriptor.
#[derive(Clone, Copy)]
struct Reader {
    ino: i32,
    row: At,
    position: At,
}
/// What a step found: how much there is to read, and the first page of it that is only on disk, or -1.
#[derive(Clone, Copy)]
struct Look {
    count: u32,
    cold: i32,
}
impl Reader {
    #[inline(always)]
    fn of(open: At) -> Reader {
        let from = handle_row(get(open + file::TARGET));
        let ino = get(from + handle::INODE);
        Reader {
            ino,
            row: inode_row(ino),
            position: from + handle::POSITION,
        }
    }
    #[inline(always)]
    fn is_file(self) -> bool {
        type_of(get(self.row + inode::MODE)) == file_type::FILE
    }
    /// Copies what one step brings to `stage`, unless a page of it is only on disk. Marks the pages as used.
    #[inline(always)]
    fn copy(self, stage: At, bytes: u32) -> Look {
        let from = get_float(self.position);
        let left = get_float(self.row + inode::SIZE) - from;
        if !(left > 0.0) {
            return Look { count: 0, cold: -1 };
        }
        let most = bytes.min(area::STAGE_BYTES);
        let count = if left < most as f64 {
            left as u32
        } else {
            most
        };
        let is_durable = get(head(header::DURABLE)) != 0;
        let mut index = page_index(from);
        let mut offset = (from - index as f64 * PAGE as f64) as u32 % PAGE;
        let mut done = 0;
        while done < count {
            let number = self.page(index);
            if number < 0 {
                return Look {
                    count,
                    cold: index as i32,
                };
            }
            let part = (PAGE - offset).min(count - done);
            if number == 0 {
                clear_bytes(stage + done, part);
            } else {
                carry(page_at(number) + offset, stage + done, part);
            }
            if is_durable && number != 0 {
                mark_used(number);
            }
            done += part;
            offset = 0;
            index += 1;
        }
        Look { count, cold: -1 }
    }
    #[inline(always)]
    fn move_on(self, count: u32) -> f64 {
        let position = get_float(self.position) + count as f64;
        put_float(self.position, position);
        position
    }
    /// The page that holds a part of the file, 0 for none, or less for one that is only on disk. The numbers on the way may be
    /// torn, so each is cut to one that exists.
    #[inline(always)]
    fn page(self, index: u32) -> i32 {
        if index < DIRECT {
            return get(self.row + inode::DIRECT + index * WORD);
        }
        let rest = index - DIRECT;
        if rest < PAGE_WORDS {
            return within(get(self.row + inode::INDIRECT), rest);
        }
        let rest = rest - PAGE_WORDS;
        within(
            within(
                get(self.row + inode::DOUBLE),
                rest / PAGE_WORDS % PAGE_WORDS,
            ),
            rest % PAGE_WORDS,
        )
    }
}
#[inline(always)]
fn page_index(position: f64) -> u32 {
    (position / PAGE as f64) as u32
}
#[inline(always)]
fn within(map: i32, index: u32) -> i32 {
    if map <= 0 {
        map
    } else {
        get(page_at(map) + index * WORD)
    }
}
#[inline(always)]
fn known(number: i32) -> u32 {
    (number as u32).min(at::page_count() - 1)
}
#[inline(always)]
fn page_at(number: i32) -> At {
    at::page_area() + known(number) * PAGE
}
/// One that was just loaded for this very read has to be read once more before it counts.
#[inline(always)]
fn mark_used(number: i32) {
    let used = at::page_table() + known(number) * page::WORDS + page::USED;
    let before = get(used);
    if before <= 0 {
        put(used, before + 1);
    }
}

#[inline(always)]
fn read_file(me: Caller, open: At, bytes: u32, how: u32) -> Reply {
    let reader = Reader::of(open);
    let is_shared = get(open + file::REFS) > 1;
    for _ in 0..TRIES {
        let reply = if is_shared {
            step_shared(me, reader, bytes, how)
        } else {
            step_alone(me, reader, bytes)
        };
        let answer = reply.answer();
        if answer != Answer::FROM_DISK {
            return if answer == TORN { continue } else { reply };
        }
        match ask(me, reader, reply.value() as i32, bytes) {
            ANSWERED => continue,
            NOBODY => break,
            IS_BUSY => return Reply::only(Answer::BUSY),
            word => return Reply::with(Answer::FROM_DISK, word as u32),
        }
    }
    Reply::only(Answer::NOT_HERE)
}
/// Somebody was changing the file. Look again.
const TORN: Answer = Answer(Answer::FROM_DISK.0 - 1);

/// What a step brought. After `FROM_DISK` comes the page that is missing, for `ask`.
#[inline(always)]
fn told_by(look: Look) -> Reply {
    if look.cold >= 0 {
        Reply::with(Answer::FROM_DISK, look.cold as u32)
    } else {
        Reply::count(look.count)
    }
}
#[inline(always)]
fn step_alone(me: Caller, reader: Reader, bytes: u32) -> Reply {
    let seen = ground::table::load(reader.row + inode::SEQ);
    let is_file = reader.is_file();
    let look = if is_file {
        reader.copy(me.area().stage(), bytes)
    } else {
        Look { count: 0, cold: -1 }
    };
    if !holds(me.area(), reader, seen) {
        return Reply::only(TORN);
    }
    if !is_file {
        return Reply::only(Answer::NOT_HERE);
    }
    if look.cold < 0 {
        reader.move_on(look.count);
    }
    told_by(look)
}
/// Nobody writes a file or moves its position while the lock is taken.
#[inline(always)]
fn step_shared(me: Caller, reader: Reader, bytes: u32, how: u32) -> Reply {
    let Some(held) = Held::take(me.worker) else {
        return Reply::only(Answer::BUSY);
    };
    let last = me.area().position();
    let has_moved = how & step::LATER != 0 && get_float(reader.position) != get_float(last);
    let reply = if !reader.is_file() {
        Reply::only(Answer::NOT_HERE)
    } else if has_moved {
        Reply::count(0)
    } else {
        let look = reader.copy(me.area().stage(), bytes);
        if look.cold < 0 {
            put_float(last, reader.move_on(look.count));
        }
        told_by(look)
    };
    held.finish();
    reply
}
/// Whether nothing has changed since the sequence was `seen`.
#[inline(always)]
fn holds(area: Area, reader: Reader, seen: i32) -> bool {
    area.settle_loads();
    seen & 1 == 0 && ground::table::load(reader.row + inode::SEQ) == seen
}
/// What `ask` answers beside the word to wait on, which is 0 or more. An enum with the
/// word in it, or a struct as an argument, would go through a stack in memory, because `ask` is a function of its own.
const ANSWERED: i64 = -1;
/// Nobody would answer. The question is TypeScript's.
const NOBODY: i64 = -2;
/// The lock is taken.
const IS_BUSY: i64 = -3;
#[inline(always)]
fn question(slot: i32) -> At {
    head(header::LOADS) + (store::FIRST_PROCESS_LOAD + slot) as u32 * load::WORDS
}
/// Has the disk Worker bring the page `first` of a file, and what the read wants after it.
#[inline(always)]
fn ask(me: Caller, reader: Reader, first: i32, bytes: u32) -> i64 {
    let last = page_index(get_float(reader.position) + (bytes.min(LONGEST) - 1) as f64) as i32;
    ask_for(
        me.worker,
        me.slot,
        reader.ino,
        first,
        (last - first).max(0) + 1,
    )
}
/// Answers ANSWERED to look again, NOBODY, IS_BUSY, or the word to wait on.
#[inline(never)]
fn ask_for(worker: u32, slot: i32, ino: i32, first: i32, count: i32) -> i64 {
    let row = question(slot);
    let state = ground::table::load(row + load::STATE);
    let is_same = get(row + load::INODE) == ino && get(row + load::FIRST) == first;
    // An error, or no disk any more. TypeScript asks once more and says so.
    if state == load_state::DONE && is_same && get(row + load::ERRNO) != 0 || is_lost() {
        return NOBODY;
    }
    if state != load_state::ASKED {
        put(row + load::INODE, ino);
        put(row + load::FIRST, first);
        put(row + load::COUNT, count);
        ground::table::store(row + load::STATE, load_state::ASKED);
        // Either whoever loses the disk sees the question, or this sees that nobody will answer it.
        if is_lost() {
            return NOBODY;
        }
        add(head(header::DISK_WAKE), 1);
        notify(head(header::DISK_WAKE), u32::MAX);
    }
    let Some(held) = Held::take(worker) else {
        return IS_BUSY;
    };
    let word = wait_on(held.changes(), slot, global::DISK_WAIT);
    held.finish();
    // It may have answered before it could see who waits, and then it wakes nobody.
    if ground::table::load(row + load::STATE) == load_state::ASKED {
        word as i64
    } else {
        ANSWERED
    }
}
#[inline(always)]
fn is_lost() -> bool {
    ground::table::load(head(header::DISK_GONE)) != 0
}
/// A read that waited for the disk is over, whatever ended it. What the disk has answered was for it alone.
#[unsafe(no_mangle)]
pub extern "C" fn file_over(caller: u32) {
    exchange(
        question(Caller::of(caller).slot) + load::STATE,
        load_state::DONE,
        load_state::NONE,
    );
}
