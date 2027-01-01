//! `stat` without the lock, and the paths that this Worker remembers.
use crate::attributes::tell_nameless;
use crate::calls::{Caller, Given};
use crate::filled::{counted, pages_or_later};
use crate::path::{
    Ending, Everywhere, Goal, Miss, Nameless, Walk, Who, charge_links, count_links_from, walk_all,
};
use crate::proc;
use crate::terminals::{self, TerminalName};
use abi::Refusal;
use abi::layout::{Errno, FileType, area, file_system, store};
use core::arch::wasm32::*;
use ground::Place;
use ground::bytes::Bytes;
use ground::ids::{InodeId, Node};
use ground::lock::{self, Outside, Quiet};
use ground::tables::area::{Area, Found, Kept, Led, Side};
use ground::tables::processes::{Gid, Process, Uid};
use ground::tables::store::{Mode, head};
use ground::word::Named;

const TRIES: u32 = 64;
const PIECE_BYTES: u32 = abi::REGISTERS;
const VECTOR: u32 = 16;
/// Answers that hold with links followed, and not followed.
const HOLDS_EITHER: u32 = 0b11;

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
    pub fn put(self, to: &Bytes) {
        to.put_vector(0, self.0);
        to.put_vector(VECTOR, self.1);
        to.put_vector(2 * VECTOR, self.2);
        to.put_vector(3 * VECTOR, self.3);
    }
    #[inline(always)]
    pub fn at(from: &Bytes) -> Head64 {
        Head64(
            from.vector(0),
            from.vector(VECTOR),
            from.vector(2 * VECTOR),
            from.vector(3 * VECTOR),
        )
    }
    #[inline(always)]
    fn is_at(self, from: &Bytes) -> bool {
        let there = Head64::at(from);
        let first = v128_or(v128_xor(there.0, self.0), v128_xor(there.1, self.1));
        let second = v128_or(v128_xor(there.2, self.2), v128_xor(there.3, self.3));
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
    let left = bytes as i32 - (index * VECTOR) as i32;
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
    pub area: &'static Area,
    pub who: Who,
    /// The thread that asks. `/proc/self` is its process.
    pub thread: &'static Process,
    pub start: Node,
    pub bytes: u32,
    pub follow: bool,
    pub path: Head64,
    /// How many links it has gone through before, when it goes on where it has left a folder of the computer. Otherwise 0.
    pub passed: u32,
}
impl Question {
    /// Where this Worker remembers the answer, if it does.
    #[inline(always)]
    fn entry(self) -> &'static Kept {
        const MIX: u64 = 0x9E37_79B9_7F4A_7C15;
        let asked = (self.start.word() as u32 as u64) << 32 | self.bytes as u64;
        let mixed = (self.path.fold() ^ asked).wrapping_mul(MIX);
        self.area
            .kept((mixed >> (u64::BITS - area::KEPT_BITS)) as u32)
    }
    /// Where the path led when this Worker last followed it. It is right as long as `is_current` says so.
    #[inline(always)]
    fn recall(self, entry: &Kept) -> Option<Led> {
        let is_same = self.bytes <= PIECE_BYTES
            && entry.length().is(self.bytes)
            && entry.start().is(Some(self.start))
            && entry.uid().is(self.who.uid)
            && entry.gid().is(self.who.gid)
            && entry.holds().get() >> self.follow as u32 & 1 != 0
            && self.path.is_at(entry.path());
        if is_same { entry.led().get() } else { None }
    }
    /// Where the path leads, when that is remembered and still so.
    #[inline(always)]
    pub fn known(self) -> Option<Result<Goal, Errno>> {
        let entry = self.entry();
        let led = self.recall(entry).filter(|&led| is_current(entry, led))?;
        Some(match led {
            Led::To(inode) => Ok(Goal::new(Node::Stored(inode), entry.name().get())),
            Led::Nowhere(errno) => Err(errno),
        })
    }
    /// The answer that this Worker remembers. `Torn` when it has none, or when that is no longer right.
    #[inline(always)]
    fn remembered(self) -> Result<&'static Found, Miss> {
        let entry = self.entry();
        let led = self.recall(entry).ok_or(Miss::Torn)?;
        recalled(self.area, entry, led)
    }
    /// Follows the path, which is laid out, also through `/proc`. `follow` is about a link at its end.
    #[inline(always)]
    pub fn walk(self, quiet: Quiet, follow: bool) -> Result<Goal, Refusal> {
        let Question {
            area,
            who,
            thread,
            start,
            bytes,
            ..
        } = self;
        let looks = thread.home().get();
        walk_all(quiet, area, looks, who.uid, who.gid, start, bytes, follow).unpack()
    }
    /// Put the path where a walk reads it.
    #[inline(always)]
    pub fn lay_out(self) {
        if self.bytes <= PIECE_BYTES {
            self.path.put(self.area.path(Side::First));
        }
        count_links_from(self.area, self.passed);
    }
}
/// A path that led somewhere still does while nothing moved. One that led nowhere may do so once there is a new name, or once
/// somebody may search a directory. Both numbers only grow, so their sum stays the same only when both do.
#[inline(always)]
fn version(moved: i32, names: i32, led: Led) -> i32 {
    match led {
        Led::To(_) => moved,
        Led::Nowhere(_) => moved.wrapping_add(names),
    }
}
/// Plain loads are enough for a yes: what is remembered held together once, and each half held until its own look. So both held
/// until the first of the two looks, whichever that was. WebKit made atomic loads as cheap as these only in October 2026.
#[inline(always)]
fn is_current(entry: &Kept, led: Led) -> bool {
    let names = match led {
        Led::To(_) => 0,
        Led::Nowhere(_) => head().names().get(),
    };
    entry
        .version()
        .is(version(head().moved().get(), names, led))
}

