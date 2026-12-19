//! Builds libghostty-vt from vendor/ghostty with Zig and generates bindings from its headers.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

const ZIG_VERSION: &str = "0.16.0";
const ZIG_VERSION_PREFIX: &str = "0.16.";

// Zig builds for the machine it runs on unless told otherwise: its CPU's
// newest instructions, which crash older CPUs, and never another target's.
fn zig_target(target: &str) -> &'static str {
    match target {
        "x86_64-unknown-linux-gnu" => "x86_64-linux-gnu",
        "aarch64-unknown-linux-gnu" => "aarch64-linux-gnu",
        "x86_64-apple-darwin" => "x86_64-macos",
        "aarch64-apple-darwin" => "aarch64-macos",
        "x86_64-pc-windows-msvc" => "x86_64-windows-msvc",
        "aarch64-pc-windows-msvc" => "aarch64-windows-msvc",
        other => panic!("ghostty-sys: no Zig target for {other}"),
    }
}

fn zig_exe_name() -> &'static str {
    if cfg!(windows) { "zig.exe" } else { "zig" }
}

fn zig_host_release() -> (&'static str, &'static str) {
    // Official URLs and SHA-256 checksums from https://ziglang.org/download/index.json (0.16.0).
    match (std::env::consts::ARCH, std::env::consts::OS) {
        (
            "aarch64",
            "macos",
        ) => (
            "https://ziglang.org/download/0.16.0/zig-aarch64-macos-0.16.0.tar.xz",
            "b23d70deaa879b5c2d486ed3316f7eaa53e84acf6fc9cc747de152450d401489",
        ),
        (
            "x86_64",
            "macos",
        ) => (
            "https://ziglang.org/download/0.16.0/zig-x86_64-macos-0.16.0.tar.xz",
            "0387557ed1877bc6a2e1802c8391953baddba76081876301c522f52977b52ba7",
        ),
        (
            "x86_64",
            "linux",
        ) => (
            "https://ziglang.org/download/0.16.0/zig-x86_64-linux-0.16.0.tar.xz",
            "70e49664a74374b48b51e6f3fdfbf437f6395d42509050588bd49abe52ba3d00",
        ),
        (
            "aarch64",
            "linux",
        ) => (
            "https://ziglang.org/download/0.16.0/zig-aarch64-linux-0.16.0.tar.xz",
            "ea4b09bfb22ec6f6c6ceac57ab63efb6b46e17ab08d21f69f3a48b38e1534f17",
        ),
        (
            "x86_64",
            "windows",
        ) => (
            "https://ziglang.org/download/0.16.0/zig-x86_64-windows-0.16.0.zip",
            "68659eb5f1e4eb1437a722f1dd889c5a322c9954607f5edcf337bc3684a75a7e",
        ),
        (
            "aarch64",
            "windows",
        ) => (
            "https://ziglang.org/download/0.16.0/zig-aarch64-windows-0.16.0.zip",
            "aee38316ee4111717900f45dd3130145c39289e105541d737eb8c5ed653c78ef",
        ),
        (arch, os) => panic!(
            "ghostty-sys: no prebuilt Zig {ZIG_VERSION} archive for host {arch}-{os}; install Zig {ZIG_VERSION} and set ZIG=<path>"
        ),
    }
}

fn zig_matches_version(path: &Path) -> bool {
    let Ok(output) = Command::new(path).arg("version").output() else {
        return false;
    };
    output.status.success()
        && String::from_utf8_lossy(&output.stdout)
            .trim()
            .starts_with(ZIG_VERSION_PREFIX)
}

fn zig_cache_parent(out: &Path) -> PathBuf {
    let preferred = if cfg!(target_os = "macos") {
        std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Library/Caches/ghostty-sys"))
    } else if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA").map(|d| PathBuf::from(d).join("ghostty-sys"))
    } else {
        std::env::var_os("XDG_CACHE_HOME")
            .filter(|v| !v.is_empty())
            .map(|d| PathBuf::from(d).join("ghostty-sys"))
            .or_else(|| {
                std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".cache/ghostty-sys"))
            })
    };

    if let Some(dir) = preferred {
        if fs::create_dir_all(&dir).is_ok() {
            return dir;
        }
    }
    let fallback = out.join("ghostty-zig-cache");
    fs::create_dir_all(&fallback).expect("create fallback zig cache dir");
    fallback
}

