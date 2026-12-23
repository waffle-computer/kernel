//! Open files: `open`, `dup` and `close`. Each is one change under the lock. What is rare goes back to TypeScript with nothing
//! changed: full tables, terminals, FIFOs, files whose bytes are elsewhere, and files that somebody watches or has locked.
use crate::calls::{Caller, FD_BYTES, is_stored};
use crate::create::*;
use crate::path::*;
use crate::stat::{Question, is_current};
use abi::layout::{
    access, device, fd_flag, file, file_kind, file_type, global, handle, head as header, inode,
    kept_rows, kernel, kernel_errno, may, open, open_flag as flag, proc, store,
    store_errno as errno,
};
use ground::area::Area;
use ground::change::Change;
use ground::host;
use ground::rows::*;
use ground::table::*;
use ground::undo::Notes;

const PERMISSIONS: i32 = 0o777;
/// What a program passes, and what of it goes to the descriptor and to the file row.
const FOR_STORE: i32 = flag::CREAT | flag::DIRECTORY | flag::EXCL | flag::TRUNC | flag::PATH;
/// What `O_PATH` leaves of the other flags.
const PATH_FLAGS: i32 = flag::PATH | flag::DIRECTORY | open::CLOEXEC;

#[derive(Clone, Copy)]
pub struct Wanted {
    /// Preview 1's, with the bits that Waffle's libc adds.
    pub flags: i32,
    pub access: i32,
    pub fd_flags: i32,
    pub mode: i32,
}
impl Wanted {
    /// `O_PATH` opens a name: it makes, empties and reads nothing, whatever else is asked, as on Linux.
    #[inline(always)]
    fn sane(self) -> Wanted {
        if self.has(flag::PATH) {
            Wanted {
                flags: self.flags & PATH_FLAGS,
                access: 0,
                fd_flags: 0,
                ..self
            }
        } else {
            self
        }
    }
    #[inline(always)]
    fn has(self, flag: i32) -> bool {
        self.flags & flag != 0
    }
    #[inline(always)]
    fn writes(self) -> bool {
        self.access & access::WRITE != 0
    }
    /// What of a file's permissions it takes.
    #[inline(always)]
    fn permission(self) -> i32 {
        let read = if self.access & access::READ != 0 {
            may::READ
        } else {
            0
        };
        read | if self.writes() || self.has(flag::TRUNC) {
            may::WRITE
        } else {
            0
        }
    }
    /// The store's flags, as its handle keeps them.
    #[inline(always)]
    fn for_store(self, follow: bool) -> i32 {
        let read = if self.access & access::READ != 0 {
            flag::READ
        } else {
            0
        };
        let write = if self.writes() { flag::WRITE } else { 0 };
        let append = if self.fd_flags & fd_flag::APPEND != 0 {
            flag::APPEND
        } else {
            0
        };
        self.flags & FOR_STORE | read | write | append | if follow { 0 } else { flag::NOFOLLOW }
    }
}

