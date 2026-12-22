//! Open files: `open`, `dup` and `close`. Each is one change under the lock.
use crate::area::Area;
use crate::calls::{Caller, FD_BYTES, file_row, is_stored};
use crate::change::{Change, head};
use crate::create::*;
use crate::layout::{access, file, global, file_kind, file_type, handle, head as header, inode, kernel, kernel_errno, open_flag as flag, proc, store, store_errno as errno};
use crate::path::*;
use crate::stat::{Question, is_current};
use crate::table::*;

/// The device number of `/dev/tty`, which stands for the caller's own terminal.
const TERMINAL: i32 = 0x500;
const PERMISSIONS: i32 = 0o777;
const NEEDS_CLOCK: i32 = flag::CREAT | flag::TRUNC;
/// What a program passes, and what of it goes to the descriptor and to the file row.
const CLOEXEC: i32 = 64;
const FOR_STORE: i32 = flag::CREAT | flag::DIRECTORY | flag::EXCL | flag::TRUNC | flag::PATH;
const APPEND: i32 = 1;

#[derive(Clone, Copy)]
pub struct Wanted {
    /// Preview 1's, with the bits that Waffle's libc adds.
    pub flags: i32,
    pub access: i32,
    pub fd_flags: i32,
    pub mode: i32,
}
impl Wanted {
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
        let read = if self.access & access::READ != 0 { May::READ } else { 0 };
        read | if self.writes() || self.has(flag::TRUNC) { May::WRITE } else { 0 }
    }
    /// The store's flags, as its handle keeps them.
    #[inline(always)]
    fn for_store(self, follow: bool) -> i32 {
        let read = if self.access & access::READ != 0 { flag::READ } else { 0 };
        let write = if self.writes() { flag::WRITE } else { 0 };
        let append = if self.fd_flags & APPEND != 0 { flag::APPEND } else { 0 };
        self.flags & FOR_STORE | read | write | append | if follow { 0 } else { flag::NOFOLLOW }
    }
}

