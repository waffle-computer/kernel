//! Open files: `open`, `dup` and `close`. Each is one change under the lock. What is rare goes back to TypeScript with nothing
//! changed: full tables, terminals, files whose bytes are elsewhere, and files that somebody watches or has locked.
use crate::calls::{Caller, is_stored};
use crate::create::{Maker, NewFile};
use crate::ends::{can_drop, drop_file};
use crate::fifos::Attaching;
use crate::locks;
use crate::path::*;
use crate::stat::Question;
use abi::layout::{
    Device, Errno, FileKind, FileType, access, fd_flag, kept_rows, may, open, open_flag as flag,
};
use abi::{HALF_OPEN, Refusal, Small};
use ground::Cut;
use ground::bytes::Bytes;
use ground::change::{self, Change};
use ground::free::{Free, Fresh};
use ground::host;
use ground::ids::{Fd, FileId, HandleId, InodeId, WorkerId};
use ground::lock::{self, Outside, Quiet};
use ground::packed::Packed;
use ground::tables::area::{Area, Led, Side};
use ground::tables::files::{Descriptor, File, FileFlags};
use ground::tables::global;
use ground::tables::processes::{Gid, Process, Uid};
use ground::tables::store::{Handle, Inode, head};
use ground::undo::{Marked, Notes};
use ground::word::{OrZero, Word};

/// What a program asks for.
#[derive(Clone, Copy)]
pub struct Wanted {
    /// Preview 1's, with the bits that Waffle's libc adds.
    pub flags: i32,
    /// Of the bits in `layout::access`.
    pub access: i32,
    /// Of the bits in `layout::fd_flag`.
    pub fd_flags: i32,
    pub mode: u32,
}
impl Wanted {
    /// `O_PATH` opens a name: it makes, empties and reads nothing, whatever else is asked, as on Linux.
    #[inline(always)]
    fn sane(self) -> Wanted {
        const WITH_PATH: i32 = flag::PATH | flag::DIRECTORY | open::CLOEXEC;
        if !self.has(flag::PATH) {
            return self;
        }
        Wanted {
            flags: self.flags & WITH_PATH,
            access: 0,
            fd_flags: 0,
            ..self
        }
    }
    #[inline(always)]
    fn has(self, flag: i32) -> bool {
        self.flags & flag != 0
    }
    #[inline(always)]
    fn reads(self) -> bool {
        self.access & access::READ != 0
    }
    #[inline(always)]
    fn writes(self) -> bool {
        self.access & access::WRITE != 0
    }
    /// What of a file's permissions it takes.
    #[inline(always)]
    fn permission(self) -> i32 {
        let read = if self.reads() { may::READ } else { 0 };
        let write = if self.writes() || self.has(flag::TRUNC) {
            may::WRITE
        } else {
            0
        };
        read | write
    }
    /// The store's flags, as its handle keeps them.
    #[inline(always)]
    fn for_store(self, follow: bool) -> i32 {
        const FOR_STORE: i32 =
            flag::CREAT | flag::DIRECTORY | flag::EXCL | flag::TRUNC | flag::PATH;
        let only_if = |is_so: bool, flag: i32| if is_so { flag } else { 0 };
        self.flags & FOR_STORE
            | only_if(self.reads(), flag::READ)
            | only_if(self.writes(), flag::WRITE)
            | only_if(self.fd_flags & fd_flag::APPEND != 0, flag::APPEND)
            | only_if(!follow, flag::NOFOLLOW)
    }
}

// Opening

