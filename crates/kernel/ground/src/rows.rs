//! Where the rows of the tables are. A number may come from a word that somebody else is changing, so each is cut to the size of
//! its table: a wrong one leads to a wrong row, and never out of the tables.
use crate::at;
use crate::layout::{block, dentry, file, handle, head, inode, kernel, page, pipe, proc, terminal, worker};
use crate::table::*;

const WORD: u32 = 4;
const PROCS: At = kernel::PROC_BASE as u32 * WORD;
const FILES: At = kernel::FILE_BASE as u32 * WORD;
const PIPES: At = kernel::PIPE_BASE as u32 * WORD;
const BLOCKS: At = kernel::BLOCK_BASE as u32 * WORD;
const WORKERS: At = kernel::WORKER_BASE as u32 * WORD;
const TERMINALS: At = kernel::TERMINAL_BASE as u32 * WORD;