fn collect_local_zig_candidates(cache_dir: &Path) -> Vec<PathBuf> {
    let mut candidates = vec![cache_dir.join(zig_exe_name())];

    if cfg!(unix) {
        // Homebrew keg-only zig@0.16 installs here without linking onto PATH.
        candidates.extend([
            PathBuf::from("/opt/homebrew/opt/zig@0.16/bin/zig"),
            PathBuf::from("/usr/local/opt/zig@0.16/bin/zig"),
            PathBuf::from("/home/linuxbrew/.linuxbrew/opt/zig@0.16/bin/zig"),
            PathBuf::from("/opt/homebrew/bin/zig"),
            PathBuf::from("/usr/local/bin/zig"),
            PathBuf::from("/home/linuxbrew/.linuxbrew/bin/zig"),
        ]);
        if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
            candidates.extend([
                home.join(format!(".zvm/{ZIG_VERSION}/zig")),
                home.join(".zvm/bin/zig"),
                home.join(".local/bin/zig"),
                home.join(".zig/zig"),
            ]);
            for root in [
                home.join(".local/share/mise/installs/zig"),
                home.join(".asdf/installs/zig"),
            ] {
                if let Ok(entries) = fs::read_dir(root) {
                    for entry in entries.flatten() {
                        if entry
                            .file_name()
                            .to_string_lossy()
                            .starts_with(ZIG_VERSION_PREFIX)
                        {
                            let dir = entry.path();
                            candidates.push(dir.join("zig"));
                            candidates.push(dir.join("bin/zig"));
                        }
                    }
                }
            }
        }
    } else if cfg!(windows) {
        if let Some(profile) = std::env::var_os("USERPROFILE").map(PathBuf::from) {
            candidates.push(profile.join(r"scoop\shims\zig.exe"));
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
            candidates.push(local.join(r"Programs\zig\zig.exe"));
        }
        candidates.push(PathBuf::from(r"C:\ProgramData\chocolatey\bin\zig.exe"));
    }

    candidates
}

fn download_file(url: &str, dest: &Path) {
    let curl = if cfg!(windows) { "curl.exe" } else { "curl" };
    let status = Command::new(curl)
        .args(["-fsSL", "--retry", "3", "-o"])
        .arg(dest)
        .arg(url)
        .status();
    if matches!(status, Ok(s) if s.success()) {
        return;
    }

    #[cfg(windows)]
    {
        let script = format!(
            "Invoke-WebRequest -UseBasicParsing -Uri '{}' -OutFile '{}'",
            url.replace('\'', "''"),
            dest.display().to_string().replace('\'', "''")
        );
        let ps = Command::new("powershell")
            .args(["-NoProfile", "-Command", &script])
            .status();
        if matches!(ps, Ok(s) if s.success()) {
            return;
        }
    }

    let _ = fs::remove_file(dest);
    panic!("ghostty-sys: failed to download Zig {ZIG_VERSION} from {url}");
}

fn sha256_file(path: &Path) -> String {
    #[cfg(unix)]
    {
        let tools: &[(&str, &[&str])] = &[("shasum", &["-a", "256"]), ("sha256sum", &[])];
        for (bin, args) in tools {
            if let Ok(output) = Command::new(bin).args(*args).arg(path).output() {
                if output.status.success() {
                    if let Some(hash) = String::from_utf8_lossy(&output.stdout)
                        .split_whitespace()
                        .next()
                    {
                        return hash.to_ascii_lowercase();
                    }
                }
            }
        }
        panic!("ghostty-sys: neither `shasum` nor `sha256sum` is available to verify Zig archive");
    }

    #[cfg(windows)]
    {
        let script = format!(
            "(Get-FileHash -Algorithm SHA256 -LiteralPath '{}').Hash.ToLowerInvariant()",
            path.display().to_string().replace('\'', "''")
        );
        let output = Command::new("powershell")
            .args(["-NoProfile", "-Command", &script])
            .output()
            .expect("ghostty-sys: failed to run powershell Get-FileHash");
        assert!(output.status.success(), "ghostty-sys: Get-FileHash failed");
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    }
}

