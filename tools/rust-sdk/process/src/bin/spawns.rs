//! Starts a program in the ways that need no closure.

use std::env;
use std::os::unix::process::CommandExt;
use std::process::Command;

fn main() {
    if env::args().len() > 1 {
        return println!("child");
    }
    let program = env::current_exe().unwrap();
    let status = Command::new(program).arg("child").process_group(0).status();
    assert!(status.unwrap().success());
}