/// The new descriptor, or a negative answer.
#[inline(always)]
pub fn open(me: Caller, question: Question, wanted: Wanted) -> i32 {
    // The clock is JavaScript, so it is read before the lock is taken.
    let ms = if wanted.has(flag::CREAT) {
        host::now()
    } else {
        0.0
    };
    let Some(mut change) = Change::begin(me.worker) else {
        return BUSY;
    };
    let answer = if is_watched() {
        NOT_HERE
    } else {
        open_locked(&mut change, me, question, wanted.sane(), ms)
    };
    if answer < 0 {
        change.give_up();
    } else {
        change.finish();
    }
    answer
}
/// Somebody wants to hear of changes.
#[inline(always)]
pub fn is_watched() -> bool {
    get(head(header::WATCHED)) != 0
}
#[inline(always)]
fn open_locked(
    change: &mut Change,
    me: Caller,
    question: Question,
    wanted: Wanted,
    ms: f64,
) -> i32 {
    let fd = free_descriptor(me, 0);
    let description = free_row(me);
    if fd < 0 || description < 0 || !has_handle() {
        return NOT_HERE;
    }
    let mut made = false;
    let ino = if wanted.has(flag::CREAT) {
        let maker = Maker {
            who: question.who,
            mode: wanted.mode & !get(me.process + proc::UMASK) & PERMISSIONS,
            ms,
        };
        find_or_make(change, question, wanted, maker, &mut made)
    } else {
        find(question)
    };
    if ino < 0 {
        return ino;
    }
    let row = inode_row(ino);
    // Whoever makes a file has it open as asked, whatever its mode says.
    let refused = if made {
        0
    } else {
        refusal(question.who, row, wanted)
    };
    if refused != 0 {
        return refused;
    }
    let kind = type_of(get(row + inode::MODE));
    let aux = if kind == file_type::DIR {
        0
    } else {
        get(row + inode::AUX)
    };
    let new = next_handle();
    let to = file_row(description);
    let descriptor = me.process + proc::FDS + fd as u32 * FD_BYTES;
    let high = me.process + proc::FD_HIGH;
    new.note(change);
    change.note(new.row + handle::INODE);
    change.note(row + inode::OPENS);
    change.note(to + file::KIND);
    change.note(descriptor);
    change.note(high);
    change.mark();
    new.take();
    // Nobody reads the rest of a row that is free, so an undo only has to make it free again.
    put(new.row + handle::FLAGS, wanted.for_store(question.follow));
    put(new.row + handle::OWNER, description + 1);
    put(new.row + handle::FLOCK, 0);
    put(new.row + handle::DIR_AT, 0);
    put_float(new.row + handle::POSITION, 0.0);
    put(new.row + handle::INODE, ino);
    put(row + inode::OPENS, get(row + inode::OPENS) + 1);

    let path_only = if wanted.has(flag::PATH) {
        kernel::FILE_PATH_ONLY
    } else {
        0
    };
    put(to + file::REFS, 1);
    put(
        to + file::FLAGS,
        wanted.fd_flags & kernel::FILE_FLAGS | wanted.access << kernel::FILE_ACCESS | path_only,
    );
    put(to + file::OBJECT, new.number);
    put(to + file::AUX, aux);
    put(to + file::MARK, 0);
    put(to + file::KIND, kind_of(kind));
    let flags = if wanted.has(open::CLOEXEC) {
        kernel::FD_CLOEXEC
    } else {
        0
    };
    put(descriptor, (description + 1) | flags);
    if fd >= get(high) {
        put(high, fd + 1);
    }
    put(FILE_HINT, (description + 1) % kernel::MAX_FILES);
    fd
}
/// Why the file at `row` cannot be opened as asked, `NOT_HERE` when TypeScript has to do it, or 0.
#[inline(always)]
fn refusal(who: Who, row: At, wanted: Wanted) -> i32 {
    let mode = get(row + inode::MODE);
    let kind = type_of(mode);
    let only_name = wanted.has(flag::PATH);
    let changes = !only_name && (wanted.writes() || wanted.has(flag::TRUNC));
    if kind == file_type::LINK && !only_name {
        return -errno::LOOP;
    }
    if kind != file_type::DIR && wanted.has(flag::DIRECTORY) {
        return -errno::NOTDIR;
    }
    if kind == file_type::DIR && changes {
        return -errno::ISDIR;
    }
    if !only_name && !who.may(row, mode, wanted.permission()) {
        return -errno::ACCES;
    }
    let is_plain = match kind {
        file_type::DIR => true,
        file_type::CHAR => is_plain_device(get(row + inode::AUX)),
        // One whose bytes are in the system image, or still with the page, says so here.
        file_type::FILE => {
            get(row + inode::AUX) == 0 && !(wanted.has(flag::TRUNC) && has_bytes(row))
        }
        _ => false,
    };
    if is_plain { 0 } else { NOT_HERE }
}
#[inline(always)]
fn has_bytes(row: At) -> bool {
    get_float(row + inode::SIZE) > 0.0
}
/// A device that is nothing but its number. All others may be terminals.
#[inline(always)]
fn is_plain_device(number: i32) -> bool {
    matches!(
        number,
        device::NULL | device::ZERO | device::FULL | device::RANDOM | device::URANDOM
    )
}
#[inline(always)]
fn kind_of(kind: i32) -> i32 {
    match kind {
        file_type::DIR => file_kind::DIRECTORY,
        file_type::CHAR => file_kind::DEVICE,
        _ => file_kind::REGULAR,
    }
}
/// Under the lock no name changes, so what is remembered needs one look.
#[inline(always)]
fn find(question: Question) -> i32 {
    let entry = question.entry();
    let ino = question.recall(entry);
    if ino != 0 && is_current(entry, ino) {
        return ino;
    }
    question.lay_out();
    walk_locked(
        question.area,
        question.who.uid,
        question.who.gid,
        question.start,
        question.bytes,
        question.follow,
    )
}
/// The inode or a negative answer.
#[inline(never)]
fn walk_locked(area: Area, uid: i32, gid: i32, start: i32, bytes: u32, follow: bool) -> i32 {
    walk(area, Who { uid, gid }, start, area.path(), bytes, follow).ino
}