/// The new descriptor.
pub struct Opened {
    fd: Fd,
    /// It is on a FIFO. The program may hear of it once `finish_open` has said so.
    is_half: bool,
}
impl Small for Opened {
    #[inline(always)]
    fn small(self) -> u32 {
        self.fd.index() | if self.is_half { HALF_OPEN } else { 0 }
    }
}
#[inline(always)]
pub fn open(
    outside: &mut Outside,
    me: Caller,
    question: Question,
    wanted: Wanted,
) -> Result<Opened, Refusal> {
    let wanted = wanted.sane();
    let ms = if wanted.has(flag::CREAT) {
        host::now(outside)
    } else {
        0.0
    };
    change::commit(
        outside,
        me.worker,
        |quiet| Opening::plan(quiet, me, question, wanted),
        |change, opening| opening.make(change, me, question, wanted, ms),
    )
}
/// Somebody wants to hear of changes.
#[inline(always)]
pub fn is_watched() -> bool {
    !head().watched().is(0)
}
/// What an `open` takes.
#[derive(Clone, Copy)]
struct Opening {
    fd: Fd,
    file: Fresh<FileId>,
    handle: Free<HandleId>,
    target: Target,
    flags: FileFlags,
    fifo: Option<Attaching>,
}
#[derive(Clone, Copy)]
enum Target {
    There(InodeId),
    New(NewFile),
}
impl Opening {
    #[inline(always)]
    fn plan(
        quiet: Quiet,
        me: Caller,
        question: Question,
        wanted: Wanted,
    ) -> Result<Opening, Refusal> {
        if is_watched() {
            return Err(Refusal::NotHere);
        }
        let fd = free_descriptor(quiet, me, 0).ok_or(Refusal::NotHere)?;
        let file = free_file(quiet, me).ok_or(Refusal::NotHere)?;
        let handle = Free::find(quiet).ok_or(Refusal::NotHere)?;
        let target = if wanted.has(flag::CREAT) {
            find_or_plan(quiet, question, wanted)?
        } else {
            Target::There(find(quiet, question)?)
        };
        let flags = FileFlags::new(wanted.fd_flags, wanted.access, wanted.has(flag::PATH));
        // Whoever makes a file has it open as asked, whatever its mode says.
        let fifo = match target {
            Target::There(inode) => {
                may_open(question.who, inode.row(), wanted)?;
                let is_fifo = inode.row().mode().get().is(FileType::Fifo);
                if is_fifo && !wanted.has(flag::PATH) {
                    Some(Attaching::plan(quiet, me, inode, flags)?)
                } else {
                    None
                }
            }
            Target::New(_) => None,
        };
        Ok(Opening {
            fd,
            file,
            handle,
            target,
            flags,
            fifo,
        })
    }
    #[inline(always)]
    fn make(
        self,
        change: &mut Change,
        me: Caller,
        question: Question,
        wanted: Wanted,
        ms: f64,
    ) -> Opened {
        const PERMISSIONS: u32 = 0o777;
        let Opening {
            fd,
            file,
            handle,
            target,
            flags,
            fifo,
        } = self;
        let inode = match target {
            Target::There(inode) => inode,
            Target::New(new) => {
                let permissions = wanted.mode & !me.process.umask().get() & PERMISSIONS;
                new.make(
                    change,
                    Maker {
                        who: question.who,
                        permissions,
                        ms,
                    },
                )
            }
        };
        let (row, to, behind) = (inode.row(), file.id(), handle.id.row());
        let kind = row.mode().get().kind();
        let aux = if kind == Some(FileType::Dir) {
            0
        } else {
            row.aux().get()
        };
        let taking = handle.note(change);
        let opened = change.note(behind.inode());
        let opens = change.note(row.opens());
        let file_kind = change.note(to.row().kind());
        let descriptor = change.note(me.place(fd));
        let high = change.note(me.process.fd_high());
        let marked = change.mark();
        taking.take(marked);
        let new = handle.fresh();
        marked.fill(new.field(Handle::flags), wanted.for_store(question.follow));
        marked.fill(new.field(Handle::owner), Some(to));
        marked.fill(new.field(Handle::flock), 0);
        marked.fill(new.field(Handle::dir_at), 0);
        marked.fill(new.field(Handle::position), 0.0);
        marked.put(opened, Some(inode));
        marked.put(opens, opens.get() + 1);

        marked.fill(file.field(File::refs), 1);
        marked.fill(file.field(File::flags), flags);
        marked.fill(file.field(File::handle), Some(handle.id));
        marked.fill(file.field(File::aux), aux);
        marked.fill(file.field(File::mark), 0);
        let is_half = fifo.is_some();
        marked.put(
            file_kind,
            if is_half {
                FileKind::Fifo
            } else {
                kind_of(kind)
            },
        );
        marked.put(
            descriptor,
            Some(Descriptor::new(to, wanted.has(open::CLOEXEC))),
        );
        if fd.index() >= high.get() {
            marked.put(high, fd.index() + 1);
        }
        marked.fill(global::file_hint(), to.next());
        if let Some(fifo) = fifo {
            fifo.make(change.notes(), file, handle.id);
        }
        Opened { fd, is_half }
    }
}
/// Whether the file at `row` can be opened as asked. `NotHere` when TypeScript has to do it.
#[inline(always)]
fn may_open(who: Who, row: &Inode, wanted: Wanted) -> Result<(), Refusal> {
    let mode = row.mode().get();
    let kind = mode.kind();
    let is_directory = kind == Some(FileType::Dir);
    let only_name = wanted.has(flag::PATH);
    let changes = !only_name && (wanted.writes() || wanted.has(flag::TRUNC));
    if kind == Some(FileType::Link) && !only_name {
        return Err(Errno::ELOOP.into());
    }
    if !is_directory && wanted.has(flag::DIRECTORY) {
        return Err(Errno::ENOTDIR.into());
    }
    if is_directory && changes {
        return Err(Errno::EISDIR.into());
    }
    if !only_name && !who.may(row, mode, wanted.permission()) {
        return Err(Errno::EACCES.into());
    }
    let is_plain = match kind {
        Some(FileType::Dir) => true,
        Some(FileType::Char) => is_plain_device(row.aux().get()),
        // One whose bytes are in the system image, or still with the page, says so here.
        Some(FileType::File) => {
            row.aux().is(0) && !(wanted.has(flag::TRUNC) && row.size().get() > 0.0)
        }
        Some(FileType::Fifo) => true,
        Some(FileType::Link | FileType::Unknown) | None => false,
    };
    if is_plain {
        Ok(())
    } else {
        Err(Refusal::NotHere)
    }
}
/// A device that is nothing but its number. All others may be terminals.
#[inline(always)]
fn is_plain_device(number: i32) -> bool {
    match abi::Numbered::from_number(number) {
        Some(Device::Null | Device::Zero | Device::Full | Device::Random | Device::Urandom) => true,
        Some(Device::Tty) | None => false,
    }
}
#[inline(always)]
fn kind_of(kind: Option<FileType>) -> FileKind {
    match kind {
        Some(FileType::Dir) => FileKind::Directory,
        Some(FileType::Char) => FileKind::Device,
        // `may_open` lets no other through, but for `O_PATH`, which needs only the name. A FIFO is more than that, see `Attaching`.
        Some(FileType::File | FileType::Link | FileType::Fifo | FileType::Unknown) | None => {
            FileKind::Regular
        }
    }
}

