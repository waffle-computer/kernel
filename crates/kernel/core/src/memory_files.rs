//! A memfd is a regular unlinked inode. Only its seals and the name shown in /proc
//! need a memory object. All open descriptions, including reopens, share that row.
use crate::calls::{Caller, begin};
use crate::create::{Maker, NewInode};
use crate::entries::{free_pieces, pieces, put_pieces};
use crate::files::{free_descriptor, free_file, open_known};
use crate::inodes::{Times, no_room};
use crate::path::Who;
use crate::room::with_room;
use crate::shares::{count_rows, may_have};
use abi::layout::{Errno, FileType, MemoryObjectKind, access, mode_flag, open_flag, store};
use abi::layout::{memfd::*, region};
use abi::{Answer, Refusal};
use ground::bytes::Bytes;
use ground::edit::Edit;
use ground::free::{Fresh, Table, has_free};
use ground::host;
use ground::ids::{EntryId, Fd, InodeId, MemoryObjectId, Node};
use ground::lock::Quiet;
use ground::tables::files::FileFlags;
use ground::tables::memory_objects::MemoryObject;
use ground::tables::store::Inode;
use ground::text::Text;

mod allocate;
mod rollback;
pub mod seals;
mod space;

/// A file that grows under a mapping charges pages by the same rules.
pub(crate) use space::Space;

/// No mount point or per-mount limit. Pages count against the shared tmpfs limit.
pub const ANONYMOUS: i32 = store::MAX_VOLUMES;
const KNOWN: u32 = CLOEXEC | ALLOW_SEALING | HUGETLB | NOEXEC_SEAL | EXEC;

#[inline(always)]
pub fn object(quiet: Quiet, inode: InodeId) -> Option<&'static MemoryObject> {
    object_id(quiet, inode).map(Table::row)
}

#[inline(always)]
pub fn object_id(_: Quiet, inode: InodeId) -> Option<MemoryObjectId> {
    let mode = inode.row().mode().get();
    if !mode.has(mode_flag::MEMORY_OBJECT) || !mode.is(FileType::File) {
        return None;
    }
    find_object(inode)
}

/// Only marked files pay for this search.
#[inline(never)]
fn find_object(inode: InodeId) -> Option<MemoryObjectId> {
    for id in MemoryObjectId::first(MemoryObjectId::MOST) {
        let row = id.row();
        if row.kind().is(MemoryObjectKind::File) && row.file().is(Some(inode)) {
            return Some(id);
        }
    }
    None
}

#[unsafe(no_mangle)]
pub extern "C" fn memfd_create(caller: u32, bytes: u32, flags: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let ms = host::now(&outside);
    if flags & !KNOWN != 0
        || flags & (EXEC | NOEXEC_SEAL) == EXEC | NOEXEC_SEAL
        || bytes > region::MEMFD_NAME_MAX as u32
    {
        return Refusal::from(Errno::EINVAL).into();
    }
    if flags & HUGETLB != 0 {
        return Refusal::from(Errno::ENOSYS).into();
    }
    let text = me.area().stage().part(0, bytes + 1);
    if (0..bytes).any(|at| text.byte(at) == 0) {
        return Refusal::from(Errno::EINVAL).into();
    }
    text.put_byte(bytes, 0);
    with_room::<false, _, _>(&mut outside, me.worker, |edit| {
        create(edit, me, text, flags, ms)
    })
    .into()
}

#[inline(always)]
fn create(edit: Edit, me: Caller, text: &Bytes, flags: u32, ms: f64) -> Result<Fd, Refusal> {
    let quiet = edit.quiet();
    let fd = free_descriptor(quiet, me, 0).ok_or(Errno::EMFILE)?;
    let file = free_file(quiet, me).ok_or(Errno::ENFILE)?;
    let object = MemoryObjectId::first(MemoryObjectId::MOST)
        .find_map(|id| Fresh::of(quiet, id))
        .ok_or(Errno::ENFILE)?;
    let count = pieces(text.len());
    if !may_have::<EntryId>(ANONYMOUS, count, 0) {
        return Err(Errno::ENOSPC.into());
    }
    if !has_free::<EntryId>(quiet, count) {
        return Err(no_room(edit, ANONYMOUS, 0));
    }
    let new = NewInode::plan(edit, ANONYMOUS)?;
    let no_exec = flags & NOEXEC_SEAL != 0;
    let permissions = if no_exec { 0o666 } else { 0o777 };
    let maker = Maker {
        kind: FileType::File,
        who: Who::of(me.process),
        permissions: permissions | mode_flag::MEMORY_OBJECT as u32,
        aux: 0,
        ms,
    };
    edit.open(new.id());
    let inode = new.make(edit, maker, InodeId::ROOT, Times::take(quiet, ms));
    edit.fill(inode.field(Inode::links), 0);
    let seals = match (no_exec, flags & ALLOW_SEALING != 0) {
        (true, _) => seals::EXEC,
        (false, true) => 0,
        (false, false) => seals::SEAL,
    };
    edit.set(object.id().row().kind(), MemoryObjectKind::File);
    edit.fill(object.field(MemoryObject::file), Some(inode.id()));
    edit.fill(object.field(MemoryObject::seals), seals);
    edit.fill(object.field(MemoryObject::parts), None);
    edit.fill(object.field(MemoryObject::writers), 0);
    edit.fill(object.field(MemoryObject::waiters), 0);
    edit.fill(object.field(MemoryObject::turns), 0);
    put_pieces(edit, object.field(MemoryObject::name), text);
    count_rows::<EntryId>(edit, ANONYMOUS, count as i32);
    let rights = FileFlags::new(0, access::READ | access::WRITE, false);
    open_known(
        edit,
        me.process,
        fd,
        file,
        Node::Stored(inode.id()),
        open_flag::READ | open_flag::WRITE,
        rights,
        flags & CLOEXEC != 0,
    )?;
    Ok(fd)
}

/// Called in the same transaction that finally gives back the inode.
#[inline(always)]
pub fn forget(edit: Edit, inode: InodeId) {
    let Some(row) = object(edit.quiet(), inode) else {
        return;
    };
    free_pieces(edit, inode.row().volume().get(), row.name().get());
    edit.set(row.kind(), MemoryObjectKind::Free);
}

#[inline(never)]
pub fn say_name(quiet: Quiet, inode: InodeId, text: Text) -> bool {
    let Some(first) = object(quiet, inode).and_then(|row| row.name().get()) else {
        return false;
    };
    ground::say!(text, "/memfd:");
    let mut next = Some(first);
    for _ in 0..pieces(region::MEMFD_NAME_MAX as u32 + 1) {
        let Some(id) = next else { break };
        let piece = id.piece();
        let bytes = piece.bytes();
        let end = (0..bytes.len())
            .find(|&at| bytes.byte(at) == 0)
            .unwrap_or(bytes.len());
        text.copy(bytes.part(0, end));
        if end < bytes.len() {
            break;
        }
        next = piece.next().get();
    }
    ground::say!(text, " (deleted)");
    true
}
