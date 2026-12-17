//! `libc-resource-limits.c`: RLIMIT_NOFILE's effect on new descriptors, refused changes, and
//! inheritance across spawn and exec.

use crate::sys::{check, cstr, errno, error_name};
use libc::{RLIM_INFINITY, STDIN_FILENO, STDOUT_FILENO, c_char, c_int, pid_t, rlimit};
use std::ffi::{CStr, CString};
use std::mem::MaybeUninit;
use std::os::unix::ffi::OsStringExt;
use std::ptr;

const MODE: &CStr = c"limits";
const SOFT_FILES: c_int = 8;
const HARD_FILES: c_int = 16;
const PAST_SOFT: c_int = 9;
const LOW_FILES: c_int = 5;
const PAST_HARD: c_int = HARD_FILES + 4;
const MISSING_PID: pid_t = 0x3fff_ffff;
/// One past the last resource. Its type differs between C libraries.
const UNKNOWN_RESOURCE: u8 = 16;

const REDIRECTED: &CStr = c"redirected";
const SPAWNED: &CStr = c"spawned";
const EXECED: &CStr = c"execed";

// The Rust libc crate declares environ for no Linux target.
unsafe extern "C" {
    static environ: *const *mut c_char;
}

/// The one file action a redirected child starts with.
enum Redirect {
    Duplicate { source: c_int, target: c_int },
    OpenNull { target: c_int },
}

fn files(soft: c_int, hard: c_int) -> rlimit {
    rlimit {
        rlim_cur: soft as _,
        rlim_max: hard as _,
    }
}

fn set_files(limit: &rlimit) -> c_int {
    unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, limit) }
}

fn say_limit(label: &str, limit: &rlimit) {
    println!("{label}={}/{}", limit.rlim_cur, limit.rlim_max);
}

fn report_files(label: &str) {
    let mut limit = files(0, 0);
    check(
        unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } == 0,
        "get RLIMIT_NOFILE",
    );
    say_limit(&format!("{label} nofile"), &limit);
}

// Prints a call's result and errno, read before anything else can change it.
fn outcome(label: &str, result: c_int) {
    let error = if result < 0 { errno() } else { 0 };
    println!("{label}: {result} {}", error_name(error));
}

fn refused_changes() {
    outcome("raise hard", set_files(&files(HARD_FILES, HARD_FILES + 1)));
    outcome("soft above hard", set_files(&files(HARD_FILES, SOFT_FILES)));
    let infinite_hard = rlimit {
        rlim_max: RLIM_INFINITY,
        ..files(SOFT_FILES, 0)
    };
    outcome("infinite hard", set_files(&infinite_hard));
    let infinite_soft = rlimit {
        rlim_cur: RLIM_INFINITY,
        ..files(0, HARD_FILES)
    };
    outcome("infinite soft", set_files(&infinite_soft));
    let mut limit = rlimit {
        rlim_cur: RLIM_INFINITY,
        rlim_max: RLIM_INFINITY,
    };
    outcome("infinite both", set_files(&limit));
    report_files("after refusals");
    outcome("unknown resource", unsafe {
        libc::getrlimit(UNKNOWN_RESOURCE.into(), &mut limit)
    });
}

// The process is looked up before the resource is checked.
fn missing_processes() {
    let mut limit = files(0, 0);
    for (label, pid, resource) in [
        ("negative pid", -1, libc::RLIMIT_CORE),
        ("missing pid", MISSING_PID, libc::RLIMIT_CORE),
        (
            "missing pid, unknown resource",
            MISSING_PID,
            UNKNOWN_RESOURCE.into(),
        ),
    ] {
        outcome(label, unsafe {
            libc::prlimit(pid, resource, ptr::null(), &mut limit)
        });
    }
}

fn duplicate_from(minimum: c_int) -> c_int {
    unsafe { libc::fcntl(STDOUT_FILENO, libc::F_DUPFD, minimum) }
}

