//! `stat` without the lock, and the paths that this Worker remembers.
use crate::path::*;
use abi::layout::{area, file_system, file_type, head as header, inode, kept, store};
use core::arch::wasm32::*;
use ground::area::Area;
use ground::rows::*;
use ground::table::*;

const TRIES: u32 = 64;
const PIECE_BYTES: u32 = 64;
const VECTOR_BYTES: u32 = 16;
/// Answers that hold with links followed, and not followed.
const HOLDS_EITHER: i32 = 0b11;

/// Up to 64 bytes of a path, as they came in registers. What is past its end is zero.
#[derive(Clone, Copy)]
pub struct Head64(pub v128, pub v128, pub v128, pub v128);
impl Head64 {
    #[inline(always)]
    pub fn cut(self, bytes: u32) -> Head64 {
        Head64(
            kept_bytes(self.0, bytes, 0),
            kept_bytes(self.1, bytes, 1),
            kept_bytes(self.2, bytes, 2),
            kept_bytes(self.3, bytes, 3),
        )
    }
    #[inline(always)]
    pub fn put(self, at: At) {
        put_vector(at, self.0);
        put_vector(at + VECTOR_BYTES, self.1);
        put_vector(at + 2 * VECTOR_BYTES, self.2);
        put_vector(at + 3 * VECTOR_BYTES, self.3);
    }
    #[inline(always)]
    pub fn at(at: At) -> Head64 {
        Head64(
            get_vector(at),
            get_vector(at + VECTOR_BYTES),
            get_vector(at + 2 * VECTOR_BYTES),
            get_vector(at + 3 * VECTOR_BYTES),
        )
    }
    #[inline(always)]
    fn is_at(self, at: At) -> bool {
        let first = v128_or(
            v128_xor(get_vector(at), self.0),
            v128_xor(get_vector(at + VECTOR_BYTES), self.1),
        );
        let second = v128_or(
            v128_xor(get_vector(at + 2 * VECTOR_BYTES), self.2),
            v128_xor(get_vector(at + 3 * VECTOR_BYTES), self.3),
        );
        !v128_any_true(v128_or(first, second))
    }
    #[inline(always)]
    fn fold(self) -> u64 {
        fold(self.0, 0) ^ fold(self.1, 9) ^ fold(self.2, 18) ^ fold(self.3, 27)
    }
}
/// The `index`th vector of a path with zeros from its end on.
#[inline(always)]
fn kept_bytes(value: v128, bytes: u32, index: u32) -> v128 {
    let left = bytes as i32 - (index * VECTOR_BYTES) as i32;
    let places = i8x16(0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15);
    v128_and(value, i8x16_gt(i8x16_splat(left as i8), places))
}
#[inline(always)]
fn fold(value: v128, turn: u32) -> u64 {
    u64x2_extract_lane::<0>(value).rotate_left(turn)
        ^ u64x2_extract_lane::<1>(value).rotate_left(turn + 13)
}

/// One question about a path. Its first 64 bytes are in registers, and longer ones in the area already.
#[derive(Clone, Copy)]
pub struct Question {
    pub area: Area,
    pub who: Who,
    pub start: i32,
    pub bytes: u32,
    pub follow: bool,
    pub path: Head64,
}
impl Question {
    /// Where this Worker remembers the answer, if it does.
    #[inline(always)]
    pub fn entry(self) -> At {
        let mixed = (self.path.fold() ^ ((self.start as u64) << 32 | self.bytes as u64))
            .wrapping_mul(0x9E37_79B9_7F4A_7C15);
        self.area
            .remembered((mixed >> (64 - area::KEPT_BITS)) as u32)
    }
    /// The remembered inode or errno, or 0. It is right as long as `is_current` says so.
    #[inline(always)]
    pub fn recall(self, entry: At) -> i32 {
        let same = self.bytes <= PIECE_BYTES
            && get(entry + kept::LENGTH) == self.bytes as i32
            && get(entry + kept::START) == self.start
            && get(entry + kept::UID) == self.who.uid
            && get(entry + kept::GID) == self.who.gid
            && get(entry + kept::HOLDS) >> self.follow as i32 & 1 != 0
            && self.path.is_at(entry + kept::PATH);
        if same { get(entry + kept::INO) } else { 0 }
    }
    /// Put the path where `walk` reads it.
    #[inline(always)]
    pub fn lay_out(self) {
        if self.bytes <= PIECE_BYTES {
            self.path.put(self.area.path());
        }
    }
}
/// A path that led somewhere still does while nothing moved. One that led nowhere may do so once there is a new name, or once
/// somebody may search a directory. Both numbers only grow, so their sum stays the same only when both do.
#[inline(always)]
fn version(moved: i32, names: i32, ino: i32) -> i32 {
    if ino > 0 {
        moved
    } else {
        moved.wrapping_add(names)
    }
}
/// Plain loads are enough for a yes: what is remembered held together once, and each half held until its own look. So both held
/// until the first of the two looks, whichever that was. WebKit made atomic loads as cheap as these only in October 2026.
#[inline(always)]
pub fn is_current(entry: At, ino: i32) -> bool {
    let names = if ino > 0 { 0 } else { get(head(header::NAMES)) };
    version(get(head(header::MOVED)), names, ino) == get(entry + kept::VERSION)
}

