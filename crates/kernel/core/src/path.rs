//! From a path to an inode, on the store's tables. The path is in this Worker's area of the shared memory, where the calls put
//! it from registers. Without the lock another Worker may change names meanwhile, so a caller compares the sequence words after.
use abi::Answer;
use abi::layout::{
    dentry, file_type, inode, may, mode_flag, name_hash, overflow, proc, store,
    store_errno as errno,
};
use core::arch::wasm32::{i8x16_bitmask, i8x16_eq, u8x16_splat};
use ground::area::{self, Area};
use ground::at;
use ground::rows::*;
use ground::table::*;

/// A number that cannot be right, because somebody was changing it. Read again.
pub const TORN: i32 = -100_000;
/// Where a number is an inode, a descriptor or a negative answer, these are the two of `Answer`.
pub const NOT_HERE: i32 = Answer::NOT_HERE.0;
pub const BUSY: i32 = Answer::BUSY.0;
pub const SLASH: u8 = b'/';
const DOT: u8 = b'.';
pub const LOOP_MAX: u32 = 40;
/// What links on the way may say together. More counts as several calls, and TypeScript does the counting.
pub const MOST_LINK_TEXT: u32 = 128;
pub const LONGEST_NAME: u32 = store::LONGEST_NAME as u32;
const VECTOR_BYTES: u32 = 16;
const INLINE_NAME_BYTES: u32 = dentry::WORDS - dentry::NAME;
const OVERFLOW_BYTES: u32 = dentry::WORDS - overflow::NAME;
const NAME_LENGTH: u32 = store::NAME_LENGTH as u32;
const EVERYBODY_MAY_SEARCH: i32 = 0o111;

#[inline(always)]
pub fn type_of(mode: i32) -> i32 {
    (mode as u32 >> 16) as i32
}

/// Who asks, for the permission to search a directory.
#[derive(Clone, Copy, PartialEq)]
pub struct Who {
    pub uid: i32,
    pub gid: i32,
}
impl Who {
    #[inline(always)]
    pub fn of(process: At) -> Who {
        Who {
            uid: get(process + proc::UID),
            gid: get(process + proc::GID),
        }
    }
    #[inline(always)]
    fn may_search(self, row: At, mode: i32) -> bool {
        mode & EVERYBODY_MAY_SEARCH == EVERYBODY_MAY_SEARCH || self.may(row, mode, may::SEARCH)
    }
    /// Whether this user has all of `want` on the inode at `row`. Root has everything.
    #[inline(always)]
    pub fn may(self, row: At, mode: i32, want: i32) -> bool {
        self.uid == 0 || is_allowed(self.uid, self.gid, row, mode, want)
    }
}
/// To add names to a directory and take them away.
pub const MAY_CHANGE: i32 = may::WRITE | may::SEARCH;
#[inline(never)]
fn is_allowed(uid: i32, gid: i32, row: At, mode: i32, want: i32) -> bool {
    let bits = if get(row + inode::UID) == uid {
        mode >> 6
    } else if get(row + inode::GID) == gid {
        mode >> 3
    } else {
        mode
    };
    bits & want == want
}