fn close_all(descriptors: &[c_int]) {
    for &fd in descriptors {
        check(unsafe { libc::close(fd) } == 0, "close descriptor");
    }
}

// Every new descriptor stays below the soft limit; the next one is EMFILE.
fn fill_table() {
    let mut opened = Vec::new();
    loop {
        let fd = unsafe { libc::dup(STDOUT_FILENO) };
        if fd < 0 {
            let error = error_name(errno());
            let some = i32::from(!opened.is_empty());
            println!("fill: errno {error}, all below soft={some}");
            break;
        }
        check(fd < SOFT_FILES, "descriptor below the soft limit");
        opened.push(fd);
    }
    outcome("dup2 past soft", unsafe {
        libc::dup2(STDOUT_FILENO, PAST_SOFT)
    });
    outcome("F_DUPFD past soft", duplicate_from(PAST_SOFT));
    close_all(&opened);
}

// With no room at all, F_DUPFD's minimum is past the limit and a plain dup finds nothing free.
fn no_descriptors() {
    check(set_files(&files(0, HARD_FILES)) == 0, "soft limit of 0");
    outcome("F_DUPFD 0 at soft 0", duplicate_from(0));
    outcome("dup at soft 0", unsafe { libc::dup(STDOUT_FILENO) });
    check(
        set_files(&files(SOFT_FILES, HARD_FILES)) == 0,
        "restore soft limit",
    );
}

// A descriptor above a lowered soft limit stays open and usable.
fn above_lowered_limit() {
    check(
        set_files(&files(HARD_FILES, HARD_FILES)) == 0,
        "raise soft to hard",
    );
    let high = duplicate_from(HARD_FILES - 1);
    check(high == HARD_FILES - 1, "descriptor near the hard limit");
    check(
        set_files(&files(SOFT_FILES, HARD_FILES)) == 0,
        "lower soft again",
    );
    let line = b"write above lowered soft: ok\n";
    let written = unsafe { libc::write(high, line.as_ptr().cast(), line.len()) };
    check(written == line.len() as isize, "write above the soft limit");
    close_all(&[high]);
}

fn arguments(program: &CStr, child: &CStr) -> [*mut c_char; 4] {
    [
        program.as_ptr().cast_mut(),
        MODE.as_ptr().cast_mut(),
        child.as_ptr().cast_mut(),
        ptr::null_mut(),
    ]
}

fn wait_for(child: pid_t) {
    let mut status = 0;
    check(
        unsafe { libc::waitpid(child, &mut status, 0) } == child,
        "wait child",
    );
    check(
        libc::WIFEXITED(status) && libc::WEXITSTATUS(status) == 0,
        "child status",
    );
}

// Runs the program with one file action, and returns the first error of adding it or spawning with
// it: glibc refuses a bad target when the action is added, others when the child runs it.
fn spawn_redirected(program: &CStr, redirect: &Redirect) -> c_int {
    let args = arguments(program, REDIRECTED);
    let mut actions = MaybeUninit::uninit();
    let actions = actions.as_mut_ptr();
    let mut child = 0;
    unsafe {
        check(
            libc::posix_spawn_file_actions_init(actions) == 0,
            "init file actions",
        );
        let mut error = match *redirect {
            Redirect::Duplicate { source, target } => {
                libc::posix_spawn_file_actions_adddup2(actions, source, target)
            }
            Redirect::OpenNull { target } => libc::posix_spawn_file_actions_addopen(
                actions,
                target,
                cstr(b"/dev/null\0").as_ptr(),
                libc::O_RDONLY,
                0,
            ),
        };
        if error == 0 {
            error = libc::posix_spawn(
                &mut child,
                program.as_ptr(),
                actions,
                ptr::null(),
                args.as_ptr(),
                environ,
            );
        }
        check(
            libc::posix_spawn_file_actions_destroy(actions) == 0,
            "destroy file actions",
        );
        if error != 0 {
            return error;
        }
    }
    wait_for(child);
    0
}

