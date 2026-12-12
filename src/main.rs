use std::process::ExitCode;

// mimalloc handles a server's many small, short-lived allocations across threads faster than the system allocator...
#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

fn main() -> ExitCode {
    // The bridge runs on developer machines, which have no database or `.env` to boot the web application with...
    let mut args = std::env::args().skip(1);
    if args.next().as_deref() == Some("bridge") {
        return app::bridge::run(args.collect());
    }

    app::configure().run()
}
