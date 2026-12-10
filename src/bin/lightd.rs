fn main() {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    // Hidden: run by install.sh from the extracted release archive.
    if args.first().is_some_and(|arg| arg == "install") {
        let [_, prefix] = &args[..] else {
            eprintln!("usage: lightd install PREFIX");
            std::process::exit(2);
        };
        if let Err(error) = light::install::run(std::path::Path::new(prefix)) {
            eprintln!("lightd install: {error}");
            std::process::exit(1);
        }
        return;
    }
    if let Err(error) = light::broker::run() {
        eprintln!("lightd: {error}");
        std::process::exit(if error.kind() == std::io::ErrorKind::AddrInUse {
            light::ALREADY_RUNNING
        } else {
            1
        });
    }
}