/// For `O_CREAT`. A link as the last name leads on to where the file is or shall be.
#[inline(always)]
fn find_or_make(
    change: &mut Change,
    question: Question,
    wanted: Wanted,
    maker: Maker,
    made: &mut bool,
) -> i32 {
    if wanted.has(flag::DIRECTORY) {
        return -errno::INVAL;
    }
    if !wanted.has(flag::EXCL) {
        let there = found_before(question);
        if there > 0 {
            return there;
        }
    }
    let Question {
        area,
        who,
        mut start,
        mut bytes,
        ..
    } = question;
    question.lay_out();
    let mut links = 0;
    let mut linked = 0;
    loop {
        let at = area.path();
        let end = without_slashes(at, at + bytes);
        let from = last_name(at, end);
        let name_bytes = end - from;
        // The walk uses both path buffers, so the last name is kept apart.
        let name = area.name();
        copy(from, name, name_bytes.min(LONGEST_NAME));
        let parent = parent_of(area, who, start, at, from);
        if parent < 0 {
            return parent;
        }
        if name_bytes > LONGEST_NAME {
            return -errno::NAMETOOLONG;
        }
        // A slash at the end asks for a directory, and this makes files.
        if name_bytes == 0 || dots(name, name_bytes) != 0 || end < at + bytes {
            return -errno::ISDIR;
        }
        let name = Name::new(name, name_bytes);
        let entry = name.find(parent);
        if entry == 0 {
            let directory = inode_row(parent);
            let why = missing(directory, get(directory + inode::MODE));
            if why != -errno::NOENT {
                return why;
            }
            *made = true;
            return add_file(change, parent, name, maker);
        }
        if wanted.has(flag::EXCL) {
            return -errno::EXIST;
        }
        let ino = get(dentry_row(entry) + abi::layout::dentry::CHILD);
        let kind = type_of(get(inode_row(ino) + inode::MODE));
        if kind == file_type::DIR {
            return -errno::ISDIR;
        }
        if kind != file_type::LINK || !question.follow {
            return ino;
        }
        links += 1;
        if links > LOOP_MAX {
            return -errno::LOOP;
        }
        bytes = size_of_link(ino);
        linked += bytes;
        if bytes == 0 || linked > MOST_LINK_TEXT {
            return NOT_HERE;
        }
        link_text(ino, bytes, at);
        start = if byte(at) == SLASH {
            store::ROOT_INO
        } else {
            parent
        };
    }
}
/// A file that is there already, when this Worker remembers its path, or 0. Not a directory, which `O_CREAT` does not open.
#[inline(always)]
fn found_before(question: Question) -> i32 {
    let entry = question.entry();
    let ino = question.recall(entry);
    let is_there = ino > 0
        && is_current(entry, ino)
        && type_of(get(inode_row(ino) + inode::MODE)) != file_type::DIR;
    if is_there { ino } else { 0 }
}
/// The directory that a path without its last name leads to. Whoever asks may search it.
#[inline(always)]
fn parent_of(area: Area, who: Who, start: i32, at: At, name: At) -> i32 {
    let parent = if name == at {
        start
    } else if name == at + 1 {
        store::ROOT_INO
    } else {
        // Without the slash before the name, which the walk puts there again.
        walk_locked(area, who.uid, who.gid, start, name - at - 1, true)
    };
    if parent < 0 {
        return parent;
    }
    let row = inode_row(parent);
    let mode = get(row + inode::MODE);
    if type_of(mode) != file_type::DIR {
        return -errno::NOTDIR;
    }
    if who.may(row, mode, may::SEARCH) {
        parent
    } else {
        -errno::ACCES
    }
}
#[inline(always)]
fn without_slashes(at: At, mut end: At) -> At {
    while end > at + 1 && byte(end - 1) == SLASH {
        end -= 1;
    }
    end
}
/// Where the last name before `end` begins.
#[inline(always)]
fn last_name(at: At, end: At) -> At {
    let mut from = end;
    while from > at && byte(from - 1) != SLASH {
        from -= 1;
    }
    from
}

