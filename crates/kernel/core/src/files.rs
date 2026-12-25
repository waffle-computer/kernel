//! Open files: `open`, `dup` and `close`. Each is one change under the lock. What is rare goes back to TypeScript with nothing
//! changed: terminals, files whose bytes are elsewhere, and files that somebody watches.
use crate::calls::{Caller, Given, is_stored};
use crate::create::{Maker, NewFile};
use crate::ends::{can_close, put_descriptor};
use crate::fifos;
use crate::held::hold;
use crate::leaf::{Last, Leaf, entry_of};
use crate::path::*;
use crate::proc;
use crate::stat::Question;
use crate::writes::{empty, is_long};
use abi::layout::{
    Device, Errno, FileKind, FileType, access, fd_flag, kept_rows, may, open, open_flag as flag,
    store,
};
use abi::{NewFd, Opened, Refusal, makes_directory};
use ground::Cut;
use ground::change::commit_hot;
use ground::edit::{Edit, edit_hot};
use ground::free::{Free, Fresh};
use ground::host;
use ground::ids::{Fd, FileId, HandleId, InodeId, Node, Owner, ProcId};
use ground::lock::{self, Outside, Quiet};
use ground::tables::area::{Led, Side};
use ground::tables::files::{Descriptor, File, FileFlags};
use ground::tables::global;
use ground::tables::processes::Process;
use ground::tables::store::{Handle, Inode, head};
use ground::undo::{Marked, Notes};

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
    /// The thread keeps the file for a call of several steps, and the program gets no descriptor.
    pub is_for_call: bool,
    /// No second step comes, neither `finish_open` nor the rest of a cut. So nothing changes where one would have to.
    pub is_whole: bool,
}
impl Wanted {
    /// `O_PATH` opens a name: it makes, empties and reads nothing, whatever else is asked, as on Linux.
    #[inline(always)]
    fn sane(self) -> Result<Wanted, Errno> {
        const WITH_PATH: i32 = flag::PATH | flag::DIRECTORY | open::CLOEXEC;
        if self.has(flag::PATH) {
            return Ok(Wanted {
                flags: self.flags & WITH_PATH,
                access: 0,
                fd_flags: 0,
                ..self
            });
        }
        if makes_directory(self.flags) {
            return Err(Errno::EINVAL);
        }
        Ok(self)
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
    /// Whether this opens an end of a FIFO, and may have to wait for the other one.
    #[inline(always)]
    fn meets(self, kind: Option<FileType>) -> bool {
        kind == Some(FileType::Fifo) && !self.has(flag::PATH)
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

#[inline(always)]
pub fn open(
    outside: &mut Outside,
    me: Caller,
    given: Given,
    wanted: Wanted,
) -> Result<Opened, Refusal> {
    let wanted = wanted.sane()?;
    let ms = if wanted.has(flag::CREAT | flag::TRUNC) {
        host::now(outside)
    } else {
        0.0
    };
    let opened = edit_hot(outside, me.worker, |edit| {
        let question = given.by(edit.quiet(), me)?;
        let opening = Opening::plan(edit, me, question, wanted)?;
        opening.make(edit, me, question, wanted, ms)
    });
    charge_links(outside, me.area());
    opened
}
/// Somebody wants to hear of changes.
#[inline(always)]
pub fn is_watched() -> bool {
    !head().watched().is(0)
}
/// What an `open` takes.
#[derive(Clone, Copy)]
struct Opening {
    /// None when the thread keeps the file for a call of its own.
    fd: Option<Fd>,
    file: Fresh<FileId>,
    handle: Free<HandleId>,
    target: Target,
}
#[derive(Clone, Copy)]
enum Target {
    There(Node),
    New(NewFile),
}
impl Opening {
    #[inline(always)]
    fn plan(
        edit: Edit,
        me: Caller,
        question: Question,
        wanted: Wanted,
    ) -> Result<Opening, Refusal> {
        let quiet = edit.quiet();
        if is_watched() {
            return Err(Refusal::NotHere);
        }
        // A full table is told before a wrong path.
        let fd = if wanted.is_for_call {
            None
        } else {
            Some(free_descriptor(quiet, me, 0).ok_or(Errno::EMFILE)?)
        };
        let file = free_file(quiet, me).ok_or(Errno::ENFILE)?;
        let handle = Free::find(quiet).ok_or(Errno::ENFILE)?;
        let target = if wanted.has(flag::CREAT) {
            find_or_plan(edit, question, wanted)?
        } else {
            let found = find_node(quiet, question)?;
            Target::There(opened_itself(found, question.follow)?)
        };
        match target {
            Target::There(Node::Stored(inode)) => {
                may_open(question.who, inode.row(), wanted)?;
                let is_half = wanted.meets(inode.row().mode().get().kind());
                let has_steps =
                    is_half || wanted.has(flag::TRUNC) && is_long(inode.row().size().get());
                // Only a program's own `open` comes back with `finish_open`.
                if has_steps && wanted.is_whole || is_half && wanted.is_for_call {
                    return Err(Refusal::NotHere);
                }
                // An exception has ended an earlier call of the thread, and its file is still kept.
                if (has_steps || wanted.is_for_call) && !me.thread.uses().is(None) {
                    return Err(Refusal::NotHere);
                }
            }
            Target::There(Node::Computed(file)) => {
                proc::may_open(quiet, question.who.uid, file, wanted.for_store(true))?;
            }
            // Whoever makes a file has it open as asked, whatever its mode says.
            Target::New(_) => {}
        }
        Ok(Opening {
            fd,
            file,
            handle,
            target,
        })
    }
    #[inline(always)]
    fn make(
        self,
        edit: Edit,
        me: Caller,
        question: Question,
        wanted: Wanted,
        ms: f64,
    ) -> Result<Opened, Refusal> {
        let Opening {
            fd,
            file,
            handle,
            target,
        } = self;
        let mut left = 0;
        let inode = match target {
            Target::There(Node::Stored(inode)) => {
                // An empty one is written anew too: programs look at its time.
                if wanted.has(flag::TRUNC) && inode.row().mode().get().is(FileType::File) {
                    left = empty(edit, inode, ms);
                }
                inode
            }
            Target::New(new) => {
                // Also the bits for the user, the group and the names in a directory, as on Linux.
                let all = store::PERMISSIONS as u32;
                let permissions = wanted.mode & all & !me.process.umask().get();
                new.make(
                    edit,
                    Maker {
                        kind: FileType::File,
                        who: question.who,
                        permissions,
                        ms,
                    },
                )
                .id()
            }
            Target::There(Node::Computed(node)) => {
                // Somebody has put it in the place of the long file that a call was to cut.
                let fd = fd.ok_or(Refusal::NotHere)?;
                let flags = FileFlags::new(wanted.fd_flags, wanted.access, wanted.has(flag::PATH));
                let closes = wanted.has(open::CLOEXEC);
                let kept = wanted.for_store(question.follow);
                open_computed(edit, me.process, fd, file, node, kept, flags, closes)?;
                return Ok(Opened::At(NewFd {
                    fd: fd.index(),
                    is_too_long: false,
                }));
            }
        };
        let (row, to, behind) = (inode.row(), file.id(), handle.id.row());
        let kind = row.mode().get().kind();
        let aux = if kind == Some(FileType::Dir) {
            0
        } else {
            row.aux().get()
        };
        let mut notes = edit.notes();
        let taking = handle.note(&mut notes);
        let opened = notes.note_hot(behind.node());
        let opens = notes.note_hot(row.opens());
        let file_kind = notes.note_hot(to.row().kind());
        let placed = fd.map(|fd| {
            (
                fd,
                notes.note_hot(me.place(fd)),
                notes.note_hot(me.process.fd_high()),
            )
        });
        let marked = notes.mark();
        taking.take(marked);
        let flags = FileFlags::new(wanted.fd_flags, wanted.access, wanted.has(flag::PATH));
        fill(
            marked,
            file,
            handle,
            flags,
            wanted.for_store(question.follow),
            aux,
        );
        marked.put(opened, Some(Node::Stored(inode)));
        marked.put(opens, opens.get() + 1);
        marked.put(file_kind, kind_of(kind));
        if let Some((fd, _, high)) = placed
            && fd.index() >= high.get()
        {
            marked.put(high, fd.index() + 1);
        }
        // `finish_open` gives a FIFO its descriptor, when it has its other end.
        let Some((fd, descriptor, _)) = placed.filter(|_| !wanted.meets(kind)) else {
            return keep(edit, me, kind, to, wanted).map_err(Refusal::from);
        };
        marked.put(
            descriptor,
            Some(Descriptor::new(to, wanted.has(open::CLOEXEC))),
        );
        let is_too_long = left > 0;
        if is_too_long {
            hold(*edit, me, to);
        }
        edit.fill(global::file_hint(), to.next());
        let fd = fd.index();
        Ok(Opened::At(NewFd { fd, is_too_long }))
    }
}
/// The thread keeps the new open file, and no descriptor stands for it yet.
#[inline(always)]
fn keep(
    edit: Edit,
    me: Caller,
    kind: Option<FileType>,
    file: FileId,
    wanted: Wanted,
) -> Result<Opened, Errno> {
    let opened = if wanted.meets(kind) {
        fifos::attach(*edit, me.process, file)?;
        Opened::Half {
            closes_with_exec: wanted.has(open::CLOEXEC),
        }
    } else {
        Opened::At(NewFd {
            fd: 0,
            is_too_long: false,
        })
    };
    edit.set(me.thread.uses(), Some(file));
    // Last, because nothing takes it back when a FIFO can't be opened.
    edit.fill(global::file_hint(), file.next());
    Ok(opened)
}
/// What is in the rows of an open file from the start, but for what it is.
#[inline(always)]
fn fill(
    marked: Marked,
    file: Fresh<FileId>,
    handle: Free<HandleId>,
    flags: FileFlags,
    kept: i32,
    aux: i32,
) {
    let new = handle.fresh();
    marked.fill(new.field(Handle::flags), kept);
    marked.fill(new.field(Handle::owner), Some(file.id()));
    marked.fill(new.field(Handle::flock), 0);
    marked.fill(new.field(Handle::dir_at), 0);
    marked.fill(new.field(Handle::position), 0.0);
    marked.fill(file.field(File::refs), 1);
    marked.fill(file.field(File::flags), flags);
    marked.fill(file.field(File::handle), Some(handle.id));
    marked.fill(file.field(File::aux), aux);
    marked.fill(file.field(File::mark), 0);
}
/// Opens a file of `/proc`. It has fewer rows to change than one of the store. The free handle has no room in a register, so this
/// finds it once more.
#[inline(never)]
#[expect(clippy::too_many_arguments, reason = "each of them is one register")]
fn open_computed(
    edit: Edit,
    process: &'static Process,
    fd: Fd,
    file: Fresh<FileId>,
    node: ProcId,
    kept: i32,
    flags: FileFlags,
    closes_with_exec: bool,
) -> Result<(), Errno> {
    const NO_DEVICE: i32 = 0;
    let handle = Free::<HandleId>::find(edit.quiet()).ok_or(Errno::ENFILE)?;
    let to = file.id();
    let kind = if proc::is_directory(node) {
        FileKind::Directory
    } else {
        FileKind::Computed
    };
    let mut notes = edit.notes();
    let taking = handle.note(&mut notes);
    let opened = notes.note(handle.id.row().node());
    let file_kind = notes.note(to.row().kind());
    let descriptor = notes.note(process.fds().at(fd.index()));
    let high = notes.note(process.fd_high());
    let marked = notes.mark();
    taking.take(marked);
    fill(marked, file, handle, flags, kept, NO_DEVICE);
    marked.put(opened, Some(Node::Computed(node)));
    marked.put(file_kind, kind);
    marked.put(descriptor, Some(Descriptor::new(to, closes_with_exec)));
    if fd.index() >= high.get() {
        marked.put(high, fd.index() + 1);
    }
    marked.fill(global::file_hint(), to.next());
    Ok(())
}
/// A path that has led to the link of an open pipe or terminal means that open file itself, and TypeScript opens it.
#[inline(always)]
fn opened_itself(found: Node, follow: bool) -> Result<Node, Refusal> {
    match found {
        Node::Computed(file) if follow && proc::is_link(file) => Err(Refusal::NotHere),
        _ => Ok(found),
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
    if !is_directory && wanted.has(flag::DIRECTORY) {
        return Err(Errno::ENOTDIR.into());
    }
    if kind == Some(FileType::Link) && !only_name {
        return Err(Errno::ELOOP.into());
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
        Some(FileType::File) => row.aux().is(0),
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
        // `may_open` lets no other through, but for `O_PATH`, which needs only the name, and a FIFO, which `attach` makes one.
        Some(FileType::File | FileType::Link | FileType::Fifo | FileType::Unknown) | None => {
            FileKind::Regular
        }
    }
}

// Finding

/// Under the lock no name changes, so what is remembered needs one look.
#[inline(always)]
pub fn find_node(quiet: Quiet, question: Question) -> Result<Node, Refusal> {
    match question.known() {
        Some(Led::To(inode)) => return Ok(Node::Stored(inode)),
        Some(Led::Nowhere(errno)) => return Err(errno.into()),
        None => {}
    }
    question.lay_out();
    question.walk(quiet, question.follow)
}
/// For `O_CREAT`. A link as the last name leads on to where the file is or shall be.
#[inline(always)]
fn find_or_plan(edit: Edit, question: Question, wanted: Wanted) -> Result<Target, Refusal> {
    let known = question.known().filter(|_| !wanted.has(flag::EXCL));
    if let Some(Led::To(inode)) = known.filter(is_no_directory) {
        return Ok(Target::There(Node::Stored(inode)));
    }
    question.lay_out();
    let mut at = question;
    loop {
        let links = at.area.links().get();
        let leaf = Leaf::of(edit.quiet(), at)?;
        let name = match leaf.last {
            Last::Name(name) if !leaf.has_slash => name,
            // A slash at the end asks for a directory, and this makes files.
            Last::Name(_) => return Err(Errno::EISDIR.into()),
            Last::Nothing | Last::Here | Last::Above if wanted.has(flag::EXCL) => {
                return Err(Errno::EEXIST.into());
            }
            Last::Nothing | Last::Here | Last::Above => return Err(Errno::EISDIR.into()),
        };
        let Node::Stored(parent) = leaf.parent else {
            // This follows the path once more, and its links count once.
            at.area.links().put(links);
            return open_there(edit.quiet(), at, wanted).map(Target::There);
        };
        let Some(entry) = entry_of(edit, parent, name)? else {
            let new = NewFile::plan(edit, at.who, parent, name, 0)?;
            return Ok(Target::New(new));
        };
        if wanted.has(flag::EXCL) {
            return Err(Errno::EEXIST.into());
        }
        let inode = entry.row().child().get().ok_or(Refusal::NotHere)?;
        let mode = inode.row().mode().get();
        if mode.is(FileType::Dir) {
            return Err(Errno::EISDIR.into());
        }
        if !mode.is(FileType::Link) || !at.follow {
            return Ok(Target::There(Node::Stored(inode)));
        }
        count_link(at.area)?;
        at.bytes = size_of_link(inode).ok_or(Errno::ENOENT)?;
        lay_out_link(at.area, Side::First, inode, at.bytes);
        at.start = if at.area.path(Side::First).byte(0) == SLASH {
            Node::ROOT
        } else {
            leaf.parent
        };
    }
}
/// `O_CREAT` where nothing can be made. The path has no slash at its end.
#[inline(always)]
fn open_there(quiet: Quiet, question: Question, wanted: Wanted) -> Result<Node, Refusal> {
    let is_new = wanted.has(flag::EXCL);
    let follow = question.follow && !is_new;
    let found = question.walk(quiet, follow)?;
    if is_new {
        return Err(Errno::EEXIST.into());
    }
    opened_itself(found, follow)
}
/// `O_CREAT` opens no directory, and says so after a look at the name.
#[inline(always)]
fn is_no_directory(led: &Led) -> bool {
    match led {
        Led::To(inode) => !inode.row().mode().get().is(FileType::Dir),
        Led::Nowhere(_) => false,
    }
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
    me.process
        .file_limit()
        .get()
        .map_or(Fd::MOST, |limit| limit.min(Fd::MOST))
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
    let copied = commit_hot(
        outside,
        me.worker,
        |quiet| {
            let file = me.descriptor(fd).ok_or(Errno::EBADF)?.file();
            let place = place_for_copy(quiet, me, fd, target, exact)?;
            let old = me.place(place).get();
            let dropped = old.map(|old| Dropped::with_a_descriptor(quiet, old.file()));
            Ok((file, place, dropped.transpose()?))
        },
        |change, (file, place, dropped)| {
            let refs = change.note_hot(file.row().refs());
            let descriptor = change.note_hot(me.place(place));
            let high = change.note_hot(me.process.fd_high());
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
    match copied {
        Err(Refusal::NotHere) => dup_over(outside, me, fd, target, closes_with_exec),
        _ => copied,
    }
}
#[inline(always)]
fn place_for_copy(
    quiet: Quiet,
    me: Caller,
    fd: i32,
    target: i32,
    exact: bool,
) -> Result<Fd, Errno> {
    let place = Fd::from_program(target).filter(|target| target.index() < fd_limit(me));
    if !exact {
        // `dup` begins at 0 too. With a limit of 0 it has too many, and has asked for nothing wrong.
        let from = if target == 0 {
            0
        } else {
            place.ok_or(Errno::EINVAL)?.index()
        };
        return free_descriptor(quiet, me, from).ok_or(Errno::EMFILE);
    }
    let place = place.ok_or(Errno::EBADF)?;
    if target == fd {
        return Err(Errno::EINVAL);
    }
    Ok(place)
}
/// Onto a descriptor whose file takes more to close than `Dropped`. `dup` has looked at the numbers, but another thread may have
/// closed the file since then.
#[inline(always)]
fn dup_over(
    outside: &mut Outside,
    me: Caller,
    fd: i32,
    target: i32,
    closes_with_exec: bool,
) -> Result<Fd, Refusal> {
    let to = Fd::from_program(target).ok_or(Refusal::NotHere)?;
    replace(outside, me.worker, me.process, to, fd, closes_with_exec)?;
    Ok(to)
}

#[inline(always)]
pub fn close(outside: &mut Outside, me: Caller, fd: i32) -> Result<(), Refusal> {
    /// No descriptor has this number, so nothing comes to the place.
    const NOTHING: i32 = -1;
    let fd = Fd::from_program(fd).ok_or(Errno::EBADF)?;
    let place = me.place(fd);
    let closed = commit_hot(
        outside,
        me.worker,
        |quiet| Dropped::with_a_descriptor(quiet, place.get().ok_or(Errno::EBADF)?.file()),
        |change, dropped| {
            let place = change.note_hot(place);
            dropped.go(change.notes()).put(place, None);
        },
    );
    match closed {
        Err(Refusal::NotHere) => replace(outside, me.worker, me.process, fd, NOTHING, false),
        _ => closed,
    }
}
/// The same two calls for a file whose end takes more, see `ends::put_descriptor`. What `from` stands for comes to `place`.
#[inline(never)]
fn replace(
    outside: &mut Outside,
    worker: Owner,
    process: &'static Process,
    place: Fd,
    from: i32,
    closes_with_exec: bool,
) -> Result<(), Refusal> {
    let descriptor = |fd: Fd| process.fds().at(fd.index());
    lock::with(outside, worker, |locked| {
        let old = descriptor(place).get().ok_or(Refusal::NotHere)?.file();
        if !can_close(locked.quiet(), process, Some(old)) {
            return Err(Refusal::NotHere);
        }
        let next = match Fd::from_program(from) {
            None => None,
            Some(from) => {
                let file = descriptor(from).get().ok_or(Refusal::NotHere)?.file();
                Some(Descriptor::new(file, closes_with_exec))
            }
        };
        put_descriptor(locked, process, descriptor(place), next);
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
    /// With a descriptor that closes a process gives up all locks that it has on the file, so while there are any, that is not for
    /// here.
    #[inline(always)]
    fn with_a_descriptor(quiet: Quiet, file: FileId) -> Result<Dropped, Refusal> {
        if !global::locks().is(0) {
            return Err(Refusal::NotHere);
        }
        Dropped::of(quiet, file)
    }
    /// `NotHere` for what takes more: the last one of a pipe or a terminal may have to wake others, a lock on the file may let
    /// others in, an unlinked file has pages to free, and one without a name in memory goes back to the disk Worker.
    #[inline(always)]
    pub fn of(_: Quiet, file: FileId) -> Result<Dropped, Refusal> {
        let row = file.row();
        if row.refs().get() > 1 {
            return Ok(Dropped { file, last: None });
        }
        if !is_stored(row.kind().get()) || !row.watches().is(0) || is_watched() {
            return Err(Refusal::NotHere);
        }
        let handle = row.handle().get().ok_or(Refusal::NotHere)?;
        // One of `/proc` has no inode to count in, see `ends::drop_computed`.
        let Some(Node::Stored(inode)) = handle.row().node().get() else {
            return Err(Refusal::NotHere);
        };
        if !handle.row().flock().is(0) || inode.row().opens().is(1) && is_leaving(inode.row()) {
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
        let refs = notes.note_hot(row.refs());
        let Some((handle, inode)) = self.last else {
            let marked = notes.mark();
            marked.put(refs, refs.get() - 1);
            return marked;
        };
        let kind = notes.note_hot(row.kind());
        let opened = notes.note_hot(handle.row().node());
        let next = notes.note_hot(handle.row().next());
        let free = notes.note_hot(head().handle_free());
        let opens = notes.note_hot(inode.row().opens());
        let marked = notes.mark();
        // It may have had none since the Worker that closed it was lost.
        marked.put(refs, 0);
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
    row.links().is(0) || row.named().is(0) && !row.mode().get().is(FileType::Dir)
}
