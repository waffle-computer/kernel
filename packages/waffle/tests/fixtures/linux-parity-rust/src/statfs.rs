//! `libc-statfs-parity.c`: filesystem and system information.

use crate::sys::{check, flag, outcome};
use libc::c_int;
use std::ffi::CStr;

// Linux's <linux/magic.h> values, which Waffle's own filesystems report.
const PROC_SUPER_MAGIC: u64 = 0x9fa0;
const DEVPTS_SUPER_MAGIC: u64 = 0x1cd1;
const PIPEFS_MAGIC: u64 = 0x5049_5045;
const SOCKFS_MAGIC: u64 = 0x534f_434b;
const ANON_INODE_FS_MAGIC: u64 = 0x0904_1934;
const UPTIME_SLACK: f64 = 2.0;

// glibc and Waffle's libc both define these, but the Rust libc crate declares them for no Linux
// target.
unsafe extern "C" {
    fn get_nprocs() -> c_int;
    fn get_nprocs_conf() -> c_int;
}
const ENTROPY_MAX: usize = 256;
const RANDOM_BYTES: usize = 32;

fn statfs_of(path: &CStr) -> libc::statfs {
    unsafe {
        let mut info: libc::statfs = core::mem::zeroed();
        check(
            libc::statfs(path.as_ptr(), &mut info) == 0,
            path.to_str().unwrap(),
        );
        info
    }
}

fn type_of_path(path: &CStr, magic: u64) -> i32 {
    flag(statfs_of(path).f_type as u64 == magic)
}

fn type_of_fd(fd: c_int, magic: u64) -> i32 {
    unsafe {
        let mut info: libc::statfs = core::mem::zeroed();
        check(libc::fstatfs(fd, &mut info) == 0, "fstatfs");
        flag(info.f_type as u64 == magic)
    }
}

fn check_types() {
    println!(
        "statfs: proc={} devpts={}",
        type_of_path(c"/proc", PROC_SUPER_MAGIC),
        type_of_path(c"/dev/pts", DEVPTS_SUPER_MAGIC)
    );
    unsafe {
        let (mut pipes, mut sockets) = ([0 as c_int; 2], [0 as c_int; 2]);
        check(libc::pipe(pipes.as_mut_ptr()) == 0, "pipe");
        let kind = libc::SOCK_STREAM | libc::SOCK_CLOEXEC;
        check(
            libc::socketpair(libc::AF_UNIX, kind, 0, sockets.as_mut_ptr()) == 0,
            "socketpair",
        );
        let event = libc::eventfd(0, libc::EFD_CLOEXEC);
        check(event >= 0, "eventfd");
        println!(
            "fstatfs: pipe={} socket={} eventfd={}",
            type_of_fd(pipes[0], PIPEFS_MAGIC),
            type_of_fd(sockets[0], SOCKFS_MAGIC),
            type_of_fd(event, ANON_INODE_FS_MAGIC)
        );
        for fd in [event, sockets[0], sockets[1], pipes[0], pipes[1]] {
            check(libc::close(fd) == 0, "close");
        }

        let by_path = statfs_of(c"/proc");
        let fd = libc::open(
            c"/proc".as_ptr(),
            libc::O_PATH | libc::O_DIRECTORY | libc::O_CLOEXEC,
        );
        let mut by_fd: libc::statfs = core::mem::zeroed();
        check(fd >= 0 && libc::fstatfs(fd, &mut by_fd) == 0, "path-only");
        println!(
            "fstatfs path-only: same-type={} same-bsize={}",
            flag(by_fd.f_type == by_path.f_type),
            flag(by_fd.f_bsize == by_path.f_bsize)
        );
        check(libc::close(fd) == 0, "close path-only");

        let mut ignored: libc::statfs = core::mem::zeroed();
        let missing = outcome(libc::statfs(c"/proc/missing-entry".as_ptr(), &mut ignored));
        let closed = outcome(libc::fstatfs(-1, &mut ignored));
        println!("statfs errors: missing={missing} bad-fd={closed}");

        let mut vfs: libc::statvfs = core::mem::zeroed();
        check(libc::statvfs(c"/proc".as_ptr(), &mut vfs) == 0, "statvfs");
        println!(
            "statvfs: bsize={} namemax={}",
            flag(vfs.f_bsize > 0),
            flag(vfs.f_namemax > 0)
        );
    }
}