/// What `stat` tells, in the area.
#[inline(always)]
pub fn stat(outside: &mut Outside, me: Caller, given: Given) -> Result<&'static Found, Refusal> {
    // Only once, because a try without the lock may write over it.
    let given = given.loaded(me);
    if let Some(question) = given.alone(me)
        && let Some(found) = without_lock(outside, question?)
    {
        return found.map(|found| counted(me.area(), found));
    }
    // The path goes through `/proc`, another thread could change where it starts, or names keep changing. Under the lock nothing does.
    let found = lock::with(outside, me.worker, |locked| {
        let question = given.by(locked.quiet(), me)?;
        let seen = question.remembered().or_else(|miss| match miss {
            Miss::Refused(_) => Err(miss),
            Miss::Torn | Miss::UnderLock => look(question),
        });
        seen.or_else(|miss| match miss {
            Miss::Refused(refusal) => Err(refusal),
            Miss::Torn | Miss::UnderLock => look_locked(locked.quiet(), me, question),
        })
    });
    charge_links(outside, me.area());
    found.map(|found| counted(me.area(), found))
}
/// Nothing when names kept changing.
#[inline(always)]
fn without_lock(outside: &Outside, question: Question) -> Option<Result<&'static Found, Refusal>> {
    match question.remembered() {
        Ok(found) => return Some(Ok(found)),
        Err(Miss::Refused(refusal)) => return Some(Err(refusal)),
        Err(Miss::Torn | Miss::UnderLock) => {}
    }
    for _ in 0..TRIES {
        let found = match look(question) {
            Ok(found) => Ok(found),
            Err(Miss::Refused(refusal)) => Err(refusal),
            Err(Miss::Torn) => continue,
            Err(Miss::UnderLock) => return None,
        };
        charge_links(outside, question.area);
        return Some(found);
    }
    None
}
#[inline(always)]
fn look_locked(quiet: Quiet, me: Caller, question: Question) -> Result<&'static Found, Refusal> {
    question.lay_out();
    let Question { area, thread, .. } = question;
    let out = area.out();
    match question.walk(quiet, question.follow)?.ending() {
        Ending::File(Node::Stored(inode)) => {
            let row = inode.row();
            if !read_row(area, out, inode, row.seq().get()) {
                unreadable(quiet, inode);
            }
            let name = TerminalName::at(row);
            if name.is_some_and(|name| !name.is_there()) {
                return Err(Errno::ENOENT.into());
            }
            if let Some(name) = name {
                terminals::tell_named(out, name);
            }
        }
        Ending::File(Node::Computed(file)) => {
            proc::stat(quiet, file, thread.home().get(), out)?;
        }
        Ending::Nameless(Nameless { file, .. }) => {
            tell_nameless(quiet, me.number(), file).unpack()?;
        }
    }
    Ok(out)
}
#[inline(always)]
fn look(question: Question) -> Result<&'static Found, Miss> {
    question.lay_out();
    let entry = question.entry();
    let Question {
        area,
        who,
        start,
        bytes,
        follow,
        ..
    } = question;
    match stat_by_name(area, who.uid, who.gid, start, bytes, follow, entry) {
        Told::Kept => Ok(entry.found()),
        Told::Out => Ok(area.out()),
        Told::Missed(miss) => Err(miss),
    }
}
#[inline(always)]
fn recalled(area: &Area, entry: &'static Kept, led: Led) -> Result<&'static Found, Miss> {
    if !is_current(entry, led) {
        return Err(Miss::Torn);
    }
    let inode = match led {
        Led::To(inode) => inode,
        Led::Nowhere(errno) => return Err(errno.into()),
    };
    let is_same = entry.seq().is(inode.row().seq().get());
    if is_same || read_again(area, entry, inode) {
        Ok(entry.found())
    } else {
        Err(Miss::Torn)
    }
}
/// The path still leads there, but the inode has changed. Whether it could be read.
#[inline(never)]
fn read_again(area: &Area, entry: &Kept, inode: InodeId) -> bool {
    // Odd, so that nobody takes half of it for an answer.
    const NOTHING: i32 = -1;
    // Here the order counts. The path must still lead there after the first look at the sequence of what is read now.
    let before = inode.row().seq().load();
    if !entry.version().is(head().moved().load()) {
        return false;
    }
    entry.seq().put(NOTHING);
    let is_whole = read_row(area, entry.found(), inode, before);
    if is_whole {
        entry.seq().put(before);
    }
    is_whole
}
/// Where the answer is.
#[derive(Clone, Copy)]
enum Told {
    Kept,
    Out,
    Missed(Miss),
}
#[inline(never)]
fn stat_by_name(
    area: &'static Area,
    uid: Uid,
    gid: Gid,
    start: Node,
    bytes: u32,
    follow: bool,
    entry: &Kept,
) -> Told {
    let moved = head().moved().load();
    let names = head().names().load();
    if names & 1 != 0 {
        return Told::Missed(Miss::Torn);
    }
    // What the page has answered holds only for the call that has asked.
    let has_asked = area.asker().get().is_some();
    // One that has gone through links before may be too long for that, and right without them.
    let is_whole = area.links().is(0);
    let can_keep = bytes <= PIECE_BYTES && moved & 1 == 0 && !has_asked && is_whole;
    let path = Head64::at(area.path(Side::First));
    let mut walk = Walk::new(area, Who { uid, gid }, Everywhere, None);
    let walked = walk.follow_stored(start, bytes, follow);
    if can_keep {
        // What was here is written over.
        entry.length().put(0);
    }
    let mut before = 0;
    if let Ok(inode) = walked {
        before = inode.row().seq().load();
        if TerminalName::at(inode.row()).is_some() {
            return Told::Missed(Miss::UnderLock);
        }
        let to = if can_keep { entry.found() } else { area.out() };
        if !read_row(area, to, inode, before) {
            return Told::Missed(Miss::Torn);
        }
    }
    area.fence().settle_loads();
    if head().names().load() != names || head().moved().load() != moved {
        return Told::Missed(Miss::Torn);
    }
    let led = match walked {
        Ok(inode) => Led::To(inode),
        Err(Miss::Refused(Refusal::Errno(errno))) => Led::Nowhere(errno),
        Err(miss) => return Told::Missed(miss),
    };
    if can_keep {
        entry.version().put(version(moved, names, led));
        entry.start().put(Some(start));
        entry.holds().put(if walk.ends_in_link {
            1 << follow as u32
        } else {
            HOLDS_EITHER
        });
        entry.led().put(led);
        entry.name().put(walk.name);
        entry.uid().put(uid);
        entry.gid().put(gid);
        entry.seq().put(before);
        path.put(entry.path());
        entry.length().put(bytes);
    }
    match led {
        Led::To(_) if can_keep => Told::Kept,
        Led::To(_) => Told::Out,
        Led::Nowhere(errno) => Told::Missed(errno.into()),
    }
}
/// The number of the file system and the mode: the volume, the type and the permissions, from the top.
#[inline(always)]
pub fn shown(mode: Mode, volume: i32) -> u32 {
    const VOLUME: u32 = 24;
    const SHOWN: u32 = 0xff << 16 | store::PERMISSIONS as u32;
    mode.bits() & SHOWN | ((file_system::FILES + volume) as u32) << VOLUME
}
/// Copies what an inode says, as programs want it, but for what `counted` does. False if it was changing.
#[inline(always)]
pub fn read_row(area: &Area, to: &Found, inode: InodeId, before: i32) -> bool {
    let row = inode.row();
    let kind = row.mode().get();
    if before & 1 != 0 || kind.bits() == 0 {
        return false;
    }
    let device_or_pages = match kind.kind() {
        Some(FileType::Char) => row.aux().get() as u32,
        Some(FileType::File) => pages_or_later(inode),
        _ => 0,
    };
    to.file().put(row.file().get() & !store::ON_DISK);
    to.mode().put(shown(kind, row.volume().get()));
    to.uid().put(row.uid().get());
    to.gid().put(row.gid().get());
    to.links().put(row.links().get());
    to.device_or_pages().put(device_or_pages);
    // Never a trap: torn halves may be anything, and then the answer is thrown away.
    to.size().put(row.size().get() as i64);
    to.accessed().put(row.accessed().get());
    to.modified().put(row.modified().get());
    to.changed().put(row.changed().get());
    // Cheaper than atomic loads of all fields, which JavaScriptCore makes slow.
    area.fence().settle_loads();
    row.seq().load() == before
}
/// Under the lock every file can be read that somebody finds. So the tables are wrong, and this says which way: the row is free, or a
/// change of it was never ended. Otherwise somebody has changed it without the lock.
#[cold]
#[inline(never)]
pub fn unreadable(_: Quiet, inode: InodeId) -> ! {
    let row = inode.row();
    let is_open = row.seq().get() & 1 != 0;
    let place = match row.mode().get() {
        _ if is_open => Place::UnfinishedInode,
        Mode::FREE => Place::FreeInode,
        _ => Place::UnreadableInode,
    };
    ground::broken(place, inode.number())
}