fn extract_archive(archive: &Path, staging: &Path) {
    fs::create_dir_all(staging).expect("create zig staging dir");
    let mut cmd = Command::new("tar");
    if cfg!(windows) {
        cmd.arg("-xf");
    } else {
        cmd.arg("-xJf");
    }
    let status = cmd
        .arg(archive)
        .args(["--strip-components=1", "-C"])
        .arg(staging)
        .status()
        .expect("ghostty-sys: failed to run `tar` to extract Zig archive");
    if !status.success() {
        let _ = fs::remove_dir_all(staging);
        let _ = fs::remove_file(archive);
        panic!("ghostty-sys: `tar` failed to extract Zig archive: {status}");
    }
}

fn download_zig(cache_parent: &Path, cache_dir: &Path) -> PathBuf {
    let (url, expected_sha256) = zig_host_release();
    println!(
        "cargo:warning=ghostty-sys: Zig {ZIG_VERSION} not found locally; downloading {url} into {}",
        cache_dir.display()
    );

    let pid = std::process::id();
    let ext = if cfg!(windows) { "zip" } else { "tar.xz" };
    let archive = cache_parent.join(format!(".zig-{ZIG_VERSION}-{pid}.{ext}"));
    let staging = cache_parent.join(format!(".zig-{ZIG_VERSION}-tmp-{pid}"));
    let _ = fs::remove_dir_all(&staging);
    let _ = fs::remove_file(&archive);

    download_file(url, &archive);

    let actual_sha256 = sha256_file(&archive);
    if actual_sha256 != expected_sha256 {
        let _ = fs::remove_file(&archive);
        panic!(
            "ghostty-sys: SHA-256 mismatch for {url}: expected {expected_sha256}, got {actual_sha256}"
        );
    }

    extract_archive(&archive, &staging);
    let _ = fs::remove_file(&archive);

    let staged_zig = staging.join(zig_exe_name());
    if !zig_matches_version(&staged_zig) {
        let _ = fs::remove_dir_all(&staging);
        panic!(
            "ghostty-sys: extracted Zig at {} did not report version {ZIG_VERSION_PREFIX}*",
            staged_zig.display()
        );
    }

    let final_zig = cache_dir.join(zig_exe_name());
    if fs::rename(&staging, cache_dir).is_err() {
        let _ = fs::remove_dir_all(&staging);
        assert!(
            zig_matches_version(&final_zig),
            "ghostty-sys: failed to move Zig {ZIG_VERSION} into {}",
            cache_dir.display()
        );
    }
    final_zig
}

fn find_or_download_zig(out: &Path) -> PathBuf {
    if let Ok(explicit) = std::env::var("ZIG") {
        if !explicit.trim().is_empty() {
            return PathBuf::from(explicit);
        }
    }

    let on_path = PathBuf::from("zig");
    if zig_matches_version(&on_path) {
        return on_path;
    }

    let cache_parent = zig_cache_parent(out);
    let cache_dir = cache_parent.join(format!("zig-{ZIG_VERSION}"));
    for candidate in collect_local_zig_candidates(&cache_dir) {
        if candidate.is_file() && zig_matches_version(&candidate) {
            return candidate;
        }
    }

    let no_download = std::env::var("GHOSTTY_NO_DOWNLOAD_ZIG")
        .map(|v| matches!(v.as_str(), "1" | "true" | "TRUE"))
        .unwrap_or(false);
    if no_download {
        panic!(
            "ghostty-sys: Zig {ZIG_VERSION} not found and GHOSTTY_NO_DOWNLOAD_ZIG is set; install Zig {ZIG_VERSION} or set ZIG=<path>"
        );
    }

    download_zig(&cache_parent, &cache_dir)
}