// Finding

/// Under the lock no name changes, so what is remembered needs one look.
#[inline(always)]
fn find(_: Quiet, question: Question) -> Result<InodeId, Refusal> {
    match question.known() {
        Some(Led::To(inode)) => return Ok(inode),
        Some(Led::Nowhere(errno)) => return Err(errno.into()),
        None => {}
    }
    question.lay_out();
    let Question {
        area,
        who,
        start,
        bytes,
        follow,
        path: _,
    } = question;
    walk_locked(area, who.uid, who.gid, start, bytes, follow).unpack()
}
#[inline(never)]
fn walk_locked(
    area: &'static Area,
    uid: Uid,
    gid: Gid,
    start: InodeId,
    bytes: u32,
    follow: bool,
) -> Packed<Result<InodeId, Refusal>> {
    let walked = Walk::new(area, Who { uid, gid }).follow(start, bytes, follow);
    Packed::new(walked.map_err(|miss| match miss {
        Miss::Refused(refusal) => refusal,
        // Nobody changes anything now, so the tables are wrong. TypeScript says what it finds.
        Miss::Torn => Refusal::NotHere,
    }))
}

/// For `O_CREAT`. A link as the last name leads on to where the file is or shall be.
#[inline(always)]
fn find_or_plan(quiet: Quiet, question: Question, wanted: Wanted) -> Result<Target, Refusal> {
    if wanted.has(flag::DIRECTORY) {
        return Err(Errno::EINVAL.into());
    }
    let known = question.known().filter(|_| !wanted.has(flag::EXCL));
    if let Some(Led::To(inode)) = known.filter(is_no_directory) {
        return Ok(Target::There(inode));
    }
    let Question {
        area,
        who,
        mut start,
        mut bytes,
        follow,
        path: _,
    } = question;
    question.lay_out();
    let path = area.path(Side::First);
    let mut links = 0;
    let mut linked = 0;
    loop {
        let end = without_slashes(path, bytes);
        let from = last_name(path, end);
        // The walk uses both path buffers, so the last name is kept apart.
        let length = end - from;
        let is_too_long = length > LONGEST_NAME;
        let name = area.keep_name(Side::First, from, length.min(LONGEST_NAME));
        let parent = parent_of(area, who, start, from)?;
        if is_too_long {
            return Err(Errno::ENAMETOOLONG.into());
        }
        // A slash at the end asks for a directory, and this makes files.
        if name.is_empty() || Dots::of(name) != Dots::Neither || end < bytes {
            return Err(Errno::EISDIR.into());
        }
        let name = Name::new(name);
        let Some(entry) = name.find(parent).map_err(|_| Refusal::NotHere)? else {
            return Ok(Target::New(NewFile::plan(quiet, who, parent, name)?));
        };
        if wanted.has(flag::EXCL) {
            return Err(Errno::EEXIST.into());
        }
        let inode = entry.row().child().get().ok_or(Refusal::NotHere)?;
        let mode = inode.row().mode().get();
        if mode.is(FileType::Dir) {
            return Err(Errno::EISDIR.into());
        }
        if !mode.is(FileType::Link) || !follow {
            return Ok(Target::There(inode));
        }
        links += 1;
        if links > LOOP_MAX {
            return Err(Errno::ELOOP.into());
        }
        bytes = size_of_link(inode).ok_or(Refusal::NotHere)?;
        linked += bytes;
        if linked > MOST_LINK_TEXT {
            return Err(Refusal::NotHere);
        }
        link_text(inode, bytes, path);
        start = if path.byte(0) == SLASH {
            InodeId::ROOT
        } else {
            parent
        };
    }
}
/// `O_CREAT` opens no directory, and says so after a look at the name.
#[inline(always)]
fn is_no_directory(led: &Led) -> bool {
    match led {
        Led::To(inode) => !inode.row().mode().get().is(FileType::Dir),
        Led::Nowhere(_) => false,
    }
}
/// The directory that a path without its last name leads to. Whoever asks may search it.
#[inline(always)]
fn parent_of(area: &'static Area, who: Who, start: InodeId, name: u32) -> Result<InodeId, Refusal> {
    let parent = match name {
        0 => start,
        1 => InodeId::ROOT,
        // Without the slash before the name, which the walk puts there again.
        _ => walk_locked(area, who.uid, who.gid, start, name - 1, true).unpack()?,
    };
    let row = parent.row();
    let mode = row.mode().get();
    if !mode.is(FileType::Dir) {
        return Err(Errno::ENOTDIR.into());
    }
    if who.may(row, mode, may::SEARCH) {
        Ok(parent)
    } else {
        Err(Errno::EACCES.into())
    }
}
#[inline(always)]
fn without_slashes(path: &Bytes, mut end: u32) -> u32 {
    while end > 1 && path.byte(end - 1) == SLASH {
        end -= 1;
    }
    end
}
/// Where the last name before `end` begins.
#[inline(always)]
fn last_name(path: &Bytes, end: u32) -> u32 {
    let mut from = end;
    while from > 0 && path.byte(from - 1) != SLASH {
        from -= 1;
    }
    from
}