// File action targets are descriptor numbers of the child, bounded by the limit it starts with.
// Descriptors already open above the limit neither block a redirect nor count against it.
fn redirects(program: &CStr) {
    check(
        set_files(&files(HARD_FILES, HARD_FILES)) == 0,
        "raise soft to hard",
    );
    let source = LOW_FILES - 1;
    // One descriptor stays free below the limit, for a dynamic loader.
    let mut opened = vec![duplicate_from(source)];
    check(opened[0] == source, "descriptor just below the soft limit");
    for _ in 0..4 {
        let fd = duplicate_from(LOW_FILES);
        check(fd >= LOW_FILES, "descriptor above the soft limit");
        opened.push(fd);
    }
    check(
        set_files(&files(LOW_FILES, HARD_FILES)) == 0,
        "lower soft below open descriptors",
    );
    let duplicate = |target| Redirect::Duplicate { source, target };
    let open_null = |target| Redirect::OpenNull { target };
    for (label, redirect) in [
        ("adddup2 below soft", duplicate(STDOUT_FILENO)),
        ("addopen below soft", open_null(STDIN_FILENO)),
        ("adddup2 at soft", duplicate(LOW_FILES)),
        ("adddup2 past soft", duplicate(PAST_HARD)),
        ("addopen at soft", open_null(LOW_FILES)),
        ("addopen past soft", open_null(PAST_HARD)),
    ] {
        let error = spawn_redirected(program, &redirect);
        println!("{label}: {}", error_name(error));
    }
    close_all(&opened);
    check(
        set_files(&files(SOFT_FILES, HARD_FILES)) == 0,
        "restore soft limit",
    );
}

fn core_limit() -> rlimit {
    let mut limit = files(1, 1);
    check(
        unsafe { libc::getrlimit(libc::RLIMIT_CORE, &mut limit) } == 0,
        "get RLIMIT_CORE",
    );
    limit
}

fn lower_core() {
    check(
        unsafe { libc::setrlimit(libc::RLIMIT_CORE, &files(0, 0)) } == 0,
        "lower RLIMIT_CORE",
    );
    say_limit("core", &core_limit());
}

fn run_child(program: &CStr) {
    let args = arguments(program, SPAWNED);
    let mut child = 0;
    let error = unsafe {
        libc::posix_spawn(
            &mut child,
            program.as_ptr(),
            ptr::null(),
            ptr::null(),
            args.as_ptr(),
            environ,
        )
    };
    check(error == 0, "spawn child");
    wait_for(child);
}

fn child(program: &CStr, mode: &CStr) {
    if mode == REDIRECTED {
        println!("redirected child runs");
        return;
    }
    let label = mode.to_str().unwrap();
    say_limit(&format!("{label} core"), &core_limit());
    report_files(label);
    if mode != SPAWNED {
        return;
    }
    let args = arguments(program, EXECED);
    unsafe { libc::execv(program.as_ptr(), args.as_ptr().cast()) };
    check(false, "execv");
}

pub fn run() {
    let mut args = std::env::args_os().map(|arg| CString::new(arg.into_vec()).unwrap());
    let program = args.next().unwrap();
    if let Some(mode) = args.nth(1) {
        return child(&program, &mode);
    }
    let mut initial = files(0, 0);
    check(
        unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut initial) } == 0,
        "initial RLIMIT_NOFILE",
    );
    let ordered = i32::from(initial.rlim_cur <= initial.rlim_max);
    println!("initial soft<=hard: {ordered}");
    check(
        set_files(&files(SOFT_FILES, HARD_FILES)) == 0,
        "lower RLIMIT_NOFILE",
    );
    report_files("lowered");
    println!("sysconf open max={}", unsafe {
        libc::sysconf(libc::_SC_OPEN_MAX)
    });
    refused_changes();
    missing_processes();
    fill_table();
    no_descriptors();
    above_lowered_limit();
    redirects(&program);
    lower_core();
    run_child(&program);
    report_files("parent");
}