/// The new descriptor, or a negative answer.
#[inline(always)]
pub fn open(me: Caller, question: Question, wanted: Wanted) -> i32 {
    // The clock is JavaScript, so it is read before the lock is taken.
    let now = if wanted.flags & NEEDS_CLOCK != 0 { clock() } else { 0.0 };
    let Some(mut change) = Change::begin(me.worker) else {
        return NOT_HERE;
    };
    let answer = open_locked(&mut change, me, question, wanted, now);
    if answer < 0 {
        change.abandon();
    } else {
        change.finish();
    }
    answer
}
#[inline(always)]
fn open_locked(change: &mut Change, me: Caller, question: Question, wanted: Wanted, now: f64) -> i32 {
    let fd = free_descriptor(me, 0);
    if fd < 0 {
        return fd;
    }
    let description = free_row();
    if description < 0 || !has_handle() {
        return -errno::NFILE;
    }
    let mut made = false;
    let ino = if wanted.has(flag::CREAT) {
        let maker = Maker { who: question.who, mode: wanted.mode & !get(me.process + proc::UMASK) & PERMISSIONS, now };
        find_or_make(change, question, wanted, maker, &mut made)
    } else {
        find(question)
    };
    if ino < 0 {
        return ino;
    }
    let row = inode_row(ino);
    let mode = get(row + inode::MODE);
    let kind = type_of(mode);
    let only_name = wanted.has(flag::PATH);
    if kind == file_type::LINK && !only_name {
        return -errno::LOOP;
    }
    if kind != file_type::DIR && wanted.has(flag::DIRECTORY) {
        return -errno::NOTDIR;
    }
    if kind == file_type::DIR && (wanted.writes() || wanted.has(flag::TRUNC)) {
        return -errno::ISDIR;
    }
    // Whoever makes a file has it open as asked, whatever its mode says. `O_PATH` opens only the name.
    if !made && !only_name && !question.who.may(row, mode, wanted.permission()) {
        return -errno::ACCES;
    }
    let aux = if kind == file_type::DIR { 0 } else { get(row + inode::AUX) };
    // What needs the page map, the image's bytes or a terminal is for TypeScript.
    let empties = wanted.has(flag::TRUNC) && get_float(row + inode::SIZE) > 0.0;
    let own_terminal = kind == file_type::CHAR && aux == TERMINAL && !only_name;
    let changes_image = kind == file_type::FILE && aux > 0 && wanted.writes();
    if empties || own_terminal || changes_image {
        return NOT_HERE;
    }
    let number = take_handle(change);
    let to = store::HANDLES + number as u32 * handle::WORDS;
    // Nobody reads the rest of a row that is free, so an undo only has to make it free again.
    put(to + handle::FLAGS, wanted.for_store(question.follow));
    put(to + handle::OWNER, description + 1);
    put(to + handle::FLOCK, 0);
    put(to + handle::DIR_AT, 0);
    put_float(to + handle::POSITION, 0.0);
    change.set(to + handle::INODE, ino);
    change.add(row + inode::OPENS, 1);

    let to = file_row(description);
    let path_only = if only_name { kernel::FILE_PATH_ONLY } else { 0 };
    put(to + file::REFS, 1);
    put(to + file::FLAGS, wanted.fd_flags & kernel::FILE_FLAGS | wanted.access << kernel::FILE_ACCESS | path_only);
    put(to + file::OBJECT, number);
    put(to + file::AUX, aux);
    change.set(to + file::KIND, kind_of(kind, aux));
    let flags = if wanted.has(CLOEXEC) { kernel::FD_CLOEXEC } else { 0 };
    change.set(me.process + proc::FDS + fd as u32 * FD_BYTES, (description + 1) | flags);
    put(FILE_HINT, (description + 1) % kernel::MAX_FILES);
    fd
}
#[inline(always)]
fn kind_of(kind: i32, aux: i32) -> i32 {
    match kind {
        file_type::DIR => file_kind::DIRECTORY,
        file_type::CHAR => file_kind::DEVICE,
        _ if aux > 0 => file_kind::IMAGE,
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
    walk_locked(question.area, question.who.uid, question.who.gid, question.start, question.bytes, question.follow, 0) as i32
}
/// The inode or a negative answer, and the number of links so far above that.
#[inline(never)]
fn walk_locked(area: Area, uid: i32, gid: i32, start: i32, bytes: u32, follow: bool, links: u32) -> i64 {
    let walked = walk(area, Who { uid, gid }, start, area.path(), bytes, follow, links);
    (walked.links as i64) << 32 | walked.ino as u32 as i64
}

/// For `O_CREAT`. A link as the last name leads on to where the file is or shall be.
#[inline(always)]
fn find_or_make(change: &mut Change, question: Question, wanted: Wanted, maker: Maker, made: &mut bool) -> i32 {
    if wanted.has(flag::DIRECTORY) {
        return -errno::INVAL;
    }
    let Question { area, who, mut start, mut bytes, .. } = question;
    question.lay_out();
    let mut links = 0;
    loop {
        let at = area.path();
        let end = without_slashes(at, at + bytes);
        let from = last_name(at, end);
        let name_bytes = end - from;
        // The walk uses both path buffers, so the last name is kept apart.
        let name = area.name();
        copy(from, name, name_bytes.min(LONGEST_NAME));
        let parent = parent_of(area, who, start, at, from, &mut links);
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
            *made = true;
            return add_file(change, parent, name, maker);
        }
        if wanted.has(flag::EXCL) {
            return -errno::EXIST;
        }
        let ino = get(dentry_row(entry) + crate::layout::dentry::CHILD);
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
        let text = link_text(ino, at);
        if text < 0 {
            return NOT_HERE;
        }
        bytes = text as u32;
        start = if byte(at) == SLASH { store::ROOT_INO as i32 } else { parent };
    }
}
/// The directory that a path without its last name leads to. Whoever asks may search it.
#[inline(always)]
fn parent_of(area: Area, who: Who, start: i32, at: At, name: At, links: &mut u32) -> i32 {
    let parent = if name == at {
        start
    } else if name == at + 1 {
        store::ROOT_INO as i32
    } else {
        // Without the slash before the name, which the walk puts there again.
        let walked = walk_locked(area, who.uid, who.gid, start, name - at - 1, true, *links);
        *links = (walked >> 32) as u32;
        walked as i32
    };
    if parent < 0 {
        return parent;
    }
    let row = inode_row(parent);
    let mode = get(row + inode::MODE);
    if type_of(mode) != file_type::DIR {
        return -errno::NOTDIR;
    }
    if who.may(row, mode, May::SEARCH) { parent } else { -errno::ACCES }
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
const FILE_HINT: At = global::FILE_HINT;
/// A free row for an open file, or -1.
#[inline(always)]
fn free_row() -> i32 {
    let first = get(FILE_HINT);
    let mut row = first;
    while row < kernel::MAX_FILES {
        if get(file_row(row) + file::KIND) == file_kind::FREE {
            return row;
        }
        row += 1;
    }
    row = 0;
    while row < first {
        if get(file_row(row) + file::KIND) == file_kind::FREE {
            return row;
        }
        row += 1;
    }
    -1
}
#[inline(always)]
fn fd_limit(me: Caller) -> i32 {
    let limit = get(me.process + proc::FILE_LIMIT);
    if limit == 0 { kernel::MAX_FDS } else { limit.min(kernel::MAX_FDS) }
}
/// The first free descriptor from `from` on, or an errno.
#[inline(always)]
fn free_descriptor(me: Caller, from: i32) -> i32 {
    let limit = fd_limit(me);
    let mut fd = from;
    while fd < limit {
        if get(me.process + proc::FDS + fd as u32 * FD_BYTES) == 0 {
            return fd;
        }
        fd += 1;
    }
    -kernel_errno::MFILE
}

/// `exact` puts the copy at `target`, and otherwise that is where the search for a free descriptor begins.
#[inline(always)]
pub fn dup(me: Caller, fd: i32, target: i32, exact: bool, cloexec: bool) -> i32 {
    let Some(mut change) = Change::begin(me.worker) else {
        return NOT_HERE;
    };
    let answer = dup_locked(&mut change, me, fd, target, exact, if cloexec { kernel::FD_CLOEXEC } else { 0 });
    if answer < 0 {
        change.abandon();
    } else {
        change.finish();
    }
    answer
}
#[inline(always)]
fn dup_locked(change: &mut Change, me: Caller, fd: i32, target: i32, exact: bool, flags: i32) -> i32 {
    let word = me.descriptor(fd);
    if word == 0 {
        return -kernel_errno::BADF;
    }
    let description = (word & kernel::FD_FILE) - 1;
    if target < 0 || target >= fd_limit(me) {
        return if exact { -kernel_errno::BADF } else { -kernel_errno::INVAL };
    }
    if !exact {
        let free = free_descriptor(me, target);
        if free >= 0 {
            change.set(me.process + proc::FDS + free as u32 * FD_BYTES, (description + 1) | flags);
            change.add(file_row(description) + file::REFS, 1);
        }
        return free;
    }
    if target == fd {
        return -kernel_errno::INVAL;
    }
    change.add(file_row(description) + file::REFS, 1);
    let old = me.descriptor(target);
    if old != 0 {
        let answer = drop_file(change, (old & kernel::FD_FILE) - 1);
        if answer != 0 {
            return answer;
        }
    }
    change.set(me.process + proc::FDS + target as u32 * FD_BYTES, (description + 1) | flags);
    target
}

#[inline(always)]
pub fn close(me: Caller, fd: i32) -> i32 {
    let Some(mut change) = Change::begin(me.worker) else {
        return NOT_HERE;
    };
    let word = me.descriptor(fd);
    if word == 0 {
        change.abandon();
        return -kernel_errno::BADF;
    }
    change.set(me.process + proc::FDS + fd as u32 * FD_BYTES, 0);
    let answer = drop_file(&mut change, (word & kernel::FD_FILE) - 1);
    if answer < 0 {
        change.abandon();
    } else {
        change.finish();
    }
    answer
}
/// One reference less. The last one of a pipe or a terminal may have to wake others, a lock on the file may let others in,
/// and an unlinked file has pages to free: all that is for TypeScript.
#[inline(always)]
fn drop_file(change: &mut Change, description: i32) -> i32 {
    let row = file_row(description);
    let references = get(row + file::REFS) - 1;
    if references > 0 {
        change.set(row + file::REFS, references);
        return 0;
    }
    if !is_stored(get(row + file::KIND)) {
        return NOT_HERE;
    }
    let number = get(row + file::OBJECT);
    let from = store::HANDLES + (number as u32 & (store::MAX_HANDLES - 1)) * handle::WORDS;
    let ino = get(from + handle::INODE);
    let opened = inode_row(ino);
    let is_last_of_unlinked = get(opened + inode::NLINK) == 0 && get(opened + inode::OPENS) == 1;
    if get(from + handle::FLOCK) != 0 || is_last_of_unlinked {
        return NOT_HERE;
    }
    change.set(row + file::REFS, 0);
    change.set(row + file::KIND, file_kind::FREE);
    free_handle(change, number);
    change.add(opened + inode::OPENS, -1);
    put(FILE_HINT, description);
    0
}

fn clock() -> f64 {
    #[link(wasm_import_module = "host")]
    unsafe extern "C" {
        /// Milliseconds since the epoch, as the tables have them.
        fn now() -> f64;
    }
    unsafe { now() }
}
const _: () = assert!(header::LOCK != 0 && head(0) == store::START);
