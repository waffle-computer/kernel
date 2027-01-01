#![feature(process_chroot, process_setsid, setgroups)]

mod descriptors;
mod search;
mod spawn;

use std::env;
use std::fs::{self, Permissions};
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::Path;
use std::process::{self, Command, Stdio};

const COMMAND: &str = "/bin/test-command";
const CHILD: &str = "/work/child";
const STATUS: i32 = 7;
const PAYLOAD: usize = 128 * 1024;

fn main() -> io::Result<()> {
    match env::args().nth(1).as_deref() {
        Some("search") => search::check()?,
        Some("spawn-child") => spawn::child(&env::args().nth(2).unwrap()),
        Some("check-path") => search::child()?,
        Some("return") => process::exit(STATUS),
        Some("streams") => write_streams()?,
        Some("hold") => {
            io::stdout().write_all(b"!")?;
            io::stdout().flush()?;
            io::stdin().read_exact(&mut [0])?;
        }
        Some("inspect") => descriptors::inspect_child()?,
        Some("exec") => return Err(exec_self()?),
        Some("exec-target") => exec_target()?,
        Some(mode) => panic!("unexpected child mode {mode}"),
        None => {
            spawn::check()?;
            spawn_failures()?;
            unsupported();
            streams()?;
            descriptors::check()?;
            kill_and_wait()?;
            waitid_children()?;
            exec_replace()?;
            no_children();
            println!("process ok");
        }
    }
    Ok(())
}

fn write_streams() -> io::Result<()> {
    assert_eq!(env::current_dir()?, Path::new(CHILD));
    assert_eq!(env::var("VALUE").as_deref(), Ok("café"));
    assert_eq!(env::args().nth(2).as_deref(), Some(""));
    // Exceed either pipe's capacity. Draining stdout to EOF first would deadlock.
    io::stdout().write_all(&vec![b'o'; PAYLOAD])?;
    io::stderr().write_all(&vec![b'e'; PAYLOAD])?;
    process::exit(STATUS)
}

fn streams() -> io::Result<()> {
    let output = Command::new("test-command")
        .args(["streams", ""])
        .current_dir(CHILD)
        .env("VALUE", "café")
        .output()?;
    assert_eq!(output.status.code(), Some(STATUS));
    assert_eq!(output.stdout, vec![b'o'; PAYLOAD]);
    assert_eq!(output.stderr, vec![b'e'; PAYLOAD]);
    assert_eq!(env::current_dir()?, Path::new("/work"));
    assert!(env::var_os("VALUE").is_none());
    Ok(())
}

fn no_children() {
    let mut status = 0;
    // SAFETY: waitpid writes into a live status word. No child may be waitable here.
    let pid = unsafe { libc::waitpid(-1, &mut status, libc::WNOHANG) };
    assert_eq!(pid, -1);
    assert_eq!(
        io::Error::last_os_error().raw_os_error(),
        Some(libc::ECHILD)
    );
}

fn spawn_failures() -> io::Result<()> {
    fs::write("denied", b"not executable")?;
    fs::set_permissions("denied", Permissions::from_mode(0o644))?;
    fs::write("invalid", b"\0asm")?;
    fs::set_permissions("invalid", Permissions::from_mode(0o755))?;
    for (path, errno) in [
        ("./missing", libc::ENOENT),
        ("./denied", libc::EACCES),
        ("./invalid", libc::ENOEXEC),
    ] {
        let err = Command::new(path).spawn().unwrap_err();
        assert_eq!(err.raw_os_error(), Some(errno), "{path}: {err}");
        no_children();
    }
    Ok(())
}

fn unsupported() {
    let expect = |error: io::Error| {
        assert_eq!(error.kind(), io::ErrorKind::Unsupported);
        no_children();
    };
    let identities: [fn(&mut Command) -> &mut Command; 4] = [
        |command| command.uid(1000),
        |command| command.gid(1000),
        |command| command.groups(&[]),
        |command| command.chroot("/"),
    ];
    for prepare in identities {
        let mut command = Command::new(COMMAND);
        prepare(command.arg("return"));
        expect(command.spawn().unwrap_err());
        // SAFETY: exec() refuses the command before it runs the closure.
        unsafe { command.pre_exec(|| panic!("the closure of a refused command ran")) };
        expect(command.exec());
    }
    let mut command = Command::new(COMMAND);
    // SAFETY: the empty closure performs no work in the child.
    unsafe { command.arg("return").pre_exec(|| Ok(())) };
    expect(command.spawn().unwrap_err());
}

