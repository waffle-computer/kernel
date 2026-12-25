//! From a path to an inode, on the store's tables. The path is in this Worker's area of the shared memory, where the calls put
//! it from registers. Without the lock another Worker may change names meanwhile, so a caller compares the sequence words after.
use abi::Refusal;
use abi::layout::{Errno, FileType, may, mode_flag, store};
use core::arch::wasm32::{i8x16_bitmask, i8x16_eq, u8x16_splat};
use core::num::NonZeroU32;
use ground::bytes::Bytes;
use ground::ids::{EntryId, InodeId};
use ground::tables::area::{Area, LONGEST_PATH, Side};
use ground::tables::processes::{Gid, Process, Uid};
use ground::tables::store::{Entry, Inode, Mode, NamePiece, bucket, entry_count};

pub const SLASH: u8 = b'/';
const DOT: u8 = b'.';
pub const LOOP_MAX: u32 = 40;
/// What links on the way may say together. More counts as several calls, and TypeScript does the counting.
pub const MOST_LINK_TEXT: u32 = 128;
pub const LONGEST_NAME: u32 = store::LONGEST_NAME as u32;
const VECTOR: u32 = 16;
const LONG: u32 = 8;
const WORD: u32 = 4;

/// Why a path leads nowhere.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Miss {
    Refused(Refusal),
    /// What was read cannot be right, because somebody was changing it. Read again.
    Torn,
}
impl From<Refusal> for Miss {
    #[inline(always)]
    fn from(refusal: Refusal) -> Miss {
        Miss::Refused(refusal)
    }
}
impl From<Errno> for Miss {
    #[inline(always)]
    fn from(errno: Errno) -> Miss {
        Miss::Refused(Refusal::Errno(errno))
    }
}

/// Who asks, for the permission to search a directory.
#[derive(Clone, Copy, PartialEq)]
pub struct Who {
    pub uid: Uid,
    pub gid: Gid,
}
impl Who {
    #[inline(always)]
    pub fn of(process: &Process) -> Who {
        Who {
            uid: process.uid().get(),
            gid: process.gid().get(),
        }
    }
    #[inline(always)]
    fn may_search(self, row: &Inode, mode: Mode) -> bool {
        const EVERYBODY: u32 = 0o111;
        mode.bits() & EVERYBODY == EVERYBODY || self.may(row, mode, may::SEARCH)
    }
    /// Whether this user has all of `want`, which is of the bits in `layout::may`. Root has everything.
    #[inline(always)]
    pub fn may(self, row: &Inode, mode: Mode, want: i32) -> bool {
        self.uid == Uid::ROOT || is_allowed(self.uid, self.gid, row, mode, want as u32)
    }
}
#[inline(never)]
fn is_allowed(uid: Uid, gid: Gid, row: &Inode, mode: Mode, want: u32) -> bool {
    const OWNER: u32 = 6;
    const GROUP: u32 = 3;
    let bits = if row.uid().is(uid) {
        mode.bits() >> OWNER
    } else if row.gid().is(gid) {
        mode.bits() >> GROUP
    } else {
        mode.bits()
    };
    bits & want == want
}