/// A name in the path, with the hash that the tables use.
#[derive(Clone, Copy)]
pub struct Name {
    pub at: At,
    pub bytes: u32,
    pub hash: u32,
}
impl Name {
    #[inline(always)]
    pub fn new(at: At, bytes: u32) -> Name {
        let mut hash = 0u32;
        let mut done = 0;
        while done + 4 <= bytes {
            hash = mix(hash ^ get_unaligned(at + done));
            done += 4;
        }
        if done < bytes {
            hash = mix(hash ^ last_word(at + done, bytes - done));
        }
        Name {
            at,
            bytes,
            hash: hash ^ bytes,
        }
    }
    #[inline(always)]
    pub fn bucket(self, parent: i32) -> At {
        let mixed = (self.hash ^ (parent as u32).wrapping_mul(name_hash::WORD))
            .wrapping_mul(name_hash::BUCKET);
        at::buckets() + ((mixed ^ (mixed >> 15)) & at::bucket_mask()) * 4
    }
    /// The entry with this name in `parent`, or 0.
    #[inline(always)]
    pub fn find(self, parent: i32) -> i32 {
        let mut entry = get(self.bucket(parent));
        let mut left = at::dentry_count();
        while entry > 0 {
            let row = dentry_row(entry);
            if get(row + dentry::HASH) as u32 == self.hash
                && get(row + dentry::PARENT) == parent
                && self.is_in(row)
            {
                return entry;
            }
            entry = get(row + dentry::BUCKET_NEXT);
            left -= 1;
            if left == 0 {
                return TORN;
            }
        }
        0
    }
    #[inline(always)]
    fn is_in(self, row: At) -> bool {
        if get(row + dentry::LENGTH) as u32 & NAME_LENGTH != self.bytes {
            return false;
        }
        if self.bytes <= INLINE_NAME_BYTES {
            same(row + dentry::NAME, self.at, self.bytes)
        } else {
            is_long_name(row, self.at, self.bytes)
        }
    }
}
/// Whether a name of over 28 bytes, which is in slots of its own, has these bytes.
#[inline(never)]
fn is_long_name(row: At, at: At, bytes: u32) -> bool {
    let mut slot = get(row + dentry::NAME);
    let mut done = 0;
    while done < bytes {
        let part = dentry_row(slot);
        if !same(
            part + overflow::NAME,
            at + done,
            (bytes - done).min(OVERFLOW_BYTES),
        ) {
            return false;
        }
        slot = get(part + overflow::NEXT);
        done += OVERFLOW_BYTES;
    }
    true
}
#[inline(always)]
fn mix(x: u32) -> u32 {
    let mixed = x.wrapping_mul(name_hash::WORD);
    mixed ^ (mixed >> 15)
}
/// One to three bytes, with zeros above them.
#[inline(always)]
pub fn last_word(at: At, bytes: u32) -> u32 {
    get_unaligned(at) & ((1 << (8 * bytes)) - 1)
}
#[inline(always)]
fn same(a: At, b: At, bytes: u32) -> bool {
    if bytes < 4 {
        return last_word(a, bytes) == last_word(b, bytes);
    }
    if bytes < 8 {
        return get_unaligned(a) == get_unaligned(b)
            && get_unaligned(a + bytes - 4) == get_unaligned(b + bytes - 4);
    }
    let last = bytes - 8;
    let mut done = 0;
    while done < last {
        if get_long(a + done) != get_long(b + done) {
            return false;
        }
        done += 8;
    }
    get_long(a + last) == get_long(b + last)
}
#[inline(always)]
fn next_slash(mut at: At) -> At {
    let slashes = u8x16_splat(SLASH);
    loop {
        let found = i8x16_bitmask(i8x16_eq(get_vector(at), slashes));
        if found != 0 {
            return at + found.trailing_zeros();
        }
        at += VECTOR_BYTES;
    }
}

