//! 팔공 업무도구 빠른 색인 서비스 (`PalgongIndexSvc.exe`).

#[cfg(windows)]
mod filter;
#[cfg(not(windows))]
mod filter;
#[cfg(windows)]
mod install;
#[cfg(windows)]
mod ntfs;
#[cfg(windows)]
mod pipe;
mod protocol;
#[cfg(windows)]
mod service;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = match args.as_slice() {
        [flag] if flag == "--version" => {
            println!(
                "PalgongIndexSvc {} (protocol {})",
                protocol::SVC_VERSION,
                protocol::PROTOCOL_VERSION
            );
            0
        }
        #[cfg(windows)]
        [flag] if flag == "--service" => service::run_service(),
        #[cfg(windows)]
        [flag] if flag == "--install" => install::install(),
        #[cfg(windows)]
        [flag] if flag == "--uninstall" => install::uninstall(),
        _ => {
            #[cfg(windows)]
            {
                install::EXIT_BAD_ARGS
            }
            #[cfg(not(windows))]
            {
                1
            }
        }
    };
    std::process::exit(code);
}
