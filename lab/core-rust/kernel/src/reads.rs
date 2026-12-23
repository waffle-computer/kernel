//! Reading a file. As in TypeScript, a reader takes no lock: it looks at the file's sequence word, reads, and looks again. Only
//! a position that another process may move too is moved under the lock, and then the lock is held for the whole read.
//!
//! `file_begin` finds out how much there is and that all of it is in memory. The part beside the program asks `file_part` where
//! each piece is and copies it. `file_end` says whether it was right, and moves the position. A page that is only on disk is
//! asked for as TypeScript does it, in the row that each process has for that. The disk Worker answers and wakes whoever waits.
use crate::area::Area;
use crate::calls::{Caller, SLOT, file_row};
use crate::change::head;
use crate::files::handle_row;
use crate::layout::{access, file, file_kind, file_type, global, handle, head as header, inode, kernel, load, load_state, page, store, told};
use crate::locked::Locked;
use crate::path::{NOT_HERE, inode_row, type_of};
use crate::pipes::{Out, is_for_typescript, may_wait, wait_on};
use crate::table::*;
use crate::at;

const WORD: u32 = 4;
const PAGE: u32 = store::PAGE_BYTES as u32;
const PAGE_WORDS: u32 = PAGE / WORD;
const DIRECT: u32 = store::DIRECT_PAGES as u32;
/// One read shows one state of the file. The pages of more might not fit in memory together.
const LONGEST: i32 = 1 << 20;
const TRIES: u32 = 64;
/// What `read` answers for a file: ask `file_begin`.
const IS_FILE: i32 = kernel::WOULD_BLOCK - 1;
/// In place of the sequence, which is even when a file holds together: the lock is held, so nothing changes.
const HELD: i32 = 1;

/// What `read` says at once about a descriptor that is a file. None for everything else.
#[inline(always)]
pub fn kind(me: Caller, fd: i32) -> Option<i32> {
    let row = row_of(me, fd)?;
    Some(if is_usual(me, row) && !is_for_typescript(me) { IS_FILE } else { NOT_HERE })
}
#[inline(always)]
fn row_of(me: Caller, fd: i32) -> Option<At> {
    let word = me.descriptor(fd);
    let row = file_row((word & kernel::FD_FILE) - 1);
    if word != 0 && get(row + file::KIND) == file_kind::REGULAR { Some(row) } else { None }
}
/// Another thread could close it meanwhile, and whoever watches files wants to hear of reads.
#[inline(always)]
fn is_usual(me: Caller, row: At) -> bool {
    let flags = get(row + file::FLAGS);
    let is_open = flags & kernel::FILE_PATH_ONLY == 0 && flags >> kernel::FILE_ACCESS & access::READ != 0;
    is_open && may_wait(me) && get(head(header::WATCHED)) & told::READ == 0
}