/// A name in the path, with the hash that the tables use.
#[derive(Clone, Copy)]
pub struct Name<'path> {
    pub text: &'path Bytes,
    pub hash: u32,
}
impl<'path> Name<'path> {
    #[inline(always)]
    pub fn new(text: &'path Bytes) -> Name<'path> {
        let mut hash = 0u32;
        let mut done = 0;
        while done + WORD <= text.len() {
            hash = mix(hash ^ text.word(done));
            done += WORD;
        }
        if done < text.len() {
            hash = mix(hash ^ text.last_word(done));
        }
        Name {
            text,
            hash: hash ^ text.len(),
        }
    }
    /// The entry with this name in `parent`.
    #[inline(always)]
    pub fn find(self, parent: InodeId) -> Result<Option<EntryId>, Miss> {
        let mut next = bucket(parent, self.hash).get();
        let mut left = entry_count();
        while let Some(entry) = next {
            let row = entry.row();
            if row.hash().is(self.hash) && row.parent().is(Some(parent)) && self.is_in(row) {
                return Ok(Some(entry));
            }
            next = row.bucket_next().get();
            left -= 1;
            if left == 0 {
                return Err(Miss::Torn);
            }
        }
        Ok(None)
    }
    #[inline(always)]
    fn is_in(self, row: &Entry) -> bool {
        let bytes = self.text.len();
        if row.name_bytes() != bytes {
            return false;
        }
        if bytes <= Entry::NAME_BYTES {
            same(row.name().part(0, bytes), self.text)
        } else {
            is_long_name(row, self.text)
        }
    }
}
/// Whether a name of over 28 bytes, which is in rows of its own, has these bytes.
#[inline(never)]
fn is_long_name(row: &Entry, text: &Bytes) -> bool {
    let mut next = row.pieces().get();
    let mut done = 0;
    while done < text.len() {
        let Some(piece) = next.map(EntryId::piece) else {
            return false;
        };
        let bytes = (text.len() - done).min(NamePiece::BYTES);
        if !same(piece.bytes().part(0, bytes), text.part(done, bytes)) {
            return false;
        }
        next = piece.next().get();
        done += NamePiece::BYTES;
    }
    true
}
#[inline(always)]
fn mix(x: u32) -> u32 {
    let mixed = x.wrapping_mul(abi::layout::name_hash::WORD);
    mixed ^ (mixed >> 15)
}
/// Whether two pieces of the same length have the same bytes.
#[inline(always)]
fn same(a: &Bytes, b: &Bytes) -> bool {
    let bytes = a.len();
    if bytes < WORD {
        return a.last_word(0) == b.last_word(0);
    }
    if bytes < LONG {
        return a.word(0) == b.word(0) && a.word(bytes - WORD) == b.word(bytes - WORD);
    }
    let last = bytes - LONG;
    let mut done = 0;
    while done < last {
        if a.long(done) != b.long(done) {
            return false;
        }
        done += LONG;
    }
    a.long(last) == b.long(last)
}

/// Why a name is missing. The directory may be one whose names are on disk, still come, or are computed. TypeScript knows them.
#[inline(always)]
pub fn missing(directory: &Inode, mode: Mode) -> Refusal {
    let is_elsewhere =
        mode.has(mode_flag::NAMES_COME | mode_flag::NAMES_COMPUTED) || directory.is_absent().get();
    if is_elsewhere {
        Refusal::NotHere
    } else {
        Errno::ENOENT.into()
    }
}

/// Follows a path that is in the Worker's area.
pub struct Walk {
    area: &'static Area,
    who: Who,
    /// Where the path is now. A link on the way is put together with the rest in the other one, and the two take turns.
    side: Side,
    /// All links on the way count, not only nested ones: links that name each other branch without end.
    links: u32,
    linked: u32,
    /// Whether the last name is a link, so that following links matters.
    pub ends_in_link: bool,
}
impl Walk {
    #[inline(always)]
    pub fn new(area: &'static Area, who: Who) -> Walk {
        Walk {
            area,
            who,
            side: Side::First,
            links: 0,
            linked: 0,
            ends_in_link: false,
        }
    }
    /// Follows the first `bytes` bytes from `start`. There is at least one. What is behind them may be read and written over.
    #[inline(always)]
    pub fn follow(&mut self, start: InodeId, bytes: u32, follow: bool) -> Result<InodeId, Miss> {
        let mut path = self.area.path(self.side);
        let mut at = if path.byte(0) == SLASH {
            InodeId::ROOT
        } else {
            start
        };
        let mut place = 0;
        let mut end = bytes;
        path.put_byte(end, SLASH);
        loop {
            let row = at.row();
            let mode = row.mode().get();
            // From here on the path is about files that are not in the tables. TypeScript asks whoever has them.
            if mode.has(mode_flag::OUTSIDE) {
                return Err(Refusal::NotHere.into());
            }
            let is_directory = mode.is(FileType::Dir);
            let from = skip_slashes(path, place, end);
            if from == end && (from == place || is_directory) {
                return Ok(at);
            }
            if !is_directory {
                return Err(Errno::ENOTDIR.into());
            }
            if !self.who.may_search(row, mode) {
                return Err(Errno::EACCES.into());
            }
            place = next_slash(path, from);
            let name = path.part(from, place - from);
            match Dots::of(name) {
                Dots::Here => continue,
                // What was above a removed directory may be gone too, or in another row by now.
                Dots::Above if row.links().is(0) => return Err(Refusal::NotHere.into()),
                Dots::Above => {
                    at = row.parent().get().ok_or(Miss::Torn)?;
                    continue;
                }
                Dots::Neither => {}
            }
            if name.len() > LONGEST_NAME {
                return Err(Errno::ENAMETOOLONG.into());
            }
            let entry = Name::new(name).find(at)?;
            let entry = entry.ok_or_else(|| missing(row, mode))?.row();
            let child = entry.child().get().ok_or(Miss::Torn)?;
            if !child.row().mode().get().is(FileType::Link) {
                at = child;
                continue;
            }
            let is_last = place == end;
            self.ends_in_link |= is_last;
            if is_last && !follow {
                return Ok(child);
            }
            end = self.go_through(child, place, end - place)?;
            path = self.area.path(self.side);
            place = 0;
            if path.byte(0) == SLASH {
                at = InodeId::ROOT;
            }
        }
    }
    /// Puts together what a link says and the `left` bytes that are left of the path. Answers how long that is.
    #[inline(always)]
    fn go_through(&mut self, link: InodeId, from: u32, left: u32) -> Result<u32, Refusal> {
        self.links += 1;
        if self.links > LOOP_MAX {
            return Err(Errno::ELOOP.into());
        }
        let bytes = size_of_link(link).ok_or(Refusal::NotHere)?;
        self.linked += bytes;
        if self.linked > MOST_LINK_TEXT {
            return Err(Refusal::NotHere);
        }
        self.side = self.side.other();
        put_together(self.area, self.side, link, bytes, from, left)
            .map(NonZeroU32::get)
            .ok_or(Refusal::NotHere)
    }
}
/// Nothing when it is too long.
#[inline(never)]
fn put_together(
    area: &Area,
    side: Side,
    link: InodeId,
    bytes: u32,
    from: u32,
    left: u32,
) -> Option<NonZeroU32> {
    let to = area.path(side);
    link_text(link, bytes, to);
    let all = bytes + left;
    if all > LONGEST_PATH {
        return None;
    }
    area.take_rest(side, bytes, from, left);
    to.put_byte(all, SLASH);
    NonZeroU32::new(all)
}
#[inline(always)]
fn skip_slashes(path: &Bytes, mut place: u32, end: u32) -> u32 {
    while place < end && path.byte(place) == SLASH {
        place += 1;
    }
    place
}
/// There is one behind each path.
#[inline(always)]
fn next_slash(path: &Bytes, mut place: u32) -> u32 {
    let slashes = u8x16_splat(SLASH);
    loop {
        let found = i8x16_bitmask(i8x16_eq(path.vector(place), slashes));
        if found != 0 {
            return place + found.trailing_zeros();
        }
        place += VECTOR;
    }
}
/// The two names that are no names.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Dots {
    Here,
    Above,
    Neither,
}
impl Dots {
    #[inline(always)]
    pub fn of(name: &Bytes) -> Dots {
        if name.len() > 2 || name.byte(0) != DOT {
            return Dots::Neither;
        }
        if name.len() == 1 {
            return Dots::Here;
        }
        if name.byte(1) == DOT {
            Dots::Above
        } else {
            Dots::Neither
        }
    }
}

/// How long the text of a link is. Nothing when it is longer than what is taken here.
#[inline(always)]
pub fn size_of_link(link: InodeId) -> Option<u32> {
    let size = link.row().size().get();
    if size > 0.0 && size <= MOST_LINK_TEXT as f64 {
        Some(size as u32)
    } else {
        None
    }
}
/// Copies the text of a link to `to`, where there is room for whole pieces.
#[inline(always)]
pub fn link_text(link: InodeId, bytes: u32, to: &Bytes) {
    let mut next = link.row().text().get();
    let mut done = 0;
    while let Some(piece) = next.filter(|_| done < bytes).map(EntryId::piece) {
        copy_piece(piece.bytes(), to.part(done, NamePiece::BYTES));
        next = piece.next().get();
        done += NamePiece::BYTES;
    }
}
#[inline(always)]
fn copy_piece(from: &Bytes, to: &Bytes) {
    const { assert!(NamePiece::BYTES % VECTOR == LONG) };
    for vector in 0..NamePiece::BYTES / VECTOR {
        to.put_vector(vector * VECTOR, from.vector(vector * VECTOR));
    }
    to.put_long(NamePiece::BYTES - LONG, from.long(NamePiece::BYTES - LONG));
}
