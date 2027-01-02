//! What a directory has in it, and what a link says. Both go over the stage.
use crate::attributes::is_link;
use crate::calls::{AT_CWD, Behind, Caller, Given, begin, with_paths};
use crate::disk::{Part, answer_over, answer_to};
use crate::files::find_goal;
use crate::needs::Need;
use crate::path::{Miss, above, lay_out_link, size_of_link};
use crate::proc;
use crate::stat::Head64;
use crate::terminals::TerminalName;
use crate::whole_path::TextBytes;
use abi::layout::{Absent, Errno, FileKind, FileType, dentry_flag, dirent, mode_flag, store};
use abi::{Answer, LongAnswer, Refusal};
use core::arch::wasm32::v128;
use ground::Cut;
use ground::bytes::Bytes;
use ground::ids::{EntryId, InodeId, Node, Owner, ProcId};
use ground::lock::{self, Locked, Quiet};
use ground::tables::area::{Area, STAGE_BYTES, Side};
use ground::tables::store::{Entry, Handle, Inode, NamePiece};
use ground::word::Named;

// Directories

/// The first two of every directory, and what they are found behind.
const HERE: i64 = 0;
const ABOVE: i64 = 1;
const OTHERS: i64 = 2;
/// Whole pieces are written, so up to so many bytes behind a name.
const BEHIND: u32 = NamePiece::BYTES + Entry::NAME_BYTES;

/// Puts what a directory has from `cookie` on onto the stage, as much as goes into `room` bytes. The lower half of the answer says how
/// many bytes there are. The upper half is where to go on for more. It is 0 when that was all, or when there is no more room: the
/// last entry is cut there, and whoever finds no room behind the names asks again.
#[unsafe(no_mangle)]
pub extern "C" fn list(caller: u32, fd: i32, cookie: i64, room: u32) -> LongAnswer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        list_from(locked, me, fd, cookie, room)
    })
    .into()
}
#[inline(always)]
fn list_from(locked: Locked, me: Caller, fd: i32, cookie: i64, room: u32) -> Result<u64, Refusal> {
    let file = me.directory(fd).filter(|_| fd != AT_CWD);
    let file = file.ok_or(Errno::EBADF)?.row();
    if file.flags().get().is_path_only() {
        return Err(Errno::EBADF.into());
    }
    Behind::of(file.kind().get()).stored_or(Some(locked.quiet()), file, Errno::ENOTDIR)?;
    if !file.kind().is(FileKind::Directory) {
        return Err(Errno::ENOTDIR.into());
    }
    // Whoever may only search it can open it too, but not to learn the names.
    if !file.flags().get().may_read() {
        return Err(Errno::EBADF.into());
    }
    let handle = file.open_handle(locked.quiet());
    let directory = match handle.open_node(locked.quiet()) {
        Node::Stored(root) if root.row().mode().get().has(mode_flag::NAMES_COMPUTED) => {
            return Ok(proc::list(
                locked.quiet(),
                me.worker,
                ProcId::TOP,
                cookie,
                room,
            )?);
        }
        Node::Computed(directory) => {
            return Ok(proc::list(
                locked.quiet(),
                me.worker,
                directory,
                cookie,
                room,
            )?);
        }
        Node::Stored(directory) => directory,
    };
    let row = directory.row();
    // It has no name any more, so not even `.` and `..` are in it, as on Linux.
    if row.links().is(0) {
        return Ok(0);
    }
    let last = cookie.clamp(OTHERS, i32::MAX as i64) as i32;
    let answer = match row.absent().get() {
        Some(Absent::None) => None,
        Some(Absent::Some) => {
            let Some(answer) = answer_to(locked.quiet(), me, directory, last) else {
                return Err(Need::Listing(directory, last).note(me.area()));
            };
            Some(answer)
        }
        Some(Absent::All) | None => return Err(Need::Names(directory).note(me.area())),
    };
    let mut list = List {
        stage: me.area().stage(),
        aside: me.area().aside(),
        bytes: 0,
        room,
    };
    // Give the page the total under the same lock as the first part. It
    // includes names on disk, but neither of the two dots.
    if cookie == HERE && me.worker == Owner::PAGE {
        me.area().reply().at(0).put(row.count().get() as i32);
    }
    if cookie <= HERE && !list.add_dots(b".", directory, ABOVE) {
        return Ok(list.bytes as u64);
    }
    if cookie <= ABOVE {
        let above = above(Some(locked.quiet()), directory).map_err(Miss::when_quiet)?;
        if !list.add_dots(b"..", above, OTHERS) {
            return Ok(list.bytes as u64);
        }
    }
    if let Some(answer) = answer {
        let listed = list_answer(me.area(), answer, last, list.bytes, room);
        answer_over(me.slot);
        return Ok(listed);
    }
    let more = list.add_names(locked, directory, handle.row(), last);
    Ok(packed(more, list.bytes))
}
/// Where to go on, and how many bytes there are.
#[inline(always)]
fn packed(more: i32, bytes: u32) -> u64 {
    (more as u64) << u32::BITS | bytes as u64
}
/// Puts the names behind `last` from what the disk Worker has answered onto the stage, behind these `bytes`. Answers as `list` does. Not
/// inlined, because nearly every directory is whole in memory.
#[inline(never)]
fn list_answer(area: &'static Area, first: Part, last: i32, bytes: u32, room: u32) -> u64 {
    let mut list = List {
        stage: area.stage(),
        aside: area.aside(),
        bytes,
        room,
    };
    let more = list.add_answer(first, last);
    packed(more, list.bytes)
}
/// The first entry behind `cookie`: from where this open file was last, if that still is in the directory, or from the start.
#[inline(always)]
fn first_behind(directory: InodeId, handle: &Handle, cookie: i32) -> Option<EntryId> {
    let hint = EntryId::from_word(handle.dir_at().get()).filter(|entry| {
        let row = entry.row();
        row.parent().is(Some(directory))
            && row.length().get() & dentry_flag::GONE as u32 == 0
            && row.cookie().get() <= cookie
    });
    let mut next = hint.or(directory.row().first().get());
    while let Some(entry) = next.filter(|entry| entry.row().cookie().get() <= cookie) {
        next = entry.row().next().get();
    }
    next
}

