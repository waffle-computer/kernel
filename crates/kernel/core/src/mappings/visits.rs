//! Positioned visits on a privately held descriptor. For an ordinary page
//! capture the bytes here. A mapped view is valid only on the second lookup,
//! while the caller owns Busy and still has the same local buffer.
use super::access;
use crate::calls::{Caller, begin};
use crate::memory_files::seals;
use crate::needs::Need;
use crate::pages::{Halt, page_index, page_offset};
use crate::reads::Reader;
use abi::layout::{Errno, FileKind};
use abi::mappings::Visit;
use abi::{Answer, Refusal, Small};
use ground::ids::{InodeId, MemoryObjectId};
use ground::lock::{self, Quiet};
use ground::tables::area::STAGE_BYTES;
use ground::tables::store::PAGE_BYTES;
use ground::word::Named;

const SLOT: u32 = size_of::<u64>() as u32;
const DATA: u32 = 3 * SLOT;
const _: () = assert!(DATA + PAGE_BYTES <= STAGE_BYTES);
const _: Visit = mapping_visit;

struct VisitPart(Option<MemoryObjectId>);
impl Small for VisitPart {
    #[inline(always)]
    fn small(self) -> u32 {
        self.0.map_or(0, |id| id.word() as u32)
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn mapping_visit(
    caller: u32,
    fd: i32,
    offset: i64,
    length: u32,
    write: bool,
) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let quiet = locked.quiet();
        let pos = u64::try_from(offset).map_err(|_| Errno::EINVAL)?;
        let file = me.descriptor(fd).ok_or(Errno::EBADF)?.file();
        let flags = file.row().flags().get();
        let allowed = if write {
            flags.may_write()
        } else {
            flags.may_read()
        };
        if !allowed {
            return Err(Refusal::from(Errno::EBADF));
        }
        let kind = file.row().kind().get();
        let is_image = kind == Some(FileKind::Image);
        if !is_image && kind != Some(FileKind::Regular) {
            return Err(Errno::EINVAL.into());
        }
        let reader = Reader::checked(quiet, file)?;
        if !reader.is_file() {
            return Err(Errno::EINVAL.into());
        }
        // Who opened it in the system image keeps that kind until their next read. The file's own row says where its bytes are.
        if is_image && !reader.inode.row().aux().is(0) {
            return Err(Errno::EINVAL.into());
        }
        if write {
            seals::allow_write(quiet, reader.inode, pos as f64 + f64::from(length))?;
        }
        visit(quiet, me, reader, pos, length, write)
    })
    .into()
}

#[inline(always)]
fn visit(
    quiet: Quiet,
    me: Caller,
    reader: Reader,
    pos: u64,
    length: u32,
    write: bool,
) -> Result<VisitPart, Refusal> {
    let eof = reader.inode.row().size().get() as u64;
    let count = eof.saturating_sub(pos).min(u64::from(length)) as u32;
    let stage = me.area().stage();
    stage.put_long(2 * SLOT, eof);
    stage.put_long(SLOT, 0);
    stage.put_long(0, 0);
    if count == 0 {
        return Ok(VisitPart(None));
    }
    if let Some(range) = access::first(quiet, reader.inode, pos, pos + 1)? {
        if range.held(quiet, me)? {
            stage.put_long(SLOT, pos - range.start);
            stage.put_long(0, u64::from(count).min(range.end - pos));
        }
        return Ok(VisitPart(Some(range.id)));
    }
    let from = pos as f64;
    let offset = page_offset(from, page_index(from));
    let count = count.min(PAGE_BYTES - offset);
    if !write {
        reader
            .copy(stage.part(DATA, count), from, count)
            .map_err(|halt| missing(me, reader.inode, halt))?;
    }
    stage.put_long(0, u64::from(count));
    Ok(VisitPart(None))
}

#[inline(always)]
fn missing(me: Caller, inode: InodeId, halt: Halt) -> Refusal {
    match halt {
        Halt::Cold(index) => Need::Page(inode, index).note(me.area()),
        Halt::Refused(refusal) => refusal,
        Halt::Torn => Refusal::Busy,
    }
}
