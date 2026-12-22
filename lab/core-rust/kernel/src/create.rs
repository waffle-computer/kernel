//! A new file under a name: its inode and its entry in the directory. The lock is held, and every change goes to the list.
//! Everything that takes `&mut Change` is inlined, so that the change stays in registers.
use crate::change::{Change, head};
use crate::layout::{dentry, dentry_flag, disk_state, file_type, handle, head as header, inode, overflow, store, store_errno as errno};
use crate::path::*;
use crate::table::*;

const FIRST_COOKIE: i32 = 3;
const INLINE_NAME_BYTES: u32 = dentry::WORDS - dentry::NAME;
const OVERFLOW_BYTES: u32 = dentry::WORDS - overflow::NAME;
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
const INODES: Table =
    Table { free: head(header::INODE_FREE), high: head(header::INODE_HIGH), rows: store::INODES, row_bytes: inode::WORDS, count: store::MAX_INODES, link: inode::DIRTY };
const DENTRIES: Table =
    Table { free: head(header::DENTRY_FREE), high: head(header::DENTRY_HIGH), rows: store::DENTRIES, row_bytes: dentry::WORDS, count: store::MAX_DENTRIES, link: dentry::NEXT };
const HANDLES: Table =
    Table { free: head(header::HANDLE_FREE), high: head(header::HANDLE_HIGH), rows: store::HANDLES, row_bytes: handle::WORDS, count: store::MAX_HANDLES, link: handle::NEXT };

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
        if free != 0 { Free { number, row, list: self.free, next: get(row + self.link) } } else { Free { number, row, list: self.high, next: number + 1 } }
    }
}
#[inline(always)]
pub fn has_handle() -> bool {
    HANDLES.has(1)
}
#[inline(always)]
pub fn next_handle() -> Free {
    HANDLES.next()
}
/// Give a handle back. Its inode and the list are noted.
#[inline(always)]
pub fn free_handle(row: At, number: i32) {
    put(row + handle::INODE, 0);
    put(row + handle::NEXT, get(HANDLES.free));
    put(HANDLES.free, number);
}
pub const FREE_HANDLES: At = HANDLES.free;

/// What a new file gets from whoever makes it.
#[derive(Clone, Copy)]
pub struct Maker {
    pub who: Who,
    pub mode: i32,
    pub now: f64,
}
/// A new empty file with this name in `parent`. `NOT_HERE` when a table is full: TypeScript may make room.
#[inline(always)]
pub fn add_file(change: &mut Change, parent: i32, name: Name, maker: Maker) -> i32 {
    let directory = inode_row(parent);
    // Somebody may still work in a directory that was removed.
    if get(directory + inode::NLINK) == 0 {
        return -errno::NOENT;
    }
    if !maker.who.may(directory, get(directory + inode::MODE), May::CHANGE) {
        return -errno::ACCES;
    }
    if load(head(header::FULL)) != 0 || !INODES.has(1) || !DENTRIES.has(1 + slots(name.bytes)) {
        return NOT_HERE;
    }
    let new = INODES.next();
    let entry = DENTRIES.next();
    let bucket = name.bucket(parent);
    let last = get(directory + inode::LAST);
    let link = if last == 0 { directory + inode::FIRST } else { dentry_row(last) + dentry::NEXT };
    // Of a free row, only the words that say it is free, or lead to the next one.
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
    change.note_float(directory + inode::MTIME);
    change.note_float(directory + inode::CTIME);
    change.open(new.number, parent);

    new.take();
    fill(new.row, maker);
    dirty_inode(change, new.number);

    entry.take();
    put_name(change, entry.row, name);
    let cookie = get(directory + inode::COOKIE);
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
    dirty_dentry(change, entry.number);

    put(directory + inode::LAST, entry.number);
    put(directory + inode::COOKIE, cookie + 1);
    put(directory + inode::COUNT, get(directory + inode::COUNT) + 1);
    put_float(directory + inode::MTIME, maker.now);
    put_float(directory + inode::CTIME, maker.now);
    dirty_inode(change, parent);
    new.number
}
#[inline(always)]
fn fill(row: At, maker: Maker) {
    put(row + inode::MODE, file_type::FILE << 16 | maker.mode);
    put(row + inode::UID, maker.who.uid);
    put(row + inode::GID, maker.who.gid);
    put(row + inode::NLINK, 1);
    put_float(row + inode::SIZE, 0.0);
    put_float(row + inode::ATIME, maker.now);
    put_float(row + inode::MTIME, maker.now);
    put_float(row + inode::CTIME, maker.now);
    put(row + inode::DIRTY, 0);
    put(row + inode::COOKIE, FIRST_COOKIE);
    put(row + inode::AUX, 0);
}
/// How many rows of their own the bytes of a name take.
#[inline(always)]
fn slots(bytes: u32) -> u32 {
    if bytes <= INLINE_NAME_BYTES { 0 } else { bytes.div_ceil(OVERFLOW_BYTES) }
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
        let part = DENTRIES.next();
        part.note(change);
        // A part of the name goes over this one.
        change.note(part.row + dentry::NEXT);
        change.mark();
        part.take();
        put(link, part.number);
        link = part.row + overflow::NEXT;
        put(link, 0);
        put_bytes(name.at + done, part.row + overflow::NAME, (name.bytes - done).min(OVERFLOW_BYTES));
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

/// Tell the disk Worker which rows to save. Only with a volume.
#[inline(always)]
fn dirty_inode(change: &mut Change, ino: i32) {
    dirty(change, inode_row(ino) + inode::DIRTY, head(header::DIRTY_INODES), ino);
}
#[inline(always)]
fn dirty_dentry(change: &mut Change, entry: i32) {
    dirty(change, dentry_row(entry) + dentry::DIRTY, head(header::DIRTY_DENTRIES), entry);
}
#[inline(always)]
fn dirty(change: &mut Change, link: At, list: At, number: i32) {
    if get(head(header::DURABLE)) == 0 {
        return;
    }
    change.is_for_disk = true;
    if get(link) == 0 {
        change.note(link);
        change.note(list);
        change.mark();
        put(link, get(list));
        put(list, number);
    }
}