/// What `stat` tells, in the area. Answers where, or a negative answer.
#[inline(always)]
pub fn stat(question: Question) -> i32 {
    let entry = question.entry();
    let ino = question.recall(entry);
    if ino != 0 {
        let answer = recalled(question.area, entry, ino);
        if answer != TORN {
            return answer;
        }
    }
    let Question {
        area,
        who,
        start,
        bytes,
        follow,
        path: _,
    } = question;
    for _ in 0..TRIES {
        question.lay_out();
        let answer = stat_by_name(area, who.uid, who.gid, start, bytes, follow, entry);
        if answer != TORN {
            return answer;
        }
        if bytes > PIECE_BYTES {
            // The walk wrote over the path, and only the program has it.
            break;
        }
    }
    // Names keep changing. TypeScript takes the lock.
    NOT_HERE
}
#[inline(always)]
fn recalled(area: Area, entry: At, ino: i32) -> i32 {
    if !is_current(entry, ino) {
        return TORN;
    }
    if ino < 0 {
        return ino;
    }
    if get(inode_row(ino) + inode::SEQ) != get(entry + kept::SEQ) {
        return read_again(area.fence(), entry, ino);
    }
    (entry + kept::FOUND) as i32
}
/// The path still leads there, but the inode has changed.
#[inline(never)]
fn read_again(fence: At, entry: At, ino: i32) -> i32 {
    // Here the order counts. The path must still lead there after the first look at the sequence of what is read now.
    let before = load(inode_row(ino) + inode::SEQ);
    if load(head(header::MOVED)) != get(entry + kept::VERSION) {
        return TORN;
    }
    // Odd, so that nobody takes half of it for an answer.
    put(entry + kept::SEQ, -1);
    if !read_row(fence, entry + kept::FOUND, ino, before) {
        return TORN;
    }
    put(entry + kept::SEQ, before);
    (entry + kept::FOUND) as i32
}
#[inline(never)]
fn stat_by_name(
    area: Area,
    uid: i32,
    gid: i32,
    start: i32,
    bytes: u32,
    follow: bool,
    entry: At,
) -> i32 {
    let moved = load(head(header::MOVED));
    let names = load(head(header::NAMES));
    if names & 1 != 0 {
        return TORN;
    }
    let who = Who { uid, gid };
    let at = area.path();
    let path = Head64::at(at);
    let Walked { ino, ends_in_link } = walk(area, who, start, at, bytes, follow);
    let is_kept = bytes <= PIECE_BYTES && moved & 1 == 0 && ino > TORN;
    let to = if is_kept {
        entry + kept::FOUND
    } else {
        area.out()
    };
    if is_kept {
        // What was here is written over.
        put(entry + kept::LENGTH, 0);
    }
    let before = if ino > 0 {
        load(inode_row(ino) + inode::SEQ)
    } else {
        0
    };
    if ino > 0 {
        if is_unusual(ino) {
            return NOT_HERE;
        }
        if !read_row(area.fence(), to, ino, before) {
            return TORN;
        }
    }
    area.settle_loads();
    if load(head(header::NAMES)) != names || load(head(header::MOVED)) != moved {
        return TORN;
    }
    if is_kept {
        put(entry + kept::VERSION, version(moved, names, ino));
        put(entry + kept::START, start);
        put(
            entry + kept::HOLDS,
            if ends_in_link {
                1 << follow as i32
            } else {
                HOLDS_EITHER
            },
        );
        put(entry + kept::INO, ino);
        put(entry + kept::UID, uid);
        put(entry + kept::GID, gid);
        put(entry + kept::SEQ, before);
        path.put(entry + kept::PATH);
        put(entry + kept::LENGTH, bytes as i32);
    }
    if ino > 0 { to as i32 } else { ino }
}
/// What a program is told about a device or a pipe is not all in the tables. TypeScript also answers for a row that is just
/// being freed.
#[inline(always)]
fn is_unusual(ino: i32) -> bool {
    let kind = type_of(get(inode_row(ino) + inode::MODE));
    kind != file_type::FILE && kind != file_type::DIR && kind != file_type::LINK
}
/// The number of the file system and the mode: the volume, the type and the permissions, from the top.
const VOLUME_SHIFT: i32 = 24;
const SHOWN_MODE: i32 = 0xff << 16 | store::PERMISSIONS;
/// Copy what the inode at `ino` says, as programs want it and in the order of `area::OUT`. False if it was changing.
#[inline(always)]
fn read_row(fence: At, out: At, ino: i32, before: i32) -> bool {
    let row = inode_row(ino);
    let mode = get(row + inode::MODE);
    if before & 1 != 0 || mode == 0 {
        return false;
    }
    put(out, get(row + inode::FILE) & !store::ON_DISK);
    put(
        out + 4,
        mode & SHOWN_MODE | (file_system::FILES + get(row + inode::VOLUME)) << VOLUME_SHIFT,
    );
    put(out + 8, get(row + inode::UID));
    put(out + 12, get(row + inode::GID));
    put(out + 16, get(row + inode::NLINK));
    put(out + 20, 0);
    // Never a trap: torn halves may be anything, and then the answer is thrown away.
    put_pair(out + 24, get_float(row + inode::SIZE) as i64);
    put_pair(out + 32, get_pair(row + inode::ATIME));
    put_pair(out + 40, get_pair(row + inode::MTIME));
    put_pair(out + 48, get_pair(row + inode::CTIME));
    // Cheaper than atomic loads of all fields, which JavaScriptCore makes slow.
    ground::table::store(fence, 0);
    load(row + inode::SEQ) == before
}
