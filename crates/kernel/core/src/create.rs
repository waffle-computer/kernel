//! A new file under a name: its inode and its entry in the directory. The lock is held, and every change goes to the list.
//! Everything that takes `&mut Change` is inlined, so that the change stays in registers.
use crate::path::*;
use abi::layout::{
    dentry, dentry_flag, disk_state, file_type, handle, head as header, inode, overflow, store,
    store_errno as errno,
};
use ground::at;
use ground::change::Change;
use ground::rows::*;
use ground::table::*;

const INLINE_NAME_BYTES: u32 = dentry::WORDS - dentry::NAME;
const OVERFLOW_BYTES: u32 = dentry::WORDS - overflow::NAME;
const NS_PER_MS: i64 = 1_000_000;
const _: () = assert!(dentry_flag::GONE > 0xffff && disk_state::AWAKE == 0);

/// A table whose free rows form a list. Rows past the high mark were never used.
#[derive(Clone, Copy)]
struct Table {
    free: At,
    high: At,
    rows: At,
    row_bytes: u32,
    count: u32,
    link: u32,
}
#[inline(always)]
fn inodes() -> Table {
    Table {
        free: head(header::INODE_FREE),
        high: head(header::INODE_HIGH),
        rows: at::inodes(),
        row_bytes: inode::WORDS,
        count: at::inode_count(),
        link: inode::DIRTY,
    }
}
#[inline(always)]
fn dentries() -> Table {
    Table {
        free: head(header::DENTRY_FREE),
        high: head(header::DENTRY_HIGH),
        rows: at::dentries(),
        row_bytes: dentry::WORDS,
        count: at::dentry_count(),
        link: dentry::NEXT,
    }
}
#[inline(always)]
fn handles() -> Table {
    Table {
        free: free_handles(),
        high: head(header::HANDLE_HIGH),
        rows: at::handles(),
        row_bytes: handle::WORDS,
        count: at::handle_count(),
        link: handle::NEXT,
    }
}

/// The next free row, and what taking it changes.
#[derive(Clone, Copy)]
pub struct Free {
    pub number: i32,
    pub row: At,
    list: At,
    next: i32,
}
impl Free {
    #[inline(always)]
    pub fn note(self, change: &mut Change) {
        change.note(self.list);
    }
    #[inline(always)]
    pub fn take(self) {
        put(self.list, self.next);
    }
}
impl Table {
    /// Whether so many rows are free.
    #[inline(always)]
    fn has(self, count: u32) -> bool {
        let unused = self.count - get(self.high) as u32;
        unused >= count || self.lists(count - unused)
    }
    #[inline(always)]
    fn lists(self, count: u32) -> bool {
        let mut free = get(self.free);
        for _ in 1..count {
            free = get(self.rows + free as u32 * self.row_bytes + self.link);
        }
        free != 0
    }
    /// Only when it has one.
    #[inline(always)]
    fn next(self) -> Free {
        let free = get(self.free);
        let number = if free != 0 { free } else { get(self.high) };
        let row = self.rows + number as u32 * self.row_bytes;
        if free != 0 {
            Free {
                number,
                row,
                list: self.free,
                next: get(row + self.link),
            }
        } else {
            Free {
                number,
                row,
                list: self.high,
                next: number + 1,
            }
        }
    }
}
#[inline(always)]
pub fn has_handle() -> bool {
    handles().has(1)
}
#[inline(always)]
pub fn next_handle() -> Free {
    handles().next()
}
/// Give a handle back. Its inode and the list are noted.
#[inline(always)]
pub fn free_handle(row: At, number: i32) {
    put(row + handle::INODE, 0);
    put(row + handle::NEXT, get(free_handles()));
    put(free_handles(), number);
}
#[inline(always)]
pub fn free_handles() -> At {
    head(header::HANDLE_FREE)
}

/// The time that programs are told, and the one that no other change has. The same, unless the clock was put back.
#[derive(Clone, Copy)]
struct Times {
    now: i64,
    latest: i64,
}
/// Take the time for a change. Each one is later than all before it in this volume, if only by a nanosecond. It is not undone:
/// nobody minds a time that was not used.
#[inline(always)]
fn take_time(ms: f64) -> Times {
    let clock = unsafe { ms.to_int_unchecked::<i64>() } * NS_PER_MS;
    let last = get_pair(head(header::LATEST));
    let latest = if clock > last { clock } else { last + 1 };
    // Many changes in one millisecond keep their order in what programs see. A clock that was put back shows.
    let is_put_back = (last >> 32) - (clock >> 32) > 1;
    put_pair(head(header::LATEST), latest);
    Times {
        now: if is_put_back { clock } else { latest },
        latest,
    }
}