/// Where a walk ended: the inode or a negative answer, and whether the last name is a link, so that following links matters.
#[derive(Clone, Copy)]
pub struct Walked {
    pub ino: i32,
    pub ends_in_link: bool,
}
/// Why a name is missing. The directory may be one whose names are on disk, still come, or are computed. TypeScript knows them.
#[inline(always)]
pub fn missing(directory: At, mode: i32) -> i32 {
    let is_elsewhere = mode & (mode_flag::NAMES_COME | mode_flag::NAMES_COMPUTED) != 0
        || get(directory + inode::ABSENT) != 0;
    if is_elsewhere {
        NOT_HERE
    } else {
        -errno::NOENT
    }
}
/// Follow `bytes` bytes at `at` from `start`. There is at least one byte. What is behind them may be read and overwritten.
#[inline(always)]
pub fn walk(area: Area, who: Who, start: i32, at: At, bytes: u32, follow: bool) -> Walked {
    let mut walked = Walked {
        ino: start,
        ends_in_link: false,
    };
    // All links on the way count, not only nested ones: links that name each other branch without end.
    let mut links = 0;
    let mut linked = 0;
    let mut p = at;
    let mut end = at + bytes;
    if byte(p) == SLASH {
        walked.ino = store::ROOT_INO;
    }
    put_byte(end, SLASH);
    loop {
        let row = inode_row(walked.ino);
        let mode = get(row + inode::MODE);
        let is_directory = type_of(mode) == file_type::DIR;
        let from = skip_slashes(p, end);
        if from == end {
            if from > p && !is_directory {
                walked.ino = -errno::NOTDIR;
            }
            return walked;
        }
        if !is_directory {
            walked.ino = -errno::NOTDIR;
            return walked;
        }
        if !who.may_search(row, mode) {
            walked.ino = -errno::ACCES;
            return walked;
        }
        p = next_slash(from);
        match dots(from, p - from) {
            1 => continue,
            2 => {
                // What was above a removed directory may be gone too, or in another row by now.
                if get(row + inode::NLINK) == 0 {
                    walked.ino = NOT_HERE;
                    return walked;
                }
                walked.ino = get(row + inode::PARENT);
                continue;
            }
            _ => {}
        }
        if p - from > LONGEST_NAME {
            walked.ino = -errno::NAMETOOLONG;
            return walked;
        }
        let entry = Name::new(from, p - from).find(walked.ino);
        if entry <= 0 {
            walked.ino = if entry == 0 {
                missing(row, mode)
            } else {
                entry
            };
            return walked;
        }
        let child = get(dentry_row(entry) + dentry::CHILD);
        if type_of(get(inode_row(child) + inode::MODE)) != file_type::LINK {
            walked.ino = child;
            continue;
        }
        walked.ends_in_link |= p == end;
        if p == end && !follow {
            walked.ino = child;
            return walked;
        }
        links += 1;
        let next = if links > LOOP_MAX {
            -errno::LOOP as i64
        } else {
            through(area, child, p, end, &mut linked)
        };
        if next < 0 {
            walked.ino = next as i32;
            return walked;
        }
        p = next as u32;
        end = p + (next >> 32) as u32;
        if byte(p) == SLASH {
            walked.ino = store::ROOT_INO;
        }
    }
}
#[inline(always)]
fn skip_slashes(mut at: At, end: At) -> At {
    while at < end && byte(at) == SLASH {
        at += 1;
    }
    at
}
/// What a link says, followed by what is left of the path, in the buffer that is free. The two take turns. Answers its place, and
/// its length above that.
#[inline(always)]
fn through(area: Area, link: i32, rest: At, end: At, linked: &mut u32) -> i64 {
    let bytes = size_of_link(link);
    *linked += bytes;
    if bytes == 0 || *linked > MOST_LINK_TEXT {
        return NOT_HERE as i64;
    }
    put_together(area, link, bytes, rest, end)
}
#[inline(never)]
fn put_together(area: Area, link: i32, bytes: u32, rest: At, end: At) -> i64 {
    let to = area.other_path(rest);
    link_text(link, bytes, to);
    let left = end - rest;
    let all = bytes + left;
    if all > area::LONGEST_PATH {
        return NOT_HERE as i64;
    }
    copy(rest, to + bytes, left);
    put_byte(to + all, SLASH);
    (all as i64) << 32 | to as i64
}
#[inline(always)]
pub fn dots(at: At, bytes: u32) -> u32 {
    if bytes > 2 || byte(at) != DOT || (bytes == 2 && byte(at + 1) != DOT) {
        0
    } else {
        bytes
    }
}
/// How long the text of a link is, or 0 when it is longer than what is taken here.
#[inline(always)]
pub fn size_of_link(link: i32) -> u32 {
    let size = get_float(inode_row(link) + inode::SIZE);
    // Never a trap: another Worker may be writing it.
    if size > 0.0 && size <= MOST_LINK_TEXT as f64 {
        size as u32
    } else {
        0
    }
}
/// Copy the text of a link to `to`, where there is room for whole slots. It is in slots of names, one after another.
#[inline(always)]
pub fn link_text(link: i32, bytes: u32, to: At) {
    let mut slot = get(inode_row(link) + inode::DIRECT);
    let mut done = 0;
    while done < bytes {
        let part = dentry_row(slot);
        copy_slot(part + overflow::NAME, to + done);
        slot = get(part + overflow::NEXT);
        done += OVERFLOW_BYTES;
    }
}
#[inline(always)]
fn copy_slot(from: At, to: At) {
    for vector in 0..OVERFLOW_BYTES / VECTOR_BYTES {
        put_vector(
            to + vector * VECTOR_BYTES,
            get_vector(from + vector * VECTOR_BYTES),
        );
    }
    put_long(to + OVERFLOW_BYTES - 8, get_long(from + OVERFLOW_BYTES - 8));
}
const _: () = assert!(OVERFLOW_BYTES % VECTOR_BYTES == 8);
#[inline(always)]
pub fn copy(from: At, to: At, bytes: u32) {
    unsafe { core::ptr::copy_nonoverlapping(from as *const u8, to as *mut u8, bytes as usize) };
}
