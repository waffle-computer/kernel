//! From a path to an inode, on the store's tables. The path is in this Worker's area of the shared memory, where the calls put
//! it from registers. Without the lock another Worker may change names meanwhile, so a caller compares the sequence words after.
use crate::asks::missed;
use crate::proc::{self, Lead};
use abi::Refusal;
use abi::layout::{Errno, FileType, may, mode_flag, store};
use core::arch::wasm32::{i8x16_bitmask, i8x16_eq, u8x16_splat};
use ground::Cut;
use ground::bytes::Bytes;
use ground::host;
use ground::ids::{EntryId, InodeId, Node, ProcId, Slot};
use ground::lock::{Outside, Quiet};
use ground::packed::Packed;
use ground::tables::area::{Area, PATH_ROOM, Side, TRAIL};
use ground::tables::processes::{Gid, Process, Uid};
use ground::tables::store::{Entry, Inode, Mode, NamePiece, bucket, entry_count};

pub const SLASH: u8 = b'/';
const DOT: u8 = b'.';
pub const LOOP_MAX: u32 = 40;
/// What links on the way may say together.
pub const MOST_LINK_TEXT: u32 = store::MOST_LINK_TEXT as u32;
const LONGEST_LINK: u32 = store::PAGE_BYTES as u32;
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
    /// It goes through `/proc`, where only somebody with the lock looks.
    UnderLock,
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

/// Why a name is missing. The directory may be one whose names are on disk, and TypeScript knows those. Or its names come from the
/// page.
#[inline(always)]
pub fn missing(area: &Area, directory: InodeId, name: Name) -> Refusal {
    let row = directory.row();
    let mode = row.mode().get();
    if row.is_absent().get() {
        Refusal::NotHere
    } else if mode.has(mode_flag::NAMES_COME) {
        missed(area, directory, name.text, name.hash)
    } else {
        Errno::ENOENT.into()
    }
}

