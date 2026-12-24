//! Open files: `open`, `dup` and `close`. Each is one change under the lock. What is rare goes back to TypeScript with nothing
//! changed: full tables, terminals, FIFOs, files whose bytes are elsewhere, and files that somebody watches or has locked.
use crate::calls::{Caller, Given, is_stored};
use crate::create::{Maker, NewFile};
use crate::leaf::{Last, Leaf, entry_of};
use crate::path::*;
use crate::proc;
use crate::stat::Question;
use crate::writes::{empty, is_long};
use abi::Refusal;
use abi::layout::{
    Device, Errno, FileKind, FileType, access, fd_flag, kept_rows, may, open, open_flag as flag,
    store,
};
use ground::Cut;
use ground::change;
use ground::edit::{Edit, edit};
use ground::free::{Free, Fresh};
use ground::host;
use ground::ids::{BlockId, Fd, FileId, HandleId, InodeId, Node, ProcId};
use ground::lock::{Outside, Quiet};
use ground::tables::area::{Led, Side};
use ground::tables::files::{Descriptor, File, FileFlags, KeptText};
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
#[inline(always)]
pub fn open(
    outside: &mut Outside,
    me: Caller,
    given: Given,
    wanted: Wanted,
) -> Result<Fd, Refusal> {
    let wanted = wanted.sane();
    let ms = if wanted.has(flag::CREAT | flag::TRUNC) {
        host::now(outside)
    } else {
        0.0
    };
    let opened = edit(outside, me.worker, |edit| {
        // Another thread changes the directory where the path starts only with the lock.
        let question = given.by(me)?;
        let opening = Opening::plan(edit.quiet(), me, question, wanted)?;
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
    fd: Fd,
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
        quiet: Quiet,
        me: Caller,
        question: Question,
        wanted: Wanted,
    ) -> Result<Opening, Refusal> {
        if is_watched() {
            return Err(Refusal::NotHere);
        }
        // A full table is told before a wrong path.
        let fd = free_descriptor(quiet, me, 0).ok_or(Errno::EMFILE)?;
        let file = free_file(quiet, me).ok_or(Errno::ENFILE)?;
        let handle = Free::find(quiet).ok_or(Errno::ENFILE)?;
        let target = if wanted.has(flag::CREAT) {
            find_or_plan(quiet, question, wanted)?
        } else {
            let found = find_node(quiet, question)?;
            Target::There(opened_itself(found, question.follow)?)
        };
        match target {
            Target::There(Node::Stored(inode)) => may_open(question.who, inode.row(), wanted)?,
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
    ) -> Result<Fd, Refusal> {
        let Opening {
            fd,
            file,
            handle,
            target,
        } = self;
        let inode = match target {
            Target::There(Node::Stored(inode)) => {
                // An empty one is written anew too: programs look at its time.
                if wanted.has(flag::TRUNC) && inode.row().mode().get().is(FileType::File) {
                    empty(edit, inode, ms);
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
                let flags = FileFlags::new(wanted.fd_flags, wanted.access, wanted.has(flag::PATH));
                let closes = wanted.has(open::CLOEXEC);
                let kept = wanted.for_store(question.follow);
                open_computed(edit, me.process, fd, file, node, kept, flags, closes)?;
                return Ok(fd);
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
        let opened = notes.note(behind.node());
        let opens = notes.note(row.opens());
        let file_kind = notes.note(to.row().kind());
        let descriptor = notes.note(me.place(fd));
        let high = notes.note(me.process.fd_high());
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
        marked.put(
            descriptor,
            Some(Descriptor::new(to, wanted.has(open::CLOEXEC))),
        );
        if fd.index() >= high.get() {
            marked.put(high, fd.index() + 1);
        }
        marked.fill(global::file_hint(), to.next());
        Ok(fd)
    }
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
        // One whose bytes are in the system image, or still with the page, says so here. Of a long one it takes several changes to
        // free the pages.
        Some(FileType::File) => {
            row.aux().is(0) && !(wanted.has(flag::TRUNC) && is_long(row.size().get()))
        }
        Some(FileType::Link | FileType::Fifo | FileType::Unknown) | None => false,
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
        // `may_open` lets no other through, but for `O_PATH`, which needs only the name.
        Some(FileType::File | FileType::Link | FileType::Fifo | FileType::Unknown) | None => {
            FileKind::Regular
        }
    }
}

// Finding

/// A file of the store. What asks this doesn't know yet what to do with one of `/proc`, and leaves that to TypeScript.
#[inline(always)]
pub fn find(quiet: Quiet, question: Question) -> Result<InodeId, Refusal> {
    match find_node(quiet, question)? {
        Node::Stored(inode) => Ok(inode),
        Node::Computed(_) => Err(Refusal::NotHere),
    }
}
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
fn find_or_plan(quiet: Quiet, question: Question, wanted: Wanted) -> Result<Target, Refusal> {
    if wanted.has(flag::DIRECTORY) {
        return Err(Errno::EINVAL.into());
    }
    let known = question.known().filter(|_| !wanted.has(flag::EXCL));
    if let Some(Led::To(inode)) = known.filter(is_no_directory) {
        return Ok(Target::There(Node::Stored(inode)));
    }
    question.lay_out();
    let mut at = question;
    let mut links = 0;
    let mut linked = 0;
    loop {
        let leaf = Leaf::of(quiet, at)?;
        // A slash at the end asks for a directory, and this makes files.
        let name = match leaf.last {
            Last::Name(name) if !leaf.has_slash => name,
            _ => return Err(Errno::EISDIR.into()),
        };
        let Node::Stored(parent) = leaf.parent else {
            return open_there(quiet, at, wanted).map(Target::There);
        };
        let Some(entry) = entry_of(quiet, at.area, parent, name)? else {
            let new = NewFile::plan(quiet, at.who, parent, name, 0)?;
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
        links += 1;
        if links > LOOP_MAX {
            return Err(Errno::ELOOP.into());
        }
        at.bytes = size_of_link(inode).ok_or(Errno::ENOENT)?;
        linked += at.bytes;
        if linked > MOST_LINK_TEXT {
            return Err(Errno::ELOOP.into());
        }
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
    change::commit(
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
    )
}

#[inline(always)]
pub fn close(outside: &mut Outside, me: Caller, fd: i32) -> Result<(), Refusal> {
    let place = me.place(Fd::from_program(fd).ok_or(Errno::EBADF)?);
    change::commit(
        outside,
        me.worker,
        |quiet| Dropped::of(quiet, place.get().ok_or(Errno::EBADF)?.file()),
        |change, dropped| {
            let place = change.note(place);
            dropped.go(change.notes()).put(place, None);
        },
    )
}
/// One reference less to an open file.
#[derive(Clone, Copy)]
pub struct Dropped {
    file: FileId,
    /// The handle behind it and its inode, when this is the last reference.
    last: Option<HandleId>,
    /// The file that counts how often it is open. One of `/proc` doesn't.
    counted: Option<InodeId>,
    /// Where the rest of its text is, for one of `/proc` that somebody has read in pieces.
    text: Option<BlockId>,
}
impl Dropped {
    /// `NotHere` for what TypeScript has to do: the last one of a pipe or a terminal may have to wake others, a lock on the file
    /// may let others in, an unlinked file has pages to free, and one without a name in memory goes back to the disk Worker.
    #[inline(always)]
    pub fn of(_: Quiet, file: FileId) -> Result<Dropped, Refusal> {
        // Any descriptor that closes gives up all locks that its process has on the file.
        if global::locks().get() {
            return Err(Refusal::NotHere);
        }
        let row = file.row();
        if row.refs().get() > 1 {
            return Ok(Dropped {
                file,
                last: None,
                counted: None,
                text: None,
            });
        }
        if !is_stored(row.kind().get()) || !row.watches().is(0) || is_watched() {
            return Err(Refusal::NotHere);
        }
        let handle = row.handle().get().ok_or(Refusal::NotHere)?;
        let counted = match handle.row().node().get().ok_or(Refusal::NotHere)? {
            Node::Stored(inode) => Some(inode),
            Node::Computed(_) => None,
        };
        let goes_too = |inode: InodeId| inode.row().opens().is(1) && is_leaving(inode.row());
        if !handle.row().flock().is(0) || counted.is_some_and(goes_too) {
            return Err(Refusal::NotHere);
        }
        Ok(Dropped {
            file,
            last: Some(handle),
            counted,
            text: text_of(row),
        })
    }
    /// Lets go of it. What goes with it is written down behind what `notes` has already, and then all of that may change.
    #[inline(always)]
    pub fn go<'notes>(self, notes: &'notes mut Notes) -> Marked<'notes> {
        let row = self.file.row();
        let refs = notes.note(row.refs());
        let Some(handle) = self.last else {
            let marked = notes.mark();
            marked.put(refs, refs.get() - 1);
            return marked;
        };
        let kind = notes.note(row.kind());
        let opened = notes.note(handle.row().node());
        let next = notes.note(handle.row().next());
        let free = notes.note(head().handle_free());
        let opens = self.counted.map(|inode| notes.note(inode.row().opens()));
        let text = self
            .text
            .map(|block| (notes.note(block.owner()), notes.note(global::blocks())));
        let marked = notes.mark();
        marked.put(refs, refs.get() - 1);
        marked.put(kind, FileKind::Free);
        marked.put(opened, None);
        marked.put(next, free.get());
        marked.put(free, Some(handle));
        if let Some(opens) = opens {
            marked.put(opens, opens.get() - 1);
        }
        if let Some((owner, blocks)) = text {
            marked.put(owner, None);
            marked.put(blocks, blocks.get() - 1);
        }
        marked.fill(global::file_hint(), self.file);
        marked
    }
}
#[inline(always)]
fn text_of(row: &File) -> Option<BlockId> {
    if !row.kind().is(FileKind::Computed) {
        return None;
    }
    match row.text().get() {
        KeptText::In(block) => Some(block),
        KeptText::Nothing | KeptText::Over => None,
    }
}

/// Whether an inode goes with its last open file: it is unlinked, or its names have left memory and the disk Worker takes it back.
#[inline(always)]
pub fn is_leaving(row: &Inode) -> bool {
    row.links().is(0) || row.named().is(0) && !row.mode().get().is(FileType::Dir)
}
