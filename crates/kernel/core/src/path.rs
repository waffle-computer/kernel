//! From a path to an inode, on the store's tables. The path is in this Worker's area of the shared memory, where the calls put
//! it from registers. Without the lock another Worker may change names meanwhile, so a caller compares the sequence words after.
use crate::asks::missed;
use crate::needs::Need;
use crate::outside::{self, Entrance};
use crate::proc::{self, Lead};
use abi::Refusal;
use abi::layout::{Absent, Errno, FileType, may, mode_bit, mode_flag, store};
use abi::stored::Stored;
use core::arch::wasm32::{i8x16_bitmask, i8x16_eq, u8x16_splat};
use core::ops::ControlFlow;
use ground::Cut;
use ground::Place;
use ground::bytes::Bytes;
use ground::host;
use ground::ids::{EntryId, FileId, InodeId, Node, NodeWord, ProcId, Slot};
use ground::lock::{Outside, Quiet};
use ground::packed::Packed;
use ground::tables::area::{Area, PATH_ROOM, Side, TRAIL};
use ground::tables::processes::{Command, Gid, Process, Uid};
use ground::tables::store::{Entry, Inode, Mode, NamePiece, OpenedBy, bucket, entry_count};
use ground::word::Named;

pub const SLASH: u8 = b'/';
const DOT: u8 = b'.';
pub const LOOP_MAX: u32 = 40;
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
impl Miss {
    /// Of somebody who has the lock and looks everywhere. Nobody changes anything meanwhile, so another reason would mean that
    /// the tables are wrong.
    #[inline(always)]
    pub fn when_quiet(self) -> Refusal {
        match self {
            Miss::Refused(refusal) => refusal,
            Miss::Torn => ground::broken(Place::TornPath, 0),
            // Whoever comes here goes into `/proc` as well.
            Miss::UnderLock => ground::trap(),
        }
    }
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
    pub const ROOT: Who = Who {
        uid: Uid::ROOT,
        gid: Gid::ROOT,
    };
    /// The user of all programs that don't choose another one.
    pub const PROGRAMS: Who = Who {
        uid: Uid::PROGRAMS,
        gid: Gid::PROGRAMS,
    };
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
    let rights = Rights {
        mode,
        ..Rights::of(row)
    };
    rights.have(Who { uid, gid }, want)
}
/// Whom a file belongs to, and what its mode lets them and others do.
#[derive(Clone, Copy)]
pub struct Rights {
    pub uid: Uid,
    pub gid: Gid,
    pub mode: Mode,
}
impl Rights {
    #[inline(always)]
    pub fn of(row: &Inode) -> Rights {
        Rights {
            uid: row.uid().get(),
            gid: row.gid().get(),
            mode: row.mode().get(),
        }
    }
    /// Whether they have all of `want` for this user. Nobody is root here.
    #[inline(always)]
    fn have(self, who: Who, want: u32) -> bool {
        const OWNER: u32 = 6;
        const GROUP: u32 = 3;
        let bits = if self.uid == who.uid {
            self.mode.bits() >> OWNER
        } else if self.gid == who.gid {
            self.mode.bits() >> GROUP
        } else {
            self.mode.bits()
        };
        bits & want == want
    }
    /// The mode with other permissions, which only the owner and root can give a file.
    #[inline(always)]
    pub fn permitting(self, who: Who, permissions: u32) -> Result<Mode, Errno> {
        let is_root = who.uid == Uid::ROOT;
        if !is_root && self.uid != who.uid {
            return Err(Errno::EPERM);
        }
        // Nobody runs a file as a group that its owner isn't in.
        let is_member = is_root || self.gid == who.gid;
        let refused = if is_member { 0 } else { mode_bit::SET_GROUP };
        Ok(self.mode.permitting(permissions & !refused))
    }
    /// What `access` says to this user. `wanted` has bits as `layout::may` has them, and others that don't count here.
    #[inline(always)]
    pub fn let_use(self, who: Who, wanted: i32) -> Result<(), Refusal> {
        const ANY_RUN: u32 = 0o111;
        const EVERY: i32 = may::READ | may::WRITE | may::SEARCH;
        // Root runs a file only when its mode lets somebody run it.
        let runs = wanted & may::SEARCH != 0 && !self.mode.is(FileType::Dir);
        let is_for_nobody = runs && self.mode.bits() & ANY_RUN == 0;
        let has_all = who.uid == Uid::ROOT || self.have(who, (wanted & EVERY) as u32);
        if is_for_nobody || !has_all {
            return Err(Errno::EACCES.into());
        }
        Ok(())
    }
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
            is_in_pieces(row.pieces().get(), self.text)
        }
    }
}
/// Whether a text that is in rows of its own, from `first` on, begins with these bytes. A name of over 28 bytes is such a one.
#[inline(never)]
pub fn is_in_pieces(first: Option<EntryId>, text: &Bytes) -> bool {
    let mut next = first;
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
pub fn same(a: &Bytes, b: &Bytes) -> bool {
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

/// A miss in memory is final only when the disk doesn't have the name either. A speculative walk
/// can't follow the pages of a table: the disk Worker could give them to another file at any step.
#[inline(always)]
pub fn check_disk(
    quiet: Option<Quiet>,
    area: &Area,
    directory: InodeId,
    hash: u32,
) -> Result<(), Miss> {
    match directory.row().absent().get() {
        Some(Absent::None) => Ok(()),
        Some(Absent::All) => Err(Need::Names(directory).note(area).into()),
        Some(Absent::Some) => {
            let quiet = quiet.ok_or(Miss::UnderLock)?;
            if crate::disk::has_hash(quiet, directory, hash) {
                return Err(Need::Hash(directory, hash).note(area).into());
            }
            Ok(())
        }
        None => Err(Miss::Torn),
    }
}

/// A name that isn't on disk either may still come from the page.
#[inline(always)]
pub fn missing(area: &Area, directory: InodeId, name: Name) -> Refusal {
    if directory.row().mode().get().has(mode_flag::NAMES_COME) {
        missed(area, directory, name.text, name.hash)
    } else {
        Errno::ENOENT.into()
    }
}

/// How a walk differs from that of a program. Everything that this asks for is a constant in a program's walk, so it costs nothing.
pub trait Rule: Copy {
    /// Where the path begins, or a link in it, when there is a slash in front.
    fn top(self, is_link: bool) -> Result<InodeId, Errno>;
    /// What `..` means in this directory.
    fn above(self, quiet: Option<Quiet>, at: InodeId) -> Result<InodeId, Miss>;
    /// Whether the walk may come to this file.
    fn enter(self, child: InodeId) -> Result<(), Errno>;
    /// Who goes on behind a link in the directory `from`.
    fn behind(self, who: Who, from: InodeId, link: InodeId) -> Result<Who, Errno>;
    /// Whether the walk may go through this link of `/proc`.
    #[inline(always)]
    fn through(self, _: ProcId) -> Result<(), Errno> {
        Ok(())
    }
    /// Why this name is missing in `directory`.
    #[inline(always)]
    fn missing(self, area: &Area, directory: InodeId, name: Name, _: bool) -> Refusal {
        missing(area, directory, name)
    }
}
/// That of programs.
#[derive(Clone, Copy)]
pub struct Everywhere;
impl Rule for Everywhere {
    #[inline(always)]
    fn top(self, _: bool) -> Result<InodeId, Errno> {
        Ok(InodeId::ROOT)
    }
    #[inline(always)]
    fn above(self, quiet: Option<Quiet>, at: InodeId) -> Result<InodeId, Miss> {
        above(quiet, at)
    }
    #[inline(always)]
    fn enter(self, _: InodeId) -> Result<(), Errno> {
        Ok(())
    }
    #[inline(always)]
    fn behind(self, who: Who, _: InodeId, _: InodeId) -> Result<Who, Errno> {
        Ok(who)
    }
}

/// Where a path ends.
#[derive(Clone, Copy)]
pub enum Ending {
    /// At a file, or at a link itself. That one isn't followed, or a descriptor is open on it and the path is the name of that
    /// descriptor.
    File(Node),
    Nameless(Nameless),
}
/// What somebody has open and what has no name, such as a pipe.
#[derive(Clone, Copy)]
pub struct Nameless {
    /// That of the descriptor in `/proc`, by which the path came here.
    pub link: ProcId,
    pub file: FileId,
}
/// An [`Ending`] in two registers, with the name of a file of the store.
#[derive(Clone, Copy)]
pub struct Goal {
    /// The file, or the link of what is nameless.
    node: NodeWord,
    /// Of a file of the store the name, and of anything else the open file, if it leads to one.
    beside: i32,
}
impl Goal {
    #[inline(always)]
    pub fn new(node: Node, name: OpenedBy) -> Goal {
        let beside = match node {
            Node::Stored(_) => OpenedBy::bits(name),
            Node::Computed(_) => 0,
        };
        Goal {
            node: node.into(),
            beside,
        }
    }
    #[inline(always)]
    fn nameless(Nameless { link, file }: Nameless) -> Goal {
        Goal {
            node: Node::Computed(link).into(),
            beside: file.word(),
        }
    }
    #[inline(always)]
    pub fn ending(self) -> Ending {
        match self.node.node() {
            node @ Node::Stored(_) => Ending::File(node),
            node @ Node::Computed(link) => {
                let file = FileId::from_word(self.beside);
                file.map_or(Ending::File(node), |file| {
                    Ending::Nameless(Nameless { link, file })
                })
            }
        }
    }
    /// What the last name on the way stands for. This is the link of what is nameless.
    #[inline(always)]
    pub fn named(self) -> Node {
        self.node.node()
    }
    /// By which name the path has come to a file of the store. It can end in a directory without one, as with `..`, so there this
    /// says nothing.
    #[inline(always)]
    pub fn name(self) -> OpenedBy {
        match self.node.node() {
            Node::Stored(_) => OpenedBy::read(self.beside),
            Node::Computed(_) => OpenedBy::UNKNOWN,
        }
    }
}
/// Where a path goes on.
#[derive(Clone, Copy)]
enum On {
    /// Here. `rest` is where the text goes on from there, if it does.
    At { at: Node, rest: Option<u32> },
    /// In a folder of the computer, with the text from `rest` on.
    Outside { from: Entrance, rest: Option<u32> },
}
/// Where one text has led.
#[derive(Clone, Copy)]
enum Reached {
    Here(On),
    /// To a link, which is a name in the directory `from`.
    Link {
        from: Node,
        link: Node,
        rest: Option<u32>,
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
pub struct Walk<'held, R> {
    area: &'static Area,
    /// Who asks by now.
    pub who: Who,
    rule: R,
    looks: Option<Looks<'held>>,
    /// Whether nobody changes the names meanwhile. Then what doesn't hold together is broken.
    quiet: Option<Quiet<'held>>,
    /// The link whose text is being read, or nothing for the path itself.
    text: Option<Node>,
    /// How much waits on the trail.
    waiting: u32,
    /// Whether the last name is a link, so that following links matters.
    pub ends_in_link: bool,
    /// The last name that it has found, as [`Goal::name`] tells it.
    pub name: OpenedBy,
}
impl<'held, R: Rule> Walk<'held, R> {
    /// One that doesn't go into `/proc`.
    #[inline(always)]
    pub fn new(
        area: &'static Area,
        who: Who,
        rule: R,
        quiet: Option<Quiet<'held>>,
    ) -> Walk<'held, R> {
        Walk {
            area,
            who,
            rule,
            looks: None,
            quiet,
            text: None,
            waiting: 0,
            ends_in_link: false,
            name: OpenedBy::UNKNOWN,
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
            Ending::File(Node::Stored(inode)) => Ok(inode),
            Ending::File(Node::Computed(_)) | Ending::Nameless(_) => Err(Miss::UnderLock),
        }
    }
    /// There is at least one byte. The one behind them becomes a slash.
    #[inline(always)]
    fn follow(&mut self, start: Node, bytes: u32, follow: bool) -> Result<Ending, Miss> {
        self.area.path(Side::First).put_byte(bytes, SLASH);
        let mut at = start;
        let mut place = 0;
        loop {
            let (path, end) = self.reading(bytes)?;
            if place >= end {
                return Err(self.ends_early());
            }
            if place == 0 && path.byte(0) == SLASH {
                at = Node::Stored(self.rule.top(self.text.is_some())?);
            }
            let reached = match at {
                Node::Stored(inode) => self.go(path, end, place, inode)?,
                Node::Computed(file) => self.step(path, end, place, file)?,
            };
            let on = match reached {
                Reached::Here(on) => on,
                Reached::Link { from, link, rest } => {
                    if self.is_last(rest) {
                        self.ends_in_link = true;
                        if !follow {
                            return Ok(Ending::File(link));
                        }
                    }
                    if let (Node::Stored(from), Node::Stored(link)) = (from, link) {
                        self.who = self.rule.behind(self.who, from, link)?;
                    }
                    match self.go_through(from, link, rest)? {
                        ControlFlow::Continue(on) => on,
                        ControlFlow::Break(nameless) => return Ok(Ending::Nameless(nameless)),
                    }
                }
            };
            let (found, rest) = match on {
                On::At { at, rest } => (at, rest),
                On::Outside { from, rest } => return Err(self.leave(from, rest, bytes)),
            };
            at = found;
            place = match rest {
                Some(rest) => rest,
                None if self.waiting == 0 => return Ok(Ending::File(found)),
                None => self.go_back(),
            };
        }
    }
    /// Why a text has no more, though it had when the walk began with it. A link that somebody else changes meanwhile may have become
    /// shorter. A process that has another program by now, or none, no longer has the one that this was about.
    #[inline(always)]
    fn ends_early(&self) -> Miss {
        match self.text {
            Some(Node::Computed(_)) => Errno::ENOENT.into(),
            Some(Node::Stored(_)) | None => Miss::Torn,
        }
    }
    /// Whether a link is the last name of the whole path.
    #[inline(always)]
    fn is_last(&self, rest: Option<u32>) -> bool {
        rest.is_none() && self.text.is_none()
    }
    /// Goes on from name to name, to the end of this text or to a link.
    #[inline(always)]
    fn go(
        &mut self,
        path: &Bytes,
        end: u32,
        mut place: u32,
        mut at: InodeId,
    ) -> Result<Reached, Miss> {
        loop {
            let row = at.row();
            let mode = row.mode().get();
            // From here on the path is about files that are not in the tables, whatever is left of it.
            if mode.has(mode_flag::OUTSIDE) {
                return Ok(Reached::Here(On::Outside {
                    from: Entrance::Mount(at),
                    rest: Some(place),
                }));
            }
            let is_directory = mode.is(FileType::Dir);
            let from = skip_slashes(path, place, end);
            if from == end && (from == place || is_directory) {
                return Ok(Reached::Here(On::At {
                    at: Node::Stored(at),
                    rest: None,
                }));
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
                    at = self.rule.above(self.quiet, at)?;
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
                    check_disk(self.quiet, self.area, at, name.hash)?;
                    let last = self.waiting == 0 && place == end;
                    return Err(self.rule.missing(self.area, at, name, last).into());
                }
                return Ok(Reached::Here(On::At {
                    at: Node::Computed(ProcId::TOP),
                    rest: Some(from),
                }));
            };
            let child = match entry.row().child().get() {
                Some(child) => child,
                None if self.quiet.is_none() => return Err(Miss::Torn),
                None => ground::broken(Place::EntryWithoutChild, entry.number()),
            };
            self.rule.enter(child)?;
            self.name = entry.into();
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
    /// Goes on by one name in a directory of `/proc`.
    #[inline(always)]
    fn step(&self, path: &Bytes, end: u32, place: u32, directory: ProcId) -> Result<Reached, Miss> {
        let Looks { quiet, .. } = self.looks.ok_or(Miss::UnderLock)?;
        let here = Node::Computed(directory);
        let from = skip_slashes(path, place, end);
        if from == end && proc::is_directory(directory) {
            return Ok(Reached::Here(On::At {
                at: here,
                rest: None,
            }));
        }
        proc::may_search(quiet, self.who.uid, directory)?;
        let next = next_slash(path, from);
        let name = path.part(from, next - from);
        if name.len() > LONGEST_NAME {
            return Err(Errno::ENAMETOOLONG.into());
        }
        let at = match Dots::of(name) {
            Dots::Here => Some(here),
            Dots::Above => proc::above(quiet, directory).unpack(),
            Dots::Neither => proc::child(quiet, directory, name).map(Node::Computed),
        }
        .ok_or(Errno::ENOENT)?;
        let rest = if next < end { Some(next) } else { None };
        Ok(match at {
            Node::Computed(file) if proc::is_link(file) => Reached::Link {
                from: here,
                link: at,
                rest,
            },
            _ => Reached::Here(On::At { at, rest }),
        })
    }
    /// Goes on at what a link leads to, or ends there. When that is a text, it is read from here on, and what is left behind the link
    /// waits. `from` is the directory of the link.
    #[inline(always)]
    fn go_through(
        &mut self,
        from: Node,
        link: Node,
        rest: Option<u32>,
    ) -> Result<ControlFlow<Nameless, On>, Miss> {
        count_link(self.area)?;
        match link {
            Node::Stored(link) => {
                size_of_link(link).ok_or(Errno::ENOENT)?;
            }
            Node::Computed(link) => {
                let Looks { quiet, process } = self.looks.ok_or(Miss::UnderLock)?;
                self.rule.through(link)?;
                let lead = proc::lead(quiet, self.area, self.who, process, link);
                match lead.unpack()? {
                    Lead::To(at) => {
                        self.name = proc::opened_by(quiet, link);
                        return Ok(ControlFlow::Continue(On::At { at, rest }));
                    }
                    // Whatever goes on behind it wants a directory.
                    Lead::Open(_) if rest.is_some() || self.waiting > 0 => {
                        return Err(Errno::ENOTDIR.into());
                    }
                    Lead::Open(file) => {
                        return Ok(ControlFlow::Break(Nameless { link, file }));
                    }
                    Lead::Outside(file) => {
                        let from = Entrance::Open(file);
                        return Ok(ControlFlow::Continue(On::Outside { from, rest }));
                    }
                    Lead::Path => {}
                }
            }
        }
        self.wait(rest);
        self.text = Some(link);
        Ok(ControlFlow::Continue(On::At {
            at: from,
            rest: Some(0),
        }))
    }
    /// The path goes on in a folder of the computer. `own` is how long it is itself.
    #[inline(always)]
    fn leave(&mut self, from: Entrance, rest: Option<u32>, own: u32) -> Miss {
        self.wait(rest);
        leave(self.area, self.looks, from, self.waiting, own)
    }
    /// What is behind a link, or behind a folder of the computer, waits on the trail.
    #[inline(always)]
    fn wait(&mut self, rest: Option<u32>) {
        let Some(rest) = rest else {
            return;
        };
        // Behind the last link there may be a folder too.
        const { assert!(LOOP_MAX < TRAIL) };
        let waits = self.area.trail().at(self.waiting);
        waits.text().put(self.text);
        waits.place().put(rest);
        self.waiting += 1;
    }
    /// Goes on with what has waited last, and tells from where.
    #[inline(always)]
    fn go_back(&mut self) -> u32 {
        self.waiting -= 1;
        let waited = self.area.trail().at(self.waiting);
        self.text = waited.text().get();
        waited.place().get()
    }
    /// The bytes that are being read, and how many. `own` is how long the path itself is.
    #[inline(always)]
    fn reading(&self, own: u32) -> Result<(&'static Bytes, u32), Miss> {
        let Some(link) = self.text else {
            return Ok((self.area.path(Side::First), own));
        };
        let to = self.area.path(Side::Second);
        let bytes = say(self.area, self.looks, link, to)?;
        Ok((to, bytes))
    }
}
/// Puts what a link says to `to`, with a slash behind it, and answers how long it is.
#[inline(always)]
fn say(area: &Area, looks: Option<Looks>, link: Node, to: &Bytes) -> Result<u32, Miss> {
    match link {
        Node::Stored(link) => {
            let bytes = size_of_link(link).ok_or(Miss::Torn)?;
            lay_out_link(area, link, bytes, to);
            Ok(bytes)
        }
        Node::Computed(link) => {
            let Looks { quiet, .. } = looks.ok_or(Miss::UnderLock)?;
            let bytes = proc::copy_exe(quiet, area, link, to);
            to.put_byte(bytes, SLASH);
            Ok(bytes)
        }
    }
}
/// The path goes on in a folder of the computer. What is left of it waits on the trail, in `waiting` pieces.
#[inline(never)]
fn leave(area: &Area, looks: Option<Looks>, from: Entrance, waiting: u32, own: u32) -> Miss {
    from.note(area);
    match put_together(area, looks, waiting, own) {
        Ok(()) => Refusal::Outside.into(),
        Err(miss) => miss,
    }
}
#[inline(always)]
fn put_together(area: &Area, looks: Option<Looks>, waiting: u32, own: u32) -> Result<(), Miss> {
    for piece in (0..waiting).rev() {
        let waited = area.trail().at(piece);
        let place = waited.place().get();
        let Some(link) = waited.text().get() else {
            outside::add(area, area.path(Side::First).part(place, own - place))?;
            continue;
        };
        // All of its text goes behind what is there, and then the part that was read already goes away.
        let done = outside::left(area, Side::First).unread().get();
        if done + room_of(link)? > PATH_ROOM {
            return Err(Errno::ENAMETOOLONG.into());
        }
        let text = area.path(Side::Second).part(done, PATH_ROOM - done);
        let bytes = say(area, looks, link, text)?;
        // Without the lock somebody may have made it shorter by now.
        let more = bytes.checked_sub(place).ok_or(Miss::Torn)?;
        outside::add(area, text.part(place, more))?;
    }
    Ok(())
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
) -> Packed<Result<Goal, Refusal>> {
    let who = Who { uid, gid };
    Packed::new(walk_by(
        Everywhere, quiet, area, looks, who, start, bytes, follow,
    ))
}
/// The same by another rule.
#[inline(always)]
#[expect(clippy::too_many_arguments, reason = "as those of `walk_all`")]
pub fn walk_by<R: Rule>(
    rule: R,
    quiet: Quiet,
    area: &'static Area,
    looks: Slot,
    who: Who,
    start: Node,
    bytes: u32,
    follow: bool,
) -> Result<Goal, Refusal> {
    let mut walk = Walk::new(area, who, rule, Some(quiet));
    walk.looks = Some(Looks {
        quiet,
        process: looks,
    });
    let walked = walk.follow(start, bytes, follow);
    let goal = walked.map(|ending| match ending {
        Ending::File(node) => Goal::new(node, walk.name),
        Ending::Nameless(nameless) => Goal::nameless(nameless),
    });
    goal.map_err(Miss::when_quiet)
}
/// Another path begins, which may have as many links as the one before.
#[inline(always)]
pub fn count_links_anew(area: &Area) {
    count_links_from(area, 0);
}
/// The same for one that has gone through so many already.
#[inline(always)]
pub fn count_links_from(area: &Area, passed: u32) {
    area.links().put(passed);
}
/// All links on the way count, not only nested ones: links that name each other branch without end.
#[inline(always)]
pub fn count_link(area: &Area) -> Result<(), Errno> {
    let links = area.links().get() + 1;
    area.links().put(links);
    if links > LOOP_MAX {
        Err(Errno::ELOOP)
    } else {
        Ok(())
    }
}
#[inline(never)]
pub fn lay_out_link(area: &Area, link: InodeId, bytes: u32, to: &Bytes) {
    link_text(link, bytes, to);
    to.put_byte(bytes, SLASH);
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
pub fn above(quiet: Option<Quiet>, at: InodeId) -> Result<InodeId, Miss> {
    let row = at.row();
    let parent = row.parent().get();
    if !row.links().is(0) {
        return match (parent, quiet) {
            (Some(parent), _) => Ok(parent),
            (None, None) => Err(Miss::Torn),
            (None, Some(_)) => ground::broken(Place::DirectoryWithoutParent, at.number()),
        };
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
pub fn skip_slashes(path: &Bytes, mut place: u32, end: u32) -> u32 {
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
/// How much room the text of a link needs to be laid out, with the slash behind it.
#[inline(always)]
fn room_of(link: Node) -> Result<u32, Miss> {
    let text = match link {
        Node::Stored(link) => {
            let bytes = size_of_link(link).ok_or(Miss::Torn)?;
            bytes.next_multiple_of(NamePiece::BYTES)
        }
        Node::Computed(_) => Command::TEXT_BYTES,
    };
    Ok(text + 1)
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