fn kill_and_wait() -> io::Result<()> {
    let mut child = Command::new(COMMAND)
        .arg("hold")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut ready = [0];
    child.stdout.as_mut().unwrap().read_exact(&mut ready)?;
    assert_eq!(ready, *b"!");
    assert_eq!(child.try_wait()?, None);
    child.kill()?;
    let status = child.wait()?;
    assert_eq!(status.signal(), Some(libc::SIGKILL));
    assert_eq!(child.try_wait()?, Some(status));
    no_children();
    Ok(())
}

fn waitid_children() -> io::Result<()> {
    let exited = Command::new(COMMAND).arg("return").spawn()?;
    let exited_pid = exited.id();
    let uid = unsafe { libc::getuid() };
    let mut peek: libc::siginfo_t = unsafe { core::mem::zeroed() };
    assert_eq!(
        unsafe { libc::waitid(libc::P_PID, exited_pid, &mut peek, libc::WEXITED | libc::WNOWAIT) },
        0,
    );
    assert_eq!(peek.si_signo, libc::SIGCHLD);
    assert_eq!(peek.si_code, libc::CLD_EXITED);
    assert_eq!(unsafe { peek.si_pid() }, exited_pid as libc::pid_t);
    assert_eq!(unsafe { peek.si_uid() }, uid);
    assert_eq!(unsafe { peek.si_status() }, STATUS);

    let mut reaped: libc::siginfo_t = unsafe { core::mem::zeroed() };
    assert_eq!(
        unsafe { libc::waitid(libc::P_PID, exited_pid, &mut reaped, libc::WEXITED) },
        0,
    );
    assert_eq!(reaped.si_code, libc::CLD_EXITED);
    assert_eq!(unsafe { reaped.si_pid() }, exited_pid as libc::pid_t);
    assert_eq!(unsafe { reaped.si_uid() }, uid);
    assert_eq!(unsafe { reaped.si_status() }, STATUS);
    no_children();

    let mut killed = Command::new(COMMAND)
        .arg("hold")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let killed_pid = killed.id();
    let mut ready = [0];
    killed.stdout.as_mut().unwrap().read_exact(&mut ready)?;
    assert_eq!(ready, *b"!");
    killed.kill()?;

    let mut siginfo: libc::siginfo_t = unsafe { core::mem::zeroed() };
    assert_eq!(
        unsafe { libc::waitid(libc::P_PID, killed_pid, &mut siginfo, libc::WEXITED) },
        0,
    );
    assert_eq!(siginfo.si_signo, libc::SIGCHLD);
    assert_eq!(siginfo.si_code, libc::CLD_KILLED);
    assert_eq!(unsafe { siginfo.si_pid() }, killed_pid as libc::pid_t);
    assert_eq!(unsafe { siginfo.si_status() }, libc::SIGKILL);
    no_children();
    Ok(())
}

fn exec_self() -> io::Result<io::Error> {
    let pid = process::id();
    // SAFETY: getppid has no preconditions and returns the parent process id.
    let ppid = unsafe { libc::getppid() };
    let cloexec = fs::File::open("/work")?;
    let cloexec_fd = cloexec.as_raw_fd();
    // SAFETY: F_GETFD only queries the live descriptor's flags.
    assert_eq!(
        unsafe { libc::fcntl(cloexec_fd, libc::F_GETFD) },
        libc::FD_CLOEXEC
    );
    Ok(Command::new(COMMAND)
        .args([
            "exec-target",
            &pid.to_string(),
            &ppid.to_string(),
            &cloexec_fd.to_string(),
        ])
        .exec())
}

fn exec_target() -> io::Result<()> {
    let expected_pid: u32 = env::args().nth(2).unwrap().parse().unwrap();
    let expected_ppid: libc::pid_t = env::args().nth(3).unwrap().parse().unwrap();
    let cloexec_fd: i32 = env::args().nth(4).unwrap().parse().unwrap();
    assert_eq!(process::id(), expected_pid);
    // SAFETY: getppid has no preconditions and returns the parent process id.
    assert_eq!(unsafe { libc::getppid() }, expected_ppid);
    // SAFETY: F_GETFD never consumes a variadic argument.
    assert_eq!(unsafe { libc::fcntl(cloexec_fd, libc::F_GETFD) }, -1);
    assert_eq!(io::Error::last_os_error().raw_os_error(), Some(libc::EBADF));
    println!("pid={} ppid={}", process::id(), expected_ppid);
    process::exit(STATUS)
}

fn exec_replace() -> io::Result<()> {
    let parent_pid = process::id();
    let child = Command::new(COMMAND)
        .arg("exec")
        .stdout(Stdio::piped())
        .spawn()?;
    let child_pid = child.id();
    assert_ne!(child_pid, parent_pid);
    let output = child.wait_with_output()?;
    assert_eq!(output.status.code(), Some(STATUS));
    assert_eq!(
        output.stdout,
        format!("pid={child_pid} ppid={parent_pid}\n").into_bytes()
    );
    Ok(())
}
