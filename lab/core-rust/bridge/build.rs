fn main() {
    for argument in ["--import-memory=program,memory", "--no-check-features", "--initial-memory=65536", "--export=current", "-zstack-size=0"] {
        println!("cargo::rustc-link-arg-cdylib={argument}");
    }
    if std::env::var_os("CARGO_FEATURE_CHECKED").is_some() {
        println!("cargo::rustc-link-arg-cdylib=--export=taken");
    }
}