/// What a new file gets from whoever makes it. `ms` is what the clock said just before.
#[derive(Clone, Copy)]
pub struct Maker {
    pub who: Who,
    pub mode: i32,
    pub ms: f64,
}
/// The number that programs see. No file of the volume ever had it. All volumes in memory count together, and begin anew.
#[derive(Clone, Copy)]
struct Number {
    list: At,
    next: i32,
    file: i32,
}
#[inline(always)]
fn next_number(volume: i32) -> Number {
    if volume == store::FIRST_VOLUME {
        let list = head(header::NEXT_FILE);
        let file = get(list);
        return Number {
            list,
            next: file.wrapping_add(1),
            file,
        };
    }
    let list = head(header::NEXT_MEMORY_FILE);
    let file = (get(list) as u32 % store::LAST_FILE as u32) as i32 + 1;
    Number {
        list,
        next: file,
        file,
    }
}
/// A program can choose names for one bucket, and every lookup there would take long under the lock.
#[inline(always)]
fn is_crowded(bucket: At) -> bool {
    let mut entry = get(bucket);
    let mut count = 0;
    while entry > 0 {
        count += 1;
        if count == store::BUCKET_NAMES {
            return true;
        }
        entry = get(dentry_row(entry) + dentry::BUCKET_NEXT);
    }
    false
}
/// No C program could name such a file.
#[inline(always)]
fn has_zero(name: Name) -> bool {
    (0..name.bytes).any(|index| byte(name.at + index) == 0)
}
/// A new empty file with this name in `parent`. `NOT_HERE` when there is no room for it: TypeScript may make some, or says why.
#[inline(always)]
pub fn add_file(change: &mut Change, parent: i32, name: Name, maker: Maker) -> i32 {
    let directory = inode_row(parent);
    // Somebody may still work in a directory that was removed.
    if get(directory + inode::NLINK) == 0 {
        return -errno::NOENT;
    }
    if has_zero(name) {
        return NOT_HERE;
    }
    if !maker
        .who
        .may(directory, get(directory + inode::MODE), MAY_CHANGE)
    {
        return -errno::ACCES;
    }
    let bucket = name.bucket(parent);
    let volume = get(directory + inode::VOLUME);
    let number = next_number(volume);
    let cookie = get(directory + inode::COOKIE);
    let has_numbers =
        number.file > 0 && number.file <= store::LAST_FILE && cookie <= store::LAST_COOKIE;
    if load(head(header::FULL)) != 0
        || !has_numbers
        || !inodes().has(1)
        || !dentries().has(1 + slots(name.bytes))
        || is_crowded(bucket)
    {
        return NOT_HERE;
    }
    let times = take_time(maker.ms);
    let is_kept = volume == store::FIRST_VOLUME && get(head(header::DURABLE)) != 0;
    let new = inodes().next();
    let entry = dentries().next();
    let last = get(directory + inode::LAST);
    let link = if last == 0 {
        directory + inode::FIRST
    } else {
        dentry_row(last) + dentry::NEXT
    };
    // Of a free row, only the words that say it is free, or lead to the next one.
    change.note(number.list);
    new.note(change);
    change.note(new.row + inode::MODE);
    change.note(new.row + inode::DIRTY);
    entry.note(change);
    change.note(entry.row + dentry::PARENT);
    change.note(entry.row + dentry::NEXT);
    change.note(bucket);
    change.note(link);
    change.note(directory + inode::LAST);
    change.note(directory + inode::COOKIE);
    change.note(directory + inode::COUNT);
    change.note_long(directory + inode::MTIME);
    change.note_long(directory + inode::CTIME);
    change.open(new.number, parent);

    put(number.list, number.next);
    new.take();
    fill(new.row, maker, times, volume, number.file);
    dirty_inode(change, is_kept, new.number);

    entry.take();
    put_name(change, entry.row, name);
    put(entry.row + dentry::PARENT, parent);
    put(entry.row + dentry::CHILD, new.number);
    put(entry.row + dentry::HASH, name.hash as i32);
    put(entry.row + dentry::LENGTH, name.bytes as i32);
    put(entry.row + dentry::COOKIE, cookie);
    put(entry.row + dentry::NEXT, 0);
    put(entry.row + dentry::PREVIOUS, last);
    put(entry.row + dentry::DIRTY, 0);
    put(entry.row + dentry::BUCKET_NEXT, get(bucket));
    put(bucket, entry.number);
    put(link, entry.number);
    dirty_dentry(change, is_kept, entry.number);

    put(directory + inode::LAST, entry.number);
    put(directory + inode::COOKIE, cookie + 1);
    put(directory + inode::COUNT, get(directory + inode::COUNT) + 1);
    put_pair(directory + inode::MTIME, times.now);
    put_pair(directory + inode::CTIME, times.latest);
    dirty_inode(change, is_kept, parent);
    new.number
}
#[inline(always)]
fn fill(row: At, maker: Maker, times: Times, volume: i32, file: i32) {
    put(row + inode::MODE, file_type::FILE << 16 | maker.mode);
    put(row + inode::UID, maker.who.uid);
    put(row + inode::GID, maker.who.gid);
    put(row + inode::NLINK, 1);
    put_float(row + inode::SIZE, 0.0);
    put_pair(row + inode::ATIME, times.now);
    put_pair(row + inode::MTIME, times.now);
    put_pair(row + inode::CTIME, times.latest);
    put_pair(row + inode::CONTENTS, times.latest);
    put(row + inode::VOLUME, volume);
    put(row + inode::AUX, 0);
    put(row + inode::NAMED, 1);
    put(row + inode::DIRTY, 0);
    put(row + inode::FILE, file);
    put(row + inode::ABOVE, 0);
    put(row + inode::COOKIE, 0);
}
/// How many rows of their own the bytes of a name take.
#[inline(always)]
fn slots(bytes: u32) -> u32 {
    if bytes <= INLINE_NAME_BYTES {
        0
    } else {
        bytes.div_ceil(OVERFLOW_BYTES)
    }
}
#[inline(always)]
fn put_name(change: &mut Change, row: At, name: Name) {
    if name.bytes <= INLINE_NAME_BYTES {
        put_bytes(name.at, row + dentry::NAME, name.bytes);
        return;
    }
    let mut link = row + dentry::NAME;
    let mut done = 0;
    while done < name.bytes {
        let part = dentries().next();
        part.note(change);
        // A part of the name goes over this one.
        change.note(part.row + dentry::NEXT);
        change.mark();
        part.take();
        put(link, part.number);
        link = part.row + overflow::NEXT;
        put(link, 0);
        put_bytes(
            name.at + done,
            part.row + overflow::NAME,
            (name.bytes - done).min(OVERFLOW_BYTES),
        );
        done += OVERFLOW_BYTES;
    }
}
/// Whole words, with zeros after the last byte.
#[inline(always)]
fn put_bytes(from: At, to: At, bytes: u32) {
    let mut done = 0;
    while done + 4 <= bytes {
        put(to + done, get_unaligned(from + done) as i32);
        done += 4;
    }
    if done < bytes {
        put(to + done, last_word(from + done, bytes - done) as i32);
    }
}

/// Tell the disk Worker which rows to save. Only what is in its volume.
#[inline(always)]
fn dirty_inode(change: &mut Change, is_kept: bool, ino: i32) {
    if is_kept {
        dirty(
            change,
            inode_row(ino) + inode::DIRTY,
            head(header::DIRTY_INODES),
            ino,
        );
    }
}
#[inline(always)]
fn dirty_dentry(change: &mut Change, is_kept: bool, entry: i32) {
    if is_kept {
        dirty(
            change,
            dentry_row(entry) + dentry::DIRTY,
            head(header::DIRTY_DENTRIES),
            entry,
        );
    }
}
#[inline(always)]
fn dirty(change: &mut Change, link: At, list: At, number: i32) {
    change.is_for_disk = true;
    if get(link) == 0 {
        change.note(link);
        change.note(list);
        change.mark();
        put(link, get(list));
        put(list, number);
    }
}
