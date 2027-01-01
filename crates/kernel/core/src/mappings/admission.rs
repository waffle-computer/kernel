//! Both halves resolve the descriptor or the old address under the lock.
//! Only the second half acquires ownership. A stale sizing answer can never
//! authorize a write or move the end of a guest allocation.
use super::ranges::{self, Range, Space, Window};
use super::{gate, part_of, parts, protection, turns};
use crate::asks;
use crate::calls::{Caller, begin};
use crate::memory_files::{object_id, seals};
use abi::layout::{Errno, FileKind, Wants};
use abi::mappings::{
    Begin, Operation, PIECE, flags,
    protection::{PROT_READ, PROT_WRITE},
    result,
};
use abi::{Answer, Numbered, Refusal, Small};
use core::num::NonZeroU32;
use ground::edit::{Edit, edit};
use ground::free::Table;
use ground::ids::{InodeId, MemoryId, MemoryMapId, MemoryObjectId, Node};
use ground::lock::Quiet;
use ground::word::Named;

struct Request {
    op: Operation,
    fd: i32,
    offset: i64,
    length: u32,
    prot: u32,
    old: u32,
    old_length: u32,
}

struct Source {
    inode: InodeId,
    file: Option<MemoryObjectId>,
    previous: Option<MemoryMapId>,
    request: Range,
    may_write: bool,
}

impl Request {
    #[inline(always)]
    fn source(&self, quiet: Quiet, me: Caller, memory: MemoryId) -> Result<Source, Refusal> {
        if matches!(self.op, Operation::Sync | Operation::Unmap) {
            if self.length != 0 || self.prot != 0 {
                return Err(Errno::EINVAL.into());
            }
        } else if self.prot == 0 || self.prot & !(PROT_READ | PROT_WRITE) != 0 {
            return Err(Errno::EINVAL.into());
        }
        if self.op == Operation::Map {
            return self.opened(quiet, me);
        }
        if self.fd != -1 || self.offset != 0 {
            return Err(Errno::EINVAL.into());
        }
        let first = ranges::previous(memory, self.old, self.old_length)?;
        let part = part_of(first).part();
        let file = part.of_file().get().ok_or(Errno::EIO)?;
        let inode = file.row().file().get().ok_or(Errno::EIO)?;
        let bits = first.row().flags().load();
        let may_write = bits & flags::MAY_WRITE != 0;
        let write = self.prot & PROT_WRITE != 0;
        if !may_write && write {
            return Err(Errno::EACCES.into());
        }
        if self.op == Operation::Remap && write != (bits & flags::WRITABLE != 0) {
            return Err(Errno::EINVAL.into());
        }
        if self.op == Operation::Protect && self.length != self.old_length {
            return Err(Errno::EINVAL.into());
        }
        let offset = i64::from(part.from().get()) * i64::from(PIECE)
            + i64::from(self.old - first.row().address().get());
        let length = if self.op == Operation::Remap {
            self.length
        } else {
            self.old_length
        };
        Ok(Source {
            inode,
            file: Some(file),
            previous: Some(first),
            request: Window::new(offset, length)?.in_store()?,
            may_write,
        })
    }

    #[inline(always)]
    fn opened(&self, quiet: Quiet, me: Caller) -> Result<Source, Refusal> {
        if self.old != 0 || self.old_length != 0 {
            return Err(Errno::EINVAL.into());
        }
        let window = Window::new(self.offset, self.length)?;
        let open = me.file(self.fd)?;
        // As on Linux, the rights come before the question whether anybody can map it.
        let access = open.flags().get();
        let write = self.prot & PROT_WRITE != 0;
        if !access.may_read() || write && !access.may_write() {
            return Err(Errno::EACCES.into());
        }
        match open.kind().get() {
            Some(FileKind::Regular | FileKind::Image) => {}
            // Its bytes are only on the computer. The C library can copy them for a reader.
            Some(FileKind::Folder) => return Err(Errno::ENOTSUP.into()),
            _ => return Err(Errno::ENODEV.into()),
        }
        let request = window.in_store()?;
        let Node::Stored(inode) = open.open_handle(quiet).open_node(quiet) else {
            return Err(Errno::ENODEV.into());
        };
        // Even a read-only home loads from store pages. A regular descriptor
        // can acquire a new lazy source between sizing and attachment.
        if !inode.row().source().is(None) {
            asks::contents(me.area(), inode, Wants::ToChange).unpack()?;
        }
        let file = object_id(quiet, inode);
        // A mapping never extends the file. GROW alone cannot block it.
        let allowed = seals::allow_write(quiet, inode, 0.0);
        if write {
            allowed?;
        }
        Ok(Source {
            inode,
            file,
            previous: None,
            request,
            may_write: access.may_write() && allowed.is_ok(),
        })
    }
}

