use sha2::{Digest, Sha256};

fn main() {
    for (name, path, optional) in [
        ("ONPDF_HWP_SCRIPT_SHA256", "../resources/hwp2pdf.ps1", false),
        ("ONPDF_HWP_MODULE_SHA256", "../vendor/hwp/FilePathCheckerModuleExample.dll", true),
    ] {
        println!("cargo:rerun-if-changed={path}");
        let hash = match std::fs::read(path) {
            Ok(bytes) => format!("{:x}", Sha256::digest(bytes)),
            Err(e) if optional && e.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(e) => panic!("{path}: {e}"),
        };
        println!("cargo:rustc-env={name}={hash}");
    }
    tauri_build::build()
}