// Rows and descriptors

/// Where to look first for a free row. Only a hint, so it changes without a note in the list.
pub const FILE_HINT: At = global::FILE_HINT;
/// A free row for an open file, or -1. The last ones are for the page, and TypeScript gives those out.
#[inline(always)]
pub fn free_row(me: Caller) -> i32 {
    let end = if get(me.process + proc::IS_PAGE) == 0 {
        kernel::MAX_FILES - kept_rows::FILES
    } else {
        kernel::MAX_FILES
    };
    let first = get(FILE_HINT);
    let mut row = first;
    while row < end {
        if get(file_row(row) + file::KIND) == file_kind::FREE {
            return row;
        }
        row += 1;
    }
    row = 0;
    while row < first && row < end {
        if get(file_row(row) + file::KIND) == file_kind::FREE {
            return row;
        }
        row += 1;
    }
    -1
}
#[inline(always)]
pub fn fd_limit(me: Caller) -> i32 {
    let limit = get(me.process + proc::FILE_LIMIT);
    if limit == 0 {
        kernel::MAX_FDS
    } else {
        limit.min(kernel::MAX_FDS)
    }
}
/// The first free descriptor from `from` on, or -1.
#[inline(always)]
pub fn free_descriptor(me: Caller, from: i32) -> i32 {
    let limit = fd_limit(me);
    let mut fd = from;
    while fd < limit {
        if get(me.process + proc::FDS + fd as u32 * FD_BYTES) == 0 {
            return fd;
        }
        fd += 1;
    }
    -1
}

/// `exact` puts the copy at `target`, and otherwise that is where the search for a free descriptor begins.
#[inline(always)]
pub fn dup(me: Caller, fd: i32, target: i32, exact: bool, cloexec: bool) -> i32 {
    let Some(mut change) = Change::begin(me.worker) else {
        return BUSY;
    };
    let answer = dup_locked(
        &mut change,
        me,
        fd,
        target,
        exact,
        if cloexec { kernel::FD_CLOEXEC } else { 0 },
    );
    if answer < 0 {
        change.give_up();
    } else {
        change.finish();
    }
    answer
}
#[inline(always)]
fn dup_locked(
    change: &mut Change,
    me: Caller,
    fd: i32,
    target: i32,
    exact: bool,
    flags: i32,
) -> i32 {
    let word = me.descriptor(fd);
    if word == 0 || target < 0 || target >= fd_limit(me) {
        return NOT_HERE;
    }
    let description = word & kernel::FD_FILE;
    let references = file_row(description - 1) + file::REFS;
    let place = if exact {
        target
    } else {
        free_descriptor(me, target)
    };
    if place < 0 || place == fd {
        return NOT_HERE;
    }
    let old = me.descriptor(place);
    let dropped = if old == 0 {
        Dropped::NOTHING
    } else {
        Dropped::of(old)
    };
    if dropped.is_not_here {
        return NOT_HERE;
    }
    let descriptor = me.process + proc::FDS + place as u32 * FD_BYTES;
    let high = me.process + proc::FD_HIGH;
    change.note(references);
    change.note(descriptor);
    change.note(high);
    dropped.note(&mut change.notes);
    change.mark();
    // Both may be the same file.
    put(references, get(references) + 1);
    dropped.go();
    put(descriptor, description | flags);
    if place >= get(high) {
        put(high, place + 1);
    }
    place
}

