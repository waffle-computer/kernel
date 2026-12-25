fn main() {
    // As in `core`: with a single `static` there is no module.
    let mut arguments = vec![
        "--import-memory=program,memory",
        "--no-check-features",
        "--global-base=65536",
        "--initial-memory=65536",
        "--export=current",
        "--export=known",
        "--export=cut_off",
        "-zstack-size=0",
    ];
    if std::env::var_os("CARGO_FEATURE_SHARED").is_some() {
        arguments.extend(["--shared-memory", "--max-memory=4294967296"]);
    }
    for argument in arguments {
        println!("cargo::rustc-link-arg-cdylib={argument}");
    }
}