struct Outcome(Option<MemoryMapId>);

impl Small for Outcome {
    #[inline(always)]
    fn small(self) -> u32 {
        self.0.map_or(0, |id| id.word() as u32)
    }
}

#[inline(always)]
fn admit(edit: Edit, me: Caller, request: Request, space: Space) -> Result<Outcome, Refusal> {
    let memory = me.process.memory().get().ok_or(Errno::ENOTSUP)?;
    turns::intact(edit.quiet(), memory)?;
    let source = request.source(edit.quiet(), me, memory)?;
    if request.op == Operation::Map {
        gate::pass(edit.quiet(), me.process, memory)?;
    }
    let range = source.request.cover(source.file);
    let bytes = range.bytes()?;
    let bias = (source.request.from - range.from) * PIECE;
    let existing = match (request.op, source.file) {
        (Operation::Map | Operation::Remap, Some(file)) => {
            ranges::matching(memory, file, range, source.may_write)
        }
        (Operation::Map | Operation::Remap, None) => None,
        (Operation::Protect | Operation::Sync | Operation::Unmap, _) => source.previous,
    };
    if existing.is_some_and(|id| id.row().flags().load() & flags::CHANGING != 0) {
        return Err(Errno::EAGAIN.into());
    }
    let stage = me.area().stage();
    stage.put_long(result::BYTES, bytes.into());
    stage.put_long(result::BIAS, bias.into());
    stage.put_long(result::RELEASED, 0);
    stage.put_long(result::PREVIOUS, 0);
    let immediate = matches!(request.op, Operation::Sync | Operation::Unmap);
    if immediate || space.capacity == 0 {
        if space.copy != 0 || space.twin != 0 || space.capacity != 0 {
            return Err(Errno::EINVAL.into());
        }
        stage.put_long(
            result::BASE,
            existing.map_or(0, |id| id.row().address().get().into()),
        );
        stage.put_long(
            result::SHADOW,
            existing.map_or(0, |id| id.row().twin().get().into()),
        );
        if immediate {
            protection::claim(*edit, existing.ok_or(Errno::EINVAL)?, None, false)?;
            return Ok(Outcome(existing));
        }
        return Ok(Outcome(None));
    }
    let write = request.prot & PROT_WRITE != 0;
    space.fits(memory, bytes, existing, write)?;
    stage.put_long(result::BASE, space.copy.into());
    stage.put_long(result::SHADOW, space.twin.into());
    if request.op == Operation::Remap && existing == source.previous {
        return Ok(Outcome(None));
    }
    let file = parts::file_for(edit, source.inode, source.file)?;
    if request.op == Operation::Remap {
        let old = source.previous.ok_or(Errno::EINVAL)?;
        protection::claim(*edit, old, None, false)?;
        stage.put_long(result::PREVIOUS, old.word() as u64);
    }
    let first = match existing {
        Some(id) => {
            let duplicate = request.op != Operation::Protect;
            let twin = NonZeroU32::new(space.twin).filter(|_| write);
            protection::claim(*edit, id, twin, duplicate)?;
            id
        }
        None => parts::attach(*edit, file, memory, range, space, source.may_write)?,
    };
    Ok(Outcome(Some(first)))
}

const _: Begin = mapping_begin;

#[unsafe(no_mangle)]
pub extern "C" fn mapping_begin(
    caller: u32,
    op: i32,
    fd: i32,
    offset: i64,
    length: u32,
    prot: u32,
    old: u32,
    old_length: u32,
    copy: u32,
    twin: u32,
    capacity: u32,
) -> Answer {
    let (me, mut outside) = begin(caller);
    edit(&mut outside, me.worker, move |edit| {
        let op = Operation::from_number(op).ok_or(Errno::EINVAL)?;
        let request = Request {
            op,
            fd,
            offset,
            length,
            prot,
            old,
            old_length,
        };
        admit(
            edit,
            me,
            request,
            Space {
                copy,
                twin,
                capacity,
            },
        )
    })
    .into()
}