/// What has come onto the stage.
struct List {
    stage: &'static Bytes,
    /// Room for an entry of which only a part goes there.
    aside: &'static Bytes,
    bytes: u32,
    /// How many bytes the program has room for.
    room: u32,
}
enum Added {
    Whole,
    /// The program has no room for the rest of it.
    Cut,
    /// The stage is full, and the program has more room.
    Nothing,
}
impl List {
    /// The names behind `last`, all of which are in memory. Answers where to go on, or 0.
    #[inline(always)]
    fn add_names(
        &mut self,
        locked: Locked,
        directory: InodeId,
        handle: &Handle,
        mut last: i32,
    ) -> i32 {
        let mut next = first_behind(directory, handle, last);
        let mut listed = None;
        let more = loop {
            let Some(entry) = next else {
                break 0;
            };
            let added = match Shown::of(entry.row()) {
                Some(shown) => self.add(entry.row(), shown),
                None => Added::Whole,
            };
            match added {
                Added::Whole => {}
                Added::Cut => break 0,
                Added::Nothing => break last,
            }
            listed = Some(entry);
            last = entry.row().cookie().get();
            next = entry.row().next().get();
        };
        if let Some(entry) = listed {
            locked.set(handle.dir_at(), entry.word());
        }
        more
    }
    /// The same from what the disk Worker has answered. That ends with the last name of the directory, or has more than the stage has
    /// room for.
    #[inline(always)]
    fn add_answer(&mut self, first: Part, mut last: i32) -> i32 {
        let mut part = Some(first);
        while let Some(here) = part {
            let entries = here.entries();
            let mut at = 0;
            while at < entries.len() {
                let bytes = dirent::NAME + entries.word(at + dirent::NAME_BYTES);
                let entry = entries.part(at, bytes);
                match self.add_laid_out(entry) {
                    Added::Whole => {}
                    Added::Cut => return 0,
                    Added::Nothing => return last,
                }
                last = entry.long(dirent::GO_ON) as i32;
                at += bytes;
            }
            part = here.next();
        }
        0
    }
    /// Whether all of it had room.
    #[inline(always)]
    fn add_dots(&mut self, name: &[u8], inode: InodeId, next: i64) -> bool {
        let bytes = name.len() as u32;
        let file = file_number(Node::Stored(inode));
        put_head(self.aside, file, FileType::Dir, next, bytes);
        for (at, &byte) in name.iter().enumerate() {
            self.aside.put_byte(dirent::NAME + at as u32, byte);
        }
        matches!(self.add_part(dirent::NAME + bytes), Added::Whole)
    }
    #[inline(always)]
    fn add(&mut self, row: &Entry, shown: Shown) -> Added {
        let bytes = dirent::NAME + row.name_bytes();
        let ends_here = self.bytes + bytes <= self.room.min(STAGE_BYTES - BEHIND);
        if ends_here {
            lay_out(self.stage.part(self.bytes, bytes + BEHIND), row, shown);
            self.bytes += bytes;
            return Added::Whole;
        }
        lay_out(self.aside, row, shown);
        self.add_part(bytes)
    }
    #[inline(always)]
    fn add_laid_out(&mut self, entry: &Bytes) -> Added {
        let bytes = entry.len();
        if self.bytes + bytes <= self.room.min(STAGE_BYTES) {
            self.stage.part(self.bytes, bytes).take(entry);
            self.bytes += bytes;
            return Added::Whole;
        }
        self.aside.part(0, bytes).take(entry);
        self.add_part(bytes)
    }
    /// The entry that lies aside, or what there is room for.
    #[inline(always)]
    fn add_part(&mut self, bytes: u32) -> Added {
        let left = self.room.min(STAGE_BYTES) - self.bytes;
        if bytes > left && self.room > STAGE_BYTES {
            return Added::Nothing;
        }
        let part = bytes.min(left);
        self.stage
            .part(self.bytes, part)
            .take(self.aside.part(0, part));
        self.bytes += part;
        if part < bytes {
            Added::Cut
        } else {
            Added::Whole
        }
    }
}
/// What an entry says about its file.
#[derive(Clone, Copy)]
pub struct Shown {
    pub file: i32,
    pub kind: FileType,
}
impl Shown {
    /// Without a file, what says why there is none.
    pub const fn in_place_of_file(file: i32) -> Shown {
        Shown {
            file,
            kind: FileType::Unknown,
        }
    }
    /// Nothing for a name that isn't there, as those of terminals that nobody has made. All others have a file.
    #[inline(always)]
    pub fn of(row: &Entry) -> Option<Shown> {
        let inode = row.child().get()?;
        let kind = match inode.row().mode().get().kind() {
            // Preview 1 has no number for one.
            Some(FileType::Fifo) | None => FileType::Unknown,
            Some(FileType::Char) => return Shown::of_device(inode.row()),
            Some(kind) => kind,
        };
        let file = file_number(Node::Stored(inode));
        Some(Shown { file, kind })
    }
    #[inline(always)]
    fn of_device(node: &Inode) -> Option<Shown> {
        let name = TerminalName::at(node);
        if name.is_some_and(|name| !name.is_there()) {
            return None;
        }
        Some(Shown {
            file: name.map_or(number_of(node), TerminalName::file),
            kind: FileType::Char,
        })
    }
}
/// Puts an entry at a place on the disk Worker's stage. Answers how long it is.
#[inline(always)]
pub fn put_entry(stage: &Bytes, at: u32, row: &Entry, shown: Shown) -> u32 {
    let bytes = dirent::NAME + row.name_bytes();
    lay_out(stage.part(at, bytes + BEHIND), row, shown);
    bytes
}
#[inline(always)]
fn lay_out(to: &Bytes, row: &Entry, Shown { file, kind }: Shown) {
    let bytes = row.name_bytes();
    put_head(to, file, kind, row.cookie().get() as i64, bytes);
    if bytes <= Entry::NAME_BYTES {
        short_name(to, row.name());
    } else {
        long_name(to, row.pieces().get(), bytes);
    }
}
/// The number that a program knows a file by.
#[inline(always)]
pub fn file_number(file: Node) -> i32 {
    match file {
        Node::Stored(inode) => number_of(inode.row()),
        Node::Computed(_) => file.word(),
    }
}
#[inline(always)]
fn number_of(row: &Inode) -> i32 {
    row.file().get() & !store::ON_DISK
}
#[inline(always)]
pub fn put_head(to: &Bytes, file: i32, kind: FileType, next: i64, name_bytes: u32) {
    to.put_long(dirent::GO_ON, next as u64);
    to.put_long(dirent::FILE, file as u64);
    to.put_word(dirent::NAME_BYTES, name_bytes);
    to.put_word(dirent::TYPE, kind as u32);
}
/// All words of it, however long the name is.
#[inline(always)]
fn short_name(to: &Bytes, name: &Bytes) {
    const LONG: u32 = 8;
    const { assert!(Entry::NAME_BYTES == 3 * LONG + 4) };
    to.put_vector(dirent::NAME, name.vector(0));
    to.put_long(dirent::NAME + 2 * LONG, name.long(2 * LONG));
    to.put_word(dirent::NAME + 3 * LONG, name.word(3 * LONG));
}
#[inline(never)]
fn long_name(to: &Bytes, first: Option<EntryId>, bytes: u32) {
    let mut next = first;
    let mut done = 0;
    while let Some(piece) = next.filter(|_| done < bytes).map(EntryId::piece) {
        let part = to.part(dirent::NAME + done, NamePiece::BYTES);
        part.take(piece.bytes());
        next = piece.next().get();
        done += NamePiece::BYTES;
    }
}