fn main() {
    let manifest = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let src = manifest
        .join("../../vendor/ghostty")
        .canonicalize()
        .expect("vendor/ghostty missing: run `git submodule update --init --depth 1`");
    // Windows' canonical form is `\\?\C:\...`, which clang can't resolve includes against.
    let src = PathBuf::from(src.to_string_lossy().trim_start_matches(r"\\?\").to_owned());
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    for path in ["src", "build.zig", "build.zig.zon", "include"] {
        println!("cargo:rerun-if-changed={}", src.join(path).display());
    }
    println!("cargo:rerun-if-env-changed=ZIG");
    println!("cargo:rerun-if-env-changed=GHOSTTY_NO_DOWNLOAD_ZIG");

    let zig = find_or_download_zig(&out);
    let status = Command::new(&zig)
        .current_dir(&src)
        // Only the static library is linked. Ghostty builds the xcframework whenever it finds
        // xcodebuild, and with only the Command Line Tools /usr/bin/xcodebuild exists but fails.
        .args(["build", "-Demit-lib-vt", "-Demit-xcframework=false", "-Doptimize=ReleaseFast"])
        .arg(format!("-Dtarget={}", zig_target(&std::env::var("TARGET").unwrap())))
        .arg("--prefix")
        .arg(out.join("zig-out"))
        .arg("--cache-dir")
        .arg(out.join("zig-cache"))
        .status()
        .unwrap_or_else(|e| panic!("cannot run {zig:?} (Zig {ZIG_VERSION} required): {e}"));
    assert!(status.success(), "zig build of libghostty-vt failed: {status}");

    // Only the static archive in the search path, so the linker can't pick the shared one.
    let lib = out.join("lib");
    std::fs::create_dir_all(&lib).unwrap();
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        std::fs::copy(out.join("zig-out/lib/ghostty-vt-static.lib"), lib.join("ghostty-vt.lib")).unwrap();
    } else {
        std::fs::copy(out.join("zig-out/lib/libghostty-vt.a"), lib.join("libghostty-vt.a")).unwrap();
    }
    println!("cargo:rustc-link-search=native={}", lib.display());
    println!("cargo:rustc-link-lib=static=ghostty-vt");

    // libclang without a full clang install lacks its builtin headers; Zig ships the same ones.
    let zig_env = Command::new(&zig).arg("env").output().expect("zig env");
    let zig_env = String::from_utf8_lossy(&zig_env.stdout);
    let zig_lib = zig_env
        .lines()
        .find_map(|l| l.trim().strip_prefix(".lib_dir = \""))
        .and_then(|l| l.strip_suffix("\","))
        .expect("zig env has no lib_dir");

    let include = src.join("include");
    let mut builder = bindgen::Builder::default()
        .header(include.join("ghostty/vt.h").to_string_lossy())
        .clang_arg(format!("-I{}", include.display()));
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        // Apple's libclang has its builtin headers but needs the SDK for the C
        // library (Zig's builtin headers clash with it there).
        if let Ok(sdk) = Command::new("xcrun").args(["--show-sdk-path"]).output() {
            builder = builder.clang_arg(format!("-isysroot{}", String::from_utf8_lossy(&sdk.stdout).trim()));
        }
    } else if Command::new("clang").arg("--version").output().is_err() {
        // With a clang installed, bindgen asks it for its own builtin headers,
        // which match its libclang; Zig's newer ones break older ones (Ubuntu
        // 22.04's clang 14 can't parse them).
        builder = builder.clang_arg(format!("-isystem{zig_lib}/include"));
    }
    builder
        .allowlist_function("ghostty_.*")
        .allowlist_type("Ghostty.*")
        .allowlist_var("GHOSTTY_.*")
        .prepend_enum_name(false)
        .derive_default(true)
        .layout_tests(false)
        .generate()
        .expect("bindgen failed on ghostty/vt.h")
        .write_to_file(out.join("bindings.rs"))
        .unwrap();
}