// Rows and descriptors

/// A free row for an open file. The last ones are for the page, and TypeScript gives those out.
#[inline(always)]
pub fn free_file(quiet: Quiet, me: Caller) -> Option<Fresh<FileId>> {
    let kept = if me.process.is_page().get() {
        0
    } else {
        kept_rows::FILES as u32
    };
    let end = FileId::MOST - kept;
    let first = global::file_hint().get().index();
    let if_free = |file: FileId| Fresh::of(quiet, file);
    let behind = (first..end).map(FileId::at).find_map(if_free);
    behind.or_else(|| FileId::first(first.min(end)).find_map(if_free))
}
/// How many descriptors the process may have.
#[inline(always)]
pub fn fd_limit(me: Caller) -> u32 {
    match me.process.file_limit().get() {
        0 => Fd::MOST,
        limit => limit.min(Fd::MOST),
    }
}
/// The first free descriptor from `from` on.
#[inline(always)]
pub fn free_descriptor(_: Quiet, me: Caller, from: u32) -> Option<Fd> {
    (from..fd_limit(me))
        .map(Fd::at)
        .find(|&fd| me.place(fd).is(None))
}

/// `exact` puts the copy at `target`, and otherwise that is where the search for a free descriptor begins.
#[inline(always)]
pub fn dup(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    target: i32,
    exact: bool,
    closes_with_exec: bool,
) -> Result<Fd, Refusal> {
    let copied = change::commit(
        outside,
        me.worker,
        |quiet| {
            let file = me.descriptor(fd).ok_or(Refusal::NotHere)?.file();
            let target = Fd::from_program(target).filter(|target| target.index() < fd_limit(me));
            let target = target.ok_or(Refusal::NotHere)?;
            let place = if exact {
                Some(target)
            } else {
                free_descriptor(quiet, me, target.index())
            };
            let place = place.filter(|&place| Fd::from_program(fd) != Some(place));
            let place = place.ok_or(Refusal::NotHere)?;
            let old = me.place(place).get();
            let dropped = old.map(|old| Dropped::of(quiet, old.file())).transpose()?;
            Ok((file, place, dropped))
        },
        |change, (file, place, dropped)| {
            let refs = change.note(file.row().refs());
            let descriptor = change.note(me.place(place));
            let high = change.note(me.process.fd_high());
            let marked = match dropped {
                Some(dropped) => dropped.go(change.notes()),
                None => change.mark(),
            };
            // Both may be the same file.
            marked.put(refs, refs.get() + 1);
            marked.put(descriptor, Some(Descriptor::new(file, closes_with_exec)));
            if place.index() >= high.get() {
                marked.put(high, place.index() + 1);
            }
            place
        },
    );
    let (Some(from), Some(to)) = (Fd::from_program(fd), Fd::from_program(target)) else {
        return copied;
    };
    let closes_one = exact && from != to && to.index() < fd_limit(me);
    if !closes_one || !matches!(copied, Err(Refusal::NotHere)) {
        return copied;
    }
    let place = me.place(to);
    replace(
        outside,
        me.worker,
        me.process,
        place,
        Some(from),
        closes_with_exec,
    )
    .map(|()| to)
}