/// The open file behind a descriptor.
#[derive(Clone, Copy)]
struct Reader {
    ino: i32,
    row: At,
    position: At,
    /// Another process has it as well.
    is_shared: bool,
}
impl Reader {
    #[inline(always)]
    fn of(me: Caller, fd: i32) -> Reader {
        let row = file_row((me.descriptor(fd) & kernel::FD_FILE) - 1);
        let from = handle_row(get(row + file::OBJECT));
        let ino = get(from + handle::INODE);
        Reader { ino, row: inode_row(ino), position: from + handle::POSITION, is_shared: get(row + file::REFS) > 1 }
    }
    /// How much there is to read, and the first page of it that is only on disk, or -1. Marks the pages before that as used.
    #[inline(always)]
    fn look(self, bytes: i32) -> (i32, i32) {
        let from = get_float(self.position);
        let left = get_float(self.row + inode::SIZE) - from;
        if !(left > 0.0) {
            return (0, -1);
        }
        let count = if left < bytes as f64 { left as i32 } else { bytes };
        let is_durable = get(head(header::DURABLE)) != 0;
        let last = page_index(from + (count - 1) as f64);
        for index in page_index(from)..=last {
            let number = self.page(index);
            if number < 0 {
                return (count, index as i32);
            }
            if is_durable && number != 0 {
                mark_used(number);
            }
        }
        (count, -1)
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
        within(within(get(self.row + inode::DOUBLE), rest / PAGE_WORDS % PAGE_WORDS), rest % PAGE_WORDS)
    }
}
#[inline(always)]
fn page_index(position: f64) -> u32 {
    (position / PAGE as f64) as u32
}
#[inline(always)]
fn within(map: i32, index: u32) -> i32 {
    if map <= 0 { map } else { get(page_at(map) + index * WORD) }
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

/// How much can be read, and what `file_end` wants to know. With a position that is shared, the lock is taken from here on.
#[unsafe(no_mangle)]
pub extern "C" fn file_begin(caller: u32, fd: i32, bytes: i32) -> At {
    let me = Caller::of(caller);
    let out = Out::of(me);
    let area = Area::of(me.worker);
    // A handler may have closed it while the read waited.
    if !row_of(me, fd).is_some_and(|row| is_usual(me, row)) {
        return out.says(NOT_HERE, 0);
    }
    let reader = Reader::of(me, fd);
    let bytes = (bytes as u32).min(LONGEST as u32) as i32;
    for _ in 0..TRIES {
        let seen = if reader.is_shared { HELD } else { crate::table::load(reader.row + inode::SEQ) };
        if reader.is_shared && Locked::begin(me.worker).is_none() {
            break;
        }
        let is_file = type_of(get(reader.row + inode::MODE)) == file_type::FILE;
        let (count, cold) = if is_file { reader.look(bytes) } else { (NOT_HERE, -1) };
        if reader.is_shared && (cold >= 0 || count <= 0) {
            Locked { worker: me.worker }.give_up();
        }
        if !reader.is_shared && !holds(area, reader, seen) {
            continue;
        }
        if cold < 0 {
            return out.says(count, seen);
        }
        let wanted = page_index(get_float(reader.position) + (bytes - 1) as f64) as i32 + 1 - cold;
        match ask(caller, reader.ino, cold, wanted) {
            ANSWERED => continue,
            NOBODY => break,
            word => return out.says(kernel::WOULD_BLOCK, word as i32),
        }
    }
    out.says(NOT_HERE, 0)
}
/// Whether nothing has changed since the sequence was `seen`.
#[inline(always)]
fn holds(area: Area, reader: Reader, seen: i32) -> bool {
    area.settle_loads();
    seen & 1 == 0 && crate::table::load(reader.row + inode::SEQ) == seen
}
/// Where the byte `done` of this read is, and above that how many follow it there. 0 stands for zeros.
#[unsafe(no_mangle)]
pub extern "C" fn file_part(caller: u32, fd: i32, done: i32) -> i64 {
    let reader = Reader::of(Caller::of(caller), fd);
    let from = get_float(reader.position) + done as f64;
    let index = page_index(from);
    let offset = (from - index as f64 * PAGE as f64) as u32 % PAGE;
    let number = reader.page(index);
    let place = if number <= 0 { 0 } else { page_at(number) + offset };
    ((PAGE - offset) as i64) << 32 | place as i64
}
/// 1 when all the bytes belong to one state of the file, and the position has moved. 0 to read them again.
#[unsafe(no_mangle)]
pub extern "C" fn file_end(caller: u32, fd: i32, seen: i32, count: i32) -> i32 {
    let me = Caller::of(caller);
    let reader = Reader::of(me, fd);
    if seen != HELD && !holds(Area::of(me.worker), reader, seen) {
        return 0;
    }
    put_float(reader.position, get_float(reader.position) + count as f64);
    if seen == HELD {
        Locked { worker: me.worker }.give_up();
    }
    1
}

/// What `ask` answers beside the word to wait on, which is 0 or more. An enum with the
/// word in it, or a struct as an argument, would go through a stack in memory, because `ask` is a function of its own.
const ANSWERED: i64 = -1;
/// Nobody would answer. The question is TypeScript's.
const NOBODY: i64 = -2;
#[inline(always)]
fn question(slot: i32) -> At {
    head(header::LOADS) + (store::FIRST_PROCESS_LOAD + slot) as u32 * load::WORDS
}
/// Have the disk Worker bring `count` pages of a file. Answers ANSWERED to look again, NOBODY, or the word to wait on.
#[inline(never)]
fn ask(caller: u32, ino: i32, first: i32, count: i32) -> i64 {
    let slot = (caller & SLOT) as i32;
    let row = question(slot);
    let state = crate::table::load(row + load::STATE);
    let is_same = get(row + load::INODE) == ino && get(row + load::FIRST) == first;
    // An error, or no disk any more. TypeScript asks once more and says so.
    if state == load_state::DONE && is_same && get(row + load::ERRNO) != 0 || is_lost() {
        return NOBODY;
    }
    if state != load_state::ASKED {
        put(row + load::INODE, ino);
        put(row + load::FIRST, first);
        put(row + load::COUNT, count);
        crate::table::store(row + load::STATE, load_state::ASKED);
        // Either whoever loses the disk sees the question, or this sees that nobody will answer it.
        if is_lost() {
            return NOBODY;
        }
        add(head(header::DISK_WAKE), 1);
        notify(head(header::DISK_WAKE), u32::MAX);
    }
    let Some(locked) = Locked::begin(Caller::of(caller).worker) else {
        return NOBODY;
    };
    let word = wait_on(locked, slot, global::DISK_WAIT);
    locked.finish();
    // It may have answered before it could see who waits, and then it wakes nobody.
    if crate::table::load(row + load::STATE) == load_state::ASKED { word as u32 as i64 } else { ANSWERED }
}
#[inline(always)]
fn is_lost() -> bool {
    crate::table::load(head(header::DISK_GONE)) != 0
}
/// The read is over, whatever ended it. What the disk has answered was for it alone.
#[unsafe(no_mangle)]
pub extern "C" fn file_over(caller: u32) {
    exchange(question((caller & SLOT) as i32) + load::STATE, load_state::DONE, load_state::NONE);
}