fn proc_uptime() -> f64 {
    let text = std::fs::read_to_string("/proc/uptime")
        .unwrap_or_else(|_| crate::sys::fail("read /proc/uptime"));
    text.split_whitespace()
        .next()
        .and_then(|field| field.parse().ok())
        .unwrap_or(-1.0)
}

fn check_sysinfo() {
    let before = proc_uptime();
    let info = unsafe {
        let mut info: libc::sysinfo = core::mem::zeroed();
        check(libc::sysinfo(&mut info) == 0, "sysinfo");
        info
    };
    let after = proc_uptime();
    let uptime = info.uptime as f64;
    println!(
        "sysinfo: procs={} mem_unit={} ram={} free<=total={} uptime={}",
        flag(info.procs > 0),
        flag(info.mem_unit >= 1),
        flag(info.totalram > 0),
        flag(info.freeram <= info.totalram),
        flag(uptime >= before - UPTIME_SLACK && uptime <= after + UPTIME_SLACK)
    );
    let (online, configured) = unsafe { (get_nprocs(), get_nprocs_conf()) };
    println!(
        "nprocs: online={} configured>=online={}",
        flag(online >= 1),
        flag(configured >= online)
    );
}

fn random(buffer: &mut [u8], flags: libc::c_uint) -> isize {
    unsafe { libc::getrandom(buffer.as_mut_ptr().cast(), buffer.len(), flags) }
}

fn check_random() {
    let (mut first, mut second) = ([0u8; RANDOM_BYTES], [0u8; RANDOM_BYTES]);
    let full = RANDOM_BYTES as isize;
    let default = random(&mut first, 0) == full;
    let nonblock = random(&mut second, libc::GRND_NONBLOCK) == full;
    let insecure = random(&mut second, libc::GRND_INSECURE) == full;
    let empty = unsafe { libc::getrandom(core::ptr::null_mut(), 0, 0) } == 0;
    println!(
        "getrandom: default={} nonblock={} insecure={} empty={}",
        flag(default),
        flag(nonblock),
        flag(insecure),
        flag(empty)
    );
    println!("getrandom differs={}", flag(first != second));
    println!(
        "getrandom errors: unknown-flag={}",
        outcome(random(&mut first, 0x80) as i64)
    );
    let mut entropy = [0u8; ENTROPY_MAX + 1];
    let full = outcome(unsafe { libc::getentropy(entropy.as_mut_ptr().cast(), ENTROPY_MAX) });
    let over = outcome(unsafe { libc::getentropy(entropy.as_mut_ptr().cast(), ENTROPY_MAX + 1) });
    println!("getentropy: 256={full} 257={over}");
}

// The native oracle never mounts as root, where it would change its host.
fn check_mount() {
    let target = c"statfs-target";
    unsafe {
        check(libc::mkdir(target.as_ptr(), 0o755) == 0, "mkdir target");
        if cfg!(target_os = "linux") && libc::geteuid() == 0 {
            check(libc::rmdir(target.as_ptr()) == 0, "remove target");
            println!("mount: EPERM umount: EPERM umount2: EPERM");
            return;
        }
        let mounted = outcome(libc::mount(
            c"none".as_ptr(),
            target.as_ptr(),
            c"tmpfs".as_ptr(),
            libc::MS_NOSUID,
            core::ptr::null(),
        ));
        let unmounted = outcome(libc::umount(target.as_ptr()));
        let detached = outcome(libc::umount2(target.as_ptr(), libc::MNT_DETACH));
        println!("mount: {mounted} umount: {unmounted} umount2: {detached}");
        check(libc::rmdir(target.as_ptr()) == 0, "remove target");
    }
}

pub fn run() {
    check_types();
    check_sysinfo();
    check_random();
    check_mount();
}