#[inline(always)]
pub fn close(outside: &mut Outside, me: Caller, fd: i32) -> Result<(), Refusal> {
    let place = me.place(Fd::from_program(fd).ok_or(Errno::EBADF)?);
    let closed = change::commit(
        outside,
        me.worker,
        |quiet| Dropped::of(quiet, place.get().ok_or(Errno::EBADF)?.file()),
        |change, dropped| {
            let place = change.note(place);
            dropped.go(change.notes()).put(place, None);
        },
    );
    match closed {
        Err(Refusal::NotHere) => replace(outside, me.worker, me.process, place, None, false),
        _ => closed,
    }
}
/// A descriptor closes, or becomes a copy of another one, and what it stood for wakes others or gives up locks with that.
#[inline(never)]
fn replace(
    outside: &mut Outside,
    worker: WorkerId,
    process: &'static Process,
    place: &'static Word<OrZero<Descriptor>>,
    copied: Option<Fd>,
    closes_with_exec: bool,
) -> Result<(), Refusal> {
    lock::with(outside, worker, |locked| {
        let old = place.get().ok_or(Refusal::NotHere)?.file();
        if !can_drop(locked.quiet(), Some(old)) {
            return Err(Refusal::NotHere);
        }
        let new = match copied {
            None => None,
            Some(from) => {
                let from = process.fds().at(from.index()).get();
                let file = from.ok_or(Refusal::NotHere)?.file();
                // Both may be the same file.
                locked.add(file.row().refs(), 1);
                Some(Descriptor::new(file, closes_with_exec))
            }
        };
        locked.set(place, new);
        locks::descriptor_closed(locked, process.pid().get(), old);
        drop_file(locked, old);
        Ok(())
    })
}
/// One reference less to an open file.
#[derive(Clone, Copy)]
pub struct Dropped {
    file: FileId,
    /// The handle behind it and its inode, when this is the last reference.
    last: Option<(HandleId, InodeId)>,
}
impl Dropped {
    /// `NotHere` for what takes more than this: the last one of a pipe or a terminal may have to wake others, a lock on the file
    /// may let others in, an unlinked file has pages to free, and one without a name in memory goes back to the disk Worker.
    #[inline(always)]
    pub fn of(quiet: Quiet, file: FileId) -> Result<Dropped, Refusal> {
        // Any descriptor that closes gives up all locks that its process has on the file.
        if !global::locks().is(0) {
            return Err(Refusal::NotHere);
        }
        Dropped::without_locks(quiet, file)
    }
    /// The same when whoever asks looks after the locks.
    #[inline(always)]
    pub fn without_locks(_: Quiet, file: FileId) -> Result<Dropped, Refusal> {
        let row = file.row();
        if row.refs().get() > 1 {
            return Ok(Dropped { file, last: None });
        }
        if !is_stored(row.kind().get()) || !row.watches().is(0) || is_watched() {
            return Err(Refusal::NotHere);
        }
        let handle = row.handle().get().ok_or(Refusal::NotHere)?;
        let inode = handle.row().inode().get().ok_or(Refusal::NotHere)?;
        // A file of `/proc` has no inode to count in.
        if inode.is_computed() || !handle.row().flock().is(0) {
            return Err(Refusal::NotHere);
        }
        if inode.row().opens().is(1) && is_leaving(inode.row()) {
            return Err(Refusal::NotHere);
        }
        Ok(Dropped {
            file,
            last: Some((handle, inode)),
        })
    }
    /// Lets go of it. What goes with it is written down behind what `notes` has already, and then all of that may change.
    #[inline(always)]
    pub fn go<'notes>(self, notes: &'notes mut Notes) -> Marked<'notes> {
        let row = self.file.row();
        let refs = notes.note(row.refs());
        let Some((handle, inode)) = self.last else {
            let marked = notes.mark();
            marked.put(refs, refs.get() - 1);
            return marked;
        };
        let kind = notes.note(row.kind());
        let opened = notes.note(handle.row().inode());
        let next = notes.note(handle.row().next());
        let free = notes.note(head().handle_free());
        let opens = notes.note(inode.row().opens());
        let marked = notes.mark();
        marked.put(refs, refs.get() - 1);
        marked.put(kind, FileKind::Free);
        marked.put(opened, None);
        marked.put(next, free.get());
        marked.put(free, Some(handle));
        marked.put(opens, opens.get() - 1);
        marked.fill(global::file_hint(), self.file);
        marked
    }
}

/// Whether an inode goes with its last open file: it is unlinked, or its names have left memory and the disk Worker takes it back.
#[inline(always)]
pub fn is_leaving(row: &Inode) -> bool {
    row.links().is(0) || !row.is_named().get() && !row.mode().get().is(FileType::Dir)
}