// Links

/// What `readlink` has found.
enum Link {
    /// The text is on the stage already.
    Said(TextBytes),
    InProc(ProcId),
}
/// `readlink`. The text is on the stage then. With an empty path `directory` is the link.
#[unsafe(no_mangle)]
pub extern "C" fn readlink(
    caller: u32,
    directory: i32,
    _: i32,
    bytes: u32,
    a: v128,
    b: v128,
    c: v128,
    d: v128,
) -> Answer {
    let given = Given::new(directory, false, bytes, Head64(a, b, c, d));
    with_paths(caller, |outside, me| {
        let link = lock::with(outside, me.worker, |locked| {
            let link = if bytes == 0 {
                link_at(locked.quiet(), me, directory)?
            } else {
                find_goal(locked.quiet(), given.by(locked.quiet(), me)?)?.named()
            };
            match link {
                Node::Stored(link) if link.row().mode().get().is(FileType::Link) => {
                    Ok(Link::Said(say_link(me, link)))
                }
                Node::Computed(link) if proc::is_link(link) => Ok(Link::InProc(link)),
                _ => Err(Refusal::from(Errno::EINVAL)),
            }
        })?;
        match link {
            Link::Said(bytes) => Ok(bytes),
            Link::InProc(link) => proc::read_link(caller, link).unpack(),
        }
    })
}
#[inline(always)]
fn say_link(me: Caller, link: InodeId) -> TextBytes {
    let bytes = size_of_link(link).unwrap_or(0);
    let area = me.area();
    lay_out_link(area, link, bytes, area.path(Side::First));
    let text = area.path(Side::First).part(0, bytes);
    area.stage().part(0, bytes).take(text);
    TextBytes(bytes)
}
/// The link that `O_PATH` opened itself. An empty path means that one. Linux finds nothing there when it is no link.
#[inline(always)]
fn link_at(quiet: Quiet, me: Caller, fd: i32) -> Result<Node, Refusal> {
    if fd == AT_CWD {
        return Err(Errno::ENOENT.into());
    }
    let file = me.descriptor(fd).ok_or(Errno::EBADF)?.file().row();
    Behind::of(file.kind().get()).stored_or(Some(quiet), file, Errno::ENOENT)?;
    let node = file.open_handle(quiet).open_node(quiet);
    if !is_link(node) {
        return Err(Errno::ENOENT.into());
    }
    Ok(node)
}
