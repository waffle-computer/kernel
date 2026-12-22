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

/// Take a row. 0 when the table is full.
#[inline(always)]
fn take(change: &mut Change, table: Table) -> i32 {
    let free = get(table.free);
    if free != 0 {
        change.set(table.free, get(table.rows + free as u32 * table.row_bytes + table.link));
        return free;
    }
    let next = get(table.high);
    if next as u32 >= table.count {
        return 0;
    }
    change.set(table.high, next + 1);
    next
}
#[inline(always)]
pub fn take_handle(change: &mut Change) -> i32 {
    take(change, HANDLES)
}
#[inline(always)]
pub fn has_handle() -> bool {
    get(HANDLES.free) != 0 || (get(HANDLES.high) as u32) < HANDLES.count
}
/// Give a handle back.
#[inline(always)]
pub fn free_handle(change: &mut Change, number: i32) {
    let row = store::HANDLES + number as u32 * handle::WORDS;
    change.set(row + handle::INODE, 0);
    change.set(row + handle::NEXT, get(HANDLES.free));
    change.set(HANDLES.free, number);
}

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
    if load(head(header::FULL)) != 0 {
        return NOT_HERE;
    }
    change.open(head(header::NAMES));
    let ino = new_inode(change, maker);
    if ino == 0 || !attach(change, parent, ino, name) {
        return NOT_HERE;
    }
    change.set_float(directory + inode::MTIME, maker.now);
    change.set_float(directory + inode::CTIME, maker.now);
    dirty_inode(change, parent);
    ino
}
#[inline(always)]
fn new_inode(change: &mut Change, maker: Maker) -> i32 {
    let ino = take(change, INODES);
    if ino == 0 {
        return 0;
    }
    let row = inode_row(ino);
    change.open(row + inode::SEQ);
    change.set(row + inode::MODE, file_type::FILE << 16 | maker.mode);
    change.set(row + inode::UID, maker.who.uid);
    change.set(row + inode::GID, maker.who.gid);
    change.set(row + inode::NLINK, 1);
    change.set_float(row + inode::SIZE, 0.0);
    change.set_float(row + inode::ATIME, maker.now);
    change.set_float(row + inode::MTIME, maker.now);
    change.set_float(row + inode::CTIME, maker.now);
    change.set(row + inode::DIRTY, 0);
    change.set(row + inode::COOKIE, FIRST_COOKIE);
    change.set(row + inode::AUX, 0);
    dirty_inode(change, ino);
    ino
}
/// Give the name in `parent` to `ino`. The names are open.
#[inline(always)]
fn attach(change: &mut Change, parent: i32, ino: i32, name: Name) -> bool {
    let entry = take(change, DENTRIES);
    if entry == 0 {
        return false;
    }
    let row = dentry_row(entry);
    if !put_name(change, row, name) {
        return false;
    }
    let directory = inode_row(parent);
    let bucket = name.bucket(parent);
    let last = get(directory + inode::LAST);
    change.open(directory + inode::SEQ);
    change.set(row + dentry::PARENT, parent);
    change.set(row + dentry::CHILD, ino);
    change.set(row + dentry::HASH, name.hash as i32);
    change.set(row + dentry::LENGTH, name.bytes as i32);
    change.set(row + dentry::COOKIE, get(directory + inode::COOKIE));
    change.set(row + dentry::NEXT, 0);
    change.set(row + dentry::PREVIOUS, last);
    change.set(row + dentry::DIRTY, 0);
    change.set(row + dentry::BUCKET_NEXT, get(bucket));
    change.set(bucket, entry);
    change.set(if last == 0 { directory + inode::FIRST } else { dentry_row(last) + dentry::NEXT }, entry);
    change.set(directory + inode::LAST, entry);
    change.add(directory + inode::COOKIE, 1);
    change.add(directory + inode::COUNT, 1);
    dirty_dentry(change, entry);
    true
}
#[inline(always)]
fn put_name(change: &mut Change, row: At, name: Name) -> bool {
    if name.bytes <= INLINE_NAME_BYTES {
        put_bytes(change, name.at, row + dentry::NAME, name.bytes);
        return true;
    }
    let mut link = row + dentry::NAME;
    let mut done = 0;
    while done < name.bytes {
        let slot = take(change, DENTRIES);
        if slot == 0 {
            return false;
        }
        change.set(link, slot);
        let part = dentry_row(slot);
        link = part + overflow::NEXT;
        change.set(link, 0);
        put_bytes(change, name.at + done, part + overflow::NAME, (name.bytes - done).min(OVERFLOW_BYTES));
        done += OVERFLOW_BYTES;
    }
    true
}
/// Whole words, with zeros after the last byte.
#[inline(always)]
fn put_bytes(change: &mut Change, from: At, to: At, bytes: u32) {
    let mut done = 0;
    while done + 4 <= bytes {
        change.set(to + done, get_unaligned(from + done) as i32);
        done += 4;
    }
    if done < bytes {
        change.set(to + done, last_word(from + done, bytes - done) as i32);
    }
}

/// Tell the disk Worker which rows to save. Only with a volume.
#[inline(always)]
pub fn dirty_inode(change: &mut Change, ino: i32) {
    dirty(change, inode_row(ino) + inode::DIRTY, head(header::DIRTY_INODES), ino);
}
#[inline(always)]
fn dirty_dentry(change: &mut Change, entry: i32) {
    dirty(change, dentry_row(entry) + dentry::DIRTY, head(header::DIRTY_DENTRIES), entry);
}
#[inline(always)]
fn dirty(change: &mut Change, mark: At, list: At, number: i32) {
    if get(head(header::DURABLE)) == 0 {
        return;
    }
    change.is_for_disk = true;
    if get(mark) == 0 {
        change.set(mark, get(list));
        change.set(list, number);
    }
}