#[inline(always)]
pub fn close(me: Caller, fd: i32) -> i32 {
    let Some(mut change) = Change::begin(me.worker) else {
        return BUSY;
    };
    let word = me.descriptor(fd);
    let dropped = if word == 0 {
        Dropped::NOTHING
    } else {
        Dropped::of(word)
    };
    if word == 0 || dropped.is_not_here {
        change.give_up();
        return if word == 0 {
            -kernel_errno::BADF
        } else {
            NOT_HERE
        };
    }
    let descriptor = me.process + proc::FDS + fd as u32 * FD_BYTES;
    change.note(descriptor);
    dropped.note(&mut change.notes);
    change.mark();
    put(descriptor, 0);
    dropped.go();
    change.finish();
    0
}
/// One reference less to an open file.
#[derive(Clone, Copy)]
pub struct Dropped {
    /// The last one of a pipe or a terminal may have to wake others, a lock on the file may let others in, an unlinked file has
    /// pages to free, and one without a name in memory goes back to the disk Worker: all that is for TypeScript.
    pub is_not_here: bool,
    /// Its row, or 0 for none.
    row: At,
    description: i32,
    /// The handle behind it and its inode, when this is the last reference.
    number: i32,
    handle: At,
    inode: At,
}
impl Dropped {
    const NOTHING: Dropped = Dropped {
        is_not_here: false,
        row: 0,
        description: 0,
        number: 0,
        handle: 0,
        inode: 0,
    };
    const NOT_HERE: Dropped = Dropped {
        is_not_here: true,
        ..Dropped::NOTHING
    };
    /// `word` is the descriptor's.
    #[inline(always)]
    pub fn of(word: i32) -> Dropped {
        // Any descriptor that closes gives up all locks that its process has on the file.
        if get(global::LOCKS) != 0 {
            return Dropped::NOT_HERE;
        }
        let description = (word & kernel::FD_FILE) - 1;
        let row = file_row(description);
        if get(row + file::REFS) > 1 {
            return Dropped {
                row,
                ..Dropped::NOTHING
            };
        }
        if !is_stored(get(row + file::KIND)) || get(row + file::WATCHES) != 0 || is_watched() {
            return Dropped::NOT_HERE;
        }
        let number = get(row + file::OBJECT);
        let from = handle_row(number);
        let ino = get(from + handle::INODE);
        // A file of `/proc` has no inode to count in.
        if ino >= store::COMPUTED || get(from + handle::FLOCK) != 0 {
            return Dropped::NOT_HERE;
        }
        let opened = inode_row(ino);
        let is_not_here = get(opened + inode::OPENS) == 1 && is_leaving(opened);
        Dropped {
            is_not_here,
            row,
            description,
            number,
            handle: from,
            inode: opened,
        }
    }
    #[inline(always)]
    pub fn note(self, notes: &mut Notes) {
        if self.row == 0 {
            return;
        }
        notes.note(self.row + file::REFS);
        if self.handle != 0 {
            notes.note(self.row + file::KIND);
            notes.note(self.handle + handle::INODE);
            notes.note(free_handles());
            notes.note(self.inode + inode::OPENS);
        }
    }
    #[inline(always)]
    pub fn go(self) {
        if self.row == 0 {
            return;
        }
        put(self.row + file::REFS, get(self.row + file::REFS) - 1);
        if self.handle != 0 {
            put(self.row + file::KIND, file_kind::FREE);
            free_handle(self.handle, self.number);
            put(
                self.inode + inode::OPENS,
                get(self.inode + inode::OPENS) - 1,
            );
            put(FILE_HINT, self.description);
        }
    }
}

/// Whether an inode goes with its last open file: it is unlinked, or its names have left memory and the disk Worker takes it back.
#[inline(always)]
pub fn is_leaving(opened: At) -> bool {
    get(opened + inode::NLINK) == 0
        || (get(opened + inode::NAMED) == 0 && get(opened + inode::MODE) >> 16 != file_type::DIR)
}