/// Where one text has led.
#[derive(Clone, Copy)]
enum Reached {
    End(Node),
    /// A name in the directory `from` is a link. `rest` is where the text goes on behind it, if it does.
    Link {
        from: Node,
        link: Node,
        rest: Option<u32>,
    },
    /// Not to its end: the rest of it, from `place` on, begins at `at`.
    Way {
        at: Node,
        place: u32,
    },
}
/// Somebody who may look into `/proc`: the process that asks, and the proof that nothing changes there meanwhile.
#[derive(Clone, Copy)]
struct Looks<'held> {
    quiet: Quiet<'held>,
    process: Slot,
}
/// Follows a path that is in the first of the two places of the Worker's area. It stays as it is there. What a link on the way
/// says goes to the second one, and what is left behind that link waits on the trail until the text is read to its end.
pub struct Walk<'held> {
    area: &'static Area,
    who: Who,
    looks: Option<Looks<'held>>,
    /// The link whose text is being read, or nothing for the path itself.
    text: Option<Node>,
    /// How much waits on the trail.
    waiting: u32,
    /// All links on the way count, not only nested ones: links that name each other branch without end.
    links: u32,
    linked: u32,
    /// Whether the last name is a link, so that following links matters.
    pub ends_in_link: bool,
}
impl<'held> Walk<'held> {
    /// One that doesn't go into `/proc`.
    #[inline(always)]
    pub fn new(area: &'static Area, who: Who) -> Walk<'held> {
        Walk {
            area,
            who,
            looks: None,
            text: None,
            waiting: 0,
            links: 0,
            linked: 0,
            ends_in_link: false,
        }
    }
    /// Follows the first `bytes` bytes from `start`, through the names of the store only.
    #[inline(always)]
    pub fn follow_stored(
        &mut self,
        start: Node,
        bytes: u32,
        follow: bool,
    ) -> Result<InodeId, Miss> {
        match self.follow(start, bytes, follow)? {
            Node::Stored(inode) => Ok(inode),
            Node::Computed(_) => Err(Miss::UnderLock),
        }
    }
    /// There is at least one byte. The one behind them becomes a slash. When this ends at the link of an open file though it
    /// follows links, the path leads to that open file itself, which is a pipe or something else that has no name.
    #[inline(always)]
    fn follow(&mut self, start: Node, bytes: u32, follow: bool) -> Result<Node, Miss> {
        self.area.path(Side::First).put_byte(bytes, SLASH);
        let mut at = start;
        let mut place = 0;
        loop {
            let (path, end) = self.reading(bytes)?;
            // A link that somebody else changes meanwhile may have become shorter.
            if place >= end {
                return Err(Miss::Torn);
            }
            if place == 0 && path.byte(0) == SLASH {
                at = Node::Stored(InodeId::ROOT);
            }
            let reached = match at {
                Node::Stored(inode) => self.go(path, end, place, inode)?,
                Node::Computed(file) => self.step(path, end, place, at, file, follow)?,
            };
            match reached {
                Reached::End(found) if self.waiting == 0 => return Ok(found),
                Reached::End(found) => {
                    at = found;
                    place = self.go_back();
                }
                Reached::Way {
                    at: found,
                    place: next,
                } => {
                    at = found;
                    place = next;
                }
                Reached::Link { from, link, rest } => {
                    if self.is_last(rest) {
                        self.ends_in_link = true;
                        if !follow {
                            return Ok(link);
                        }
                    }
                    self.go_through(link, rest)?;
                    at = from;
                    place = 0;
                }
            }
        }
    }
    /// Whether a link is the last name of the whole path.
    #[inline(always)]
    fn is_last(&self, rest: Option<u32>) -> bool {
        rest.is_none() && self.text.is_none()
    }
    /// Goes on from name to name, to the end of this text or to a link.
    #[inline(always)]
    fn go(&self, path: &Bytes, end: u32, mut place: u32, mut at: InodeId) -> Result<Reached, Miss> {
        loop {
            let row = at.row();
            let mode = row.mode().get();
            let is_directory = mode.is(FileType::Dir);
            let from = skip_slashes(path, place, end);
            if from == end && (from == place || is_directory) {
                return Ok(Reached::End(Node::Stored(at)));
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
                Dots::Above => {
                    at = above(at, row)?;
                    continue;
                }
                Dots::Neither => {}
            }
            if name.len() > LONGEST_NAME {
                return Err(Errno::ENAMETOOLONG.into());
            }
            let name = Name::new(name);
            let Some(entry) = name.find(at)? else {
                if !mode.has(mode_flag::NAMES_COMPUTED) {
                    return Err(missing(self.area, at, name).into());
                }
                return Ok(Reached::Way {
                    at: Node::Computed(ProcId::TOP),
                    place: from,
                });
            };
            let child = entry.row().child().get().ok_or(Miss::Torn)?;
            if child.row().mode().get().is(FileType::Link) {
                return Ok(Reached::Link {
                    from: Node::Stored(at),
                    link: Node::Stored(child),
                    rest: if place < end { Some(place) } else { None },
                });
            }
            at = child;
        }
    }
    /// Goes on by one name in a directory of `/proc`. `at` is the same as `directory`.
    #[inline(always)]
    fn step(
        &mut self,
        path: &Bytes,
        end: u32,
        place: u32,
        at: Node,
        directory: ProcId,
        follow: bool,
    ) -> Result<Reached, Miss> {
        let Looks { quiet, process } = self.looks.ok_or(Miss::UnderLock)?;
        let from = skip_slashes(path, place, end);
        if !proc::is_directory(directory) {
            return Err(Errno::ENOTDIR.into());
        }
        if from == end {
            return Ok(Reached::End(at));
        }
        if !proc::may_search(quiet, self.who.uid, directory) {
            return Err(Errno::EACCES.into());
        }
        let next = next_slash(path, from);
        let name = path.part(from, next - from);
        if name.len() > LONGEST_NAME {
            return Err(Errno::ENAMETOOLONG.into());
        }
        let found = match Dots::of(name) {
            Dots::Here => Some(at),
            Dots::Above => proc::above(quiet, directory).unpack(),
            Dots::Neither => proc::child(quiet, directory, name).map(Node::Computed),
        }
        .ok_or(Errno::ENOENT)?;
        let rest = if next < end { Some(next) } else { None };
        let Node::Computed(link) = found else {
            return Ok(on(found, rest));
        };
        if !proc::is_link(link) {
            return Ok(on(found, rest));
        }
        if self.is_last(rest) {
            self.ends_in_link = true;
            if !follow {
                return Ok(Reached::End(found));
            }
        }
        match proc::lead(quiet, self.who.uid, process, link)? {
            Lead::To(node) => {
                self.count_link()?;
                Ok(on(node, rest))
            }
            Lead::Path => Ok(Reached::Link {
                from: at,
                link: found,
                rest,
            }),
        }
    }
    #[inline(always)]
    fn count_link(&mut self) -> Result<(), Errno> {
        self.links += 1;
        if self.links > LOOP_MAX {
            return Err(Errno::ELOOP);
        }
        Ok(())
    }
    /// From here on the text of a link is read. What is left from `rest` on waits, if there is any.
    #[inline(always)]
    fn go_through(&mut self, link: Node, rest: Option<u32>) -> Result<(), Errno> {
        self.count_link()?;
        self.linked += self.size_of(link).ok_or(Errno::ENOENT)?;
        if self.linked > MOST_LINK_TEXT {
            return Err(Errno::ELOOP);
        }
        if let Some(rest) = rest {
            const { assert!(LOOP_MAX <= TRAIL) };
            let waits = self.area.trail().at(self.waiting);
            waits.text().put(self.text);
            waits.place().put(rest);
            self.waiting += 1;
        }
        self.text = Some(link);
        Ok(())
    }
    /// Goes on with what has waited last, and tells from where.
    #[inline(always)]
    fn go_back(&mut self) -> u32 {
        self.waiting -= 1;
        let waited = self.area.trail().at(self.waiting);
        self.text = waited.text().get();
        waited.place().get()
    }
    /// How long the text of a link is. Nothing when it leads nowhere.
    #[inline(always)]
    fn size_of(&self, link: Node) -> Option<u32> {
        match link {
            Node::Stored(link) => size_of_link(link),
            Node::Computed(link) => proc::exe_bytes(self.looks?.quiet, self.area, link),
        }
    }
    /// The bytes that are being read, and how many. `own` is how long the path itself is.
    #[inline(always)]
    fn reading(&self, own: u32) -> Result<(&'static Bytes, u32), Miss> {
        let Some(link) = self.text else {
            return Ok((self.area.path(Side::First), own));
        };
        let to = self.area.path(Side::Second);
        let bytes = match link {
            Node::Stored(link) => {
                let bytes = size_of_link(link).ok_or(Miss::Torn)?;
                lay_out_link(self.area, Side::Second, link, bytes);
                bytes
            }
            Node::Computed(link) => {
                let looks = self.looks.ok_or(Miss::UnderLock)?;
                let bytes = proc::copy_exe(looks.quiet, self.area, link, to);
                to.put_byte(bytes, SLASH);
                bytes
            }
        };
        Ok((to, bytes))
    }
}
/// A text goes on at `at`, or ends there when it has no rest.
#[inline(always)]
fn on(at: Node, rest: Option<u32>) -> Reached {
    match rest {
        Some(place) => Reached::Way { at, place },
        None => Reached::End(at),
    }
}
/// Follows a path wherever it goes, also through `/proc`. `looks` is the process that asks.
#[inline(never)]
#[expect(clippy::too_many_arguments, reason = "each of them is one register")]
pub fn walk_all(
    quiet: Quiet,
    area: &'static Area,
    looks: Slot,
    uid: Uid,
    gid: Gid,
    start: Node,
    bytes: u32,
    follow: bool,
) -> Packed<Result<Node, Refusal>> {
    let mut walk = Walk::new(area, Who { uid, gid });
    walk.looks = Some(Looks {
        quiet,
        process: looks,
    });
    let walked = walk.follow(start, bytes, follow);
    Packed::new(walked.map_err(|miss| match miss {
        Miss::Refused(refusal) => refusal,
        // Nobody changes anything now, so the tables are wrong. TypeScript says what it finds.
        Miss::Torn | Miss::UnderLock => Refusal::NotHere,
    }))
}
#[inline(never)]
pub fn lay_out_link(area: &Area, side: Side, link: InodeId, bytes: u32) {
    let path = area.path(side);
    link_text(link, bytes, path);
    path.put_byte(bytes, SLASH);
    area.linked().put(area.linked().get() + bytes);
}
/// What links have said counts as calls, as a long path does. A program could make this Worker read much with a short path.
#[inline(always)]
pub fn charge_links(outside: &Outside, area: &Area) {
    const TEXT_PER_CALL: u32 = 128;
    let linked = area.linked().get();
    if linked >= TEXT_PER_CALL {
        area.linked().put(linked % TEXT_PER_CALL);
        host::spend(outside, linked / TEXT_PER_CALL);
    }
}
/// What `..` means in a directory. After somebody has removed that one, the directory above it may be gone too, or another file may
/// have its row by now. Then `..` is the directory itself.
#[inline(always)]
fn above(at: InodeId, row: &Inode) -> Result<InodeId, Miss> {
    let parent = row.parent().get();
    if !row.links().is(0) {
        return parent.ok_or(Miss::Torn);
    }
    Ok(parent
        .filter(|parent| is_still_above(parent.row(), row))
        .unwrap_or(at))
}
#[inline(never)]
fn is_still_above(parent: &Inode, row: &Inode) -> bool {
    parent.mode().get().is(FileType::Dir)
        && !parent.links().is(0)
        && row.above().is(parent.file().get() & !store::ON_DISK)
        && row.volume().is(parent.volume().get())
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

/// How long the text of a link is. Nothing when it leads nowhere.
#[inline(always)]
pub fn size_of_link(link: InodeId) -> Option<u32> {
    let size = link.row().size().get();
    if size > 0.0 && size <= LONGEST_LINK as f64 {
        Some(size as u32)
    } else {
        None
    }
}
/// Copies the text of a link to `to`, where there is room for whole pieces.
#[inline(always)]
fn link_text(link: InodeId, bytes: u32, to: &Bytes) {
    const { assert!(LONGEST_LINK.div_ceil(NamePiece::BYTES) * NamePiece::BYTES <= PATH_ROOM) };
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
