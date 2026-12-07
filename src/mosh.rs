//! Mosh support:
//! - `machine.mosh` (and mosh-only hosts without herdr-core): open a local
//!   terminal running `mosh` to a target.
//! - Registered `herdr-core` machines set to `"mosh"` in `settings.json`:
//!   keep spaces, tabs, agents, chat and files on the remote `herdr-core`,
//!   while attaching interactive terminal panes via a private local `mosh`
//!   PTY running `hc attach <id>` over UDP for seamless sleep/network roaming.

use std::sync::Arc;

use crate::hc::{Core, Stream};

/// Common prefix: `mosh [--ssh="ssh -p N"] -- [user@]host`.
fn base_argv(target: &str) -> Result<Vec<String>, String> {
    let target = target.trim();
    if target.is_empty() {
        return Err("machine.mosh needs a target (user@host[:port])".into());
    }
    if target.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(format!("bad mosh target {target:?}: expected one host target"));
    }
    let body = match target.strip_prefix("ssh://").or_else(|| target.strip_prefix("mosh://")) {
        Some(rest) => rest.strip_suffix('/').unwrap_or(rest),
        None if target.contains("://") => return Err(format!("bad mosh target {target:?}: only ssh:// or mosh:// URLs are supported")),
        None => target,
    };
    if body.is_empty() || body.contains('/') {
        return Err(format!("bad mosh target {target:?}"));
    }
    let (user, host_part) = match body.rsplit_once('@') {
        Some((user, host)) => {
            if user.is_empty() || user.starts_with('-') {
                return Err(format!("bad mosh target {target:?}"));
            }
            (Some(user), host)
        }
        None => (None, body),
    };
    let (host, port) = split_port(host_part, target)?;
    if host.is_empty() || host.starts_with('-') {
        return Err(format!("bad mosh target {target:?}"));
    }
    let destination = match user {
        Some(user) => format!("{user}@{host}"),
        None => host.to_owned(),
    };
    let mut argv = vec!["mosh".to_owned()];
    if let Some(port) = port {
        argv.push(format!("--ssh=ssh -p {port}"));
    }
    argv.push("--".into());
    argv.push(destination);
    Ok(argv)
}

/// The `mosh` argv for a target as `ssh` takes it: `vps`, `user@host`,
/// `user@host:2222` or an `ssh://` / `mosh://` URL. `--ssh="ssh -p N"` is
/// added for a port, and `--` separates the target so neither it nor a remote
/// command is read as an option.
#[cfg(test)]
pub fn argv(target: &str) -> Result<Vec<String>, String> {
    argv_with(target, None, None)
}

/// Like [`argv`], optionally starting in `folder` and/or running `command` on the remote host
/// inside the user's login shell (staying open in an interactive shell after `command` exits).
pub fn argv_with(target: &str, folder: Option<&str>, command: Option<&[String]>) -> Result<Vec<String>, String> {
    let mut argv = base_argv(target)?;

    let folder = folder.map(str::trim).filter(|f| !f.is_empty());
    let command = command.filter(|c| !c.is_empty());
    if folder.is_some() || command.is_some() {
        let cd_prefix = match folder {
            Some("~") => "cd \"$HOME\" || true\n".to_owned(),
            Some(f) if f.starts_with("~/") => format!("cd \"$HOME\"/{} || true\n", sh_quote(&f[2..])),
            Some(f) => format!("cd {} || true\n", sh_quote(f)),
            None => String::new(),
        };
        if let Some(cmd) = command {
            let mut launch = crate::remote_shell::launch(cmd.to_vec());
            if !cd_prefix.is_empty()
                && let Some(script) = launch.get_mut(2)
            {
                *script = format!("{cd_prefix}{script}");
            }
            argv.extend(launch);
        } else {
            let script = format!("{cd_prefix}exec \"${{SHELL:-/bin/sh}}\" -l");
            argv.extend(["sh".into(), "-lc".into(), script]);
        }
    }
    Ok(argv)
}

/// Remote POSIX script that locates `hc`/`herdr-core` (even when `mosh-server`
/// inherits a minimal non-login `PATH`) and execs `hc attach <id>`.
const REMOTE_ATTACH_SCRIPT: &str = "\
hc=$(command -v hc 2>/dev/null || command -v herdr-core 2>/dev/null || true)\n\
if [ -z \"$hc\" ]; then\n\
  for d in \"$HOME/.local/bin\" \"$HOME/.cargo/bin\" /opt/homebrew/bin /usr/local/bin /usr/bin; do\n\
    if [ -x \"$d/hc\" ]; then hc=\"$d/hc\"; break; fi\n\
    if [ -x \"$d/herdr-core\" ]; then hc=\"$d/herdr-core\"; break; fi\n\
  done\n\
fi\n\
[ -n \"$hc\" ] || { echo 'herdr-core (hc) not found on remote host' >&2; exit 127; }\n\
exec \"$hc\" attach \"$1\"";

/// Builds `mosh` argv that attaches to an existing terminal on a remote `herdr-core`.
pub fn attach_argv(target: &str, remote_terminal: &str) -> Result<Vec<String>, String> {
    if remote_terminal.is_empty()
        || !remote_terminal.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
    {
        return Err(format!("bad remote terminal id {remote_terminal:?}"));
    }
    let mut argv = base_argv(target)?;
    argv.extend(["sh".into(), "-c".into(), REMOTE_ATTACH_SCRIPT.into(), "sh".into(), remote_terminal.to_owned()]);
    Ok(argv)
}

/// Attached mosh PTY stream and handle for a `TerminalView`.
pub struct MoshAttached {
    pub handle: Arc<PtyHandle>,
    pub stream: async_channel::Receiver<Stream>,
}

/// Spawns a local `mosh` PTY attaching to `remote_terminal` on `target`.
pub fn spawn_attach(
    target: &str,
    remote_terminal: &str,
    cols: u16,
    rows: u16,
    pixel_w: u16,
    pixel_h: u16,
    core: Arc<Core>,
    address: String,
) -> Result<MoshAttached, String> {
    let argv = attach_argv(target, remote_terminal)?;
    pty::stagger_target(target);
    pty::spawn(&argv, cols, rows, pixel_w, pixel_h, Some((core, address)))
}

pub use pty::PtyHandle;

#[cfg(unix)]
mod pty {
    use super::MoshAttached;
    use crate::hc::{Core, Stream};
    use serde_json::json;
    use std::collections::HashMap;
    use std::ffi::OsStr;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::process::CommandExt;
    use std::process::Command;
    use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
    use std::sync::{Arc, Mutex, OnceLock, mpsc};
    use std::time::{Duration, Instant};

    /// Space out concurrent SSH bootstraps to the same host so opening many
    /// tabs at startup doesn't trip OpenSSH `MaxStartups`.
    pub(super) fn stagger_target(target: &str) {
        static NEXT_AT: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
        let map = NEXT_AT.get_or_init(|| Mutex::new(HashMap::new()));
        let spacing = Duration::from_millis(150);
        let wait_until = {
            let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
            let now = Instant::now();
            let next = guard.get(target).copied().filter(|t| *t > now).unwrap_or(now);
            guard.insert(target.to_owned(), next + spacing);
            next
        };
        let now = Instant::now();
        if wait_until > now {
            std::thread::sleep(wait_until - now);
        }
    }

    /// Owns the master side of a local PTY running `mosh` and cleans up its
    /// process group when detached or dropped.
    pub struct PtyHandle {
        master: Mutex<Option<OwnedFd>>,
        write_tx: Mutex<Option<mpsc::Sender<Vec<u8>>>>,
        child_pid: Arc<AtomicI32>,
        closed: Arc<AtomicBool>,
        startup_error: Arc<Mutex<Option<String>>>,
    }

    impl PtyHandle {
        /// Sends input bytes asynchronously to the PTY writer thread (never blocks UI).
        pub fn write(&self, bytes: &[u8]) {
            if bytes.is_empty() || self.closed.load(Ordering::Acquire) {
                return;
            }
            if let Some(tx) = self.write_tx.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                let _ = tx.send(bytes.to_vec());
            }
        }

        /// Updates the PTY window size (`TIOCSWINSZ`), signaling `mosh-client` via `SIGWINCH`.
        pub fn resize(&self, cols: u16, rows: u16, pixel_w: u16, pixel_h: u16) {
            if self.closed.load(Ordering::Acquire) {
                return;
            }
            let guard = self.master.lock().unwrap_or_else(|e| e.into_inner());
            let Some(fd) = guard.as_ref() else { return };
            let ws = libc::winsize {
                ws_row: rows.max(1),
                ws_col: cols.max(2),
                ws_xpixel: pixel_w,
                ws_ypixel: pixel_h,
            };
            // SAFETY: fd is an open PTY master owned by this handle and ws is valid.
            unsafe {
                libc::ioctl(fd.as_raw_fd(), libc::TIOCSWINSZ as _, &ws);
            }
        }

        /// Detaches and terminates the local `mosh` process group cleanly.
        pub fn close(&self) {
            self.closed.store(true, Ordering::Release);
            let _ = self.write_tx.lock().unwrap_or_else(|e| e.into_inner()).take();
            let _ = self.master.lock().unwrap_or_else(|e| e.into_inner()).take();
            let pid = self.child_pid.swap(0, Ordering::AcqRel);
            if pid > 0 {
                // SAFETY: child called setsid(), so -pid targets only its process group
                // (mosh wrapper, in-flight ssh bootstrap, or mosh-client).
                unsafe {
                    libc::kill(-pid, libc::SIGHUP);
                    libc::kill(-pid, libc::SIGTERM);
                }
            }
        }

        /// Non-`None` when `mosh` failed during startup so `TerminalView` can fall back to SSH.
        pub fn startup_error(&self) -> Option<String> {
            self.startup_error.lock().unwrap_or_else(|e| e.into_inner()).clone()
        }
    }

    impl Drop for PtyHandle {
        fn drop(&mut self) {
            self.close();
        }
    }

    fn set_cloexec(fd: libc::c_int) {
        // SAFETY: setting FD_CLOEXEC on a valid file descriptor is safe.
        unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFD);
            if flags >= 0 {
                libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC);
            }
        }
    }

    fn dup_cloexec(fd: &OwnedFd) -> Result<OwnedFd, String> {
        // SAFETY: duplicating an owned open fd returns a new independent fd.
        let raw = unsafe { libc::dup(fd.as_raw_fd()) };
        if raw < 0 {
            return Err(format!("dup failed: {}", std::io::Error::last_os_error()));
        }
        set_cloexec(raw);
        // SAFETY: raw is a fresh valid fd.
        Ok(unsafe { OwnedFd::from_raw_fd(raw) })
    }

    fn has_utf8_locale() -> bool {
        ["LC_ALL", "LC_CTYPE", "LANG"].iter().any(|k| {
            std::env::var_os(k)
                .and_then(|v| v.into_string().ok())
                .is_some_and(|v| {
                    let lower = v.to_ascii_lowercase();
                    lower.contains("utf-8") || lower.contains("utf8")
                })
        })
    }

    fn write_all_fd(fd: libc::c_int, mut buf: &[u8]) -> bool {
        while !buf.is_empty() {
            // SAFETY: fd is an open writable PTY master and buf points to valid bytes.
            let n = unsafe { libc::write(fd, buf.as_ptr().cast(), buf.len()) };
            if n > 0 {
                buf = &buf[n as usize..];
            } else if n < 0 {
                if std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
                    continue;
                }
                return false;
            } else {
                return false;
            }
        }
        true
    }

    fn summarize_output(tail: &[u8]) -> Option<String> {
        let text = String::from_utf8_lossy(tail);
        let cleaned: String = text
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty() && !l.starts_with('\x1b'))
            .rev()
            .take(3)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>()
            .join(" ");
        let cleaned = cleaned.trim();
        (!cleaned.is_empty()).then(|| cleaned.chars().take(240).collect())
    }

    pub(super) fn spawn(
        argv: &[String],
        cols: u16,
        rows: u16,
        pixel_w: u16,
        pixel_h: u16,
        core_check: Option<(Arc<Core>, String)>,
    ) -> Result<MoshAttached, String> {
        let (program, args) = argv.split_first().ok_or_else(|| "empty mosh argv".to_owned())?;
        let mut master_raw: libc::c_int = -1;
        let mut slave_raw: libc::c_int = -1;
        let mut ws = libc::winsize {
            ws_row: rows.max(1),
            ws_col: cols.max(2),
            ws_xpixel: pixel_w,
            ws_ypixel: pixel_h,
        };
        // SAFETY: pointers are valid; openpty initializes both fds on success.
        if unsafe { libc::openpty(&mut master_raw, &mut slave_raw, std::ptr::null_mut(), std::ptr::null_mut(), &mut ws) } != 0 {
            return Err(format!("openpty failed: {}", std::io::Error::last_os_error()));
        }
        set_cloexec(master_raw);
        set_cloexec(slave_raw);
        // SAFETY: openpty returned two fresh valid fds.
        let master = unsafe { OwnedFd::from_raw_fd(master_raw) };
        let slave = unsafe { OwnedFd::from_raw_fd(slave_raw) };
        let reader_fd = dup_cloexec(&master)?;
        let writer_fd = dup_cloexec(&master)?;
        let slave_fd_for_child = slave.as_raw_fd();

        let mut cmd = Command::new(OsStr::new(program));
        cmd.args(args)
            .env("TERM", "xterm-256color")
            .env("COLORTERM", "truecolor")
            .env("MOSH_TITLE_NOPREFIX", "1");
        if !has_utf8_locale() {
            cmd.env("LANG", if cfg!(target_os = "macos") { "en_US.UTF-8" } else { "C.UTF-8" });
        }
        // SAFETY: pre_exec only calls async-signal-safe syscalls to attach the child to the slave PTY.
        unsafe {
            cmd.pre_exec(move || {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                if libc::ioctl(slave_fd_for_child, libc::TIOCSCTTY as _, 0) == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                for target in [0, 1, 2] {
                    if libc::dup2(slave_fd_for_child, target) == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                }
                if slave_fd_for_child > 2 {
                    libc::close(slave_fd_for_child);
                }
                Ok(())
            });
        }
        let mut child = cmd.spawn().map_err(|e| format!("failed to start {program}: {e}"))?;
        // Parent drops the slave end immediately so EOF arrives when the child exits.
        drop(slave);

        let pid = i32::try_from(child.id()).unwrap_or(0);
        let child_pid = Arc::new(AtomicI32::new(pid));
        let closed = Arc::new(AtomicBool::new(false));
        let startup_error = Arc::new(Mutex::new(None));
        let (write_tx, write_rx) = mpsc::channel::<Vec<u8>>();
        let (stream_tx, stream_rx) = async_channel::unbounded();

        std::thread::Builder::new()
            .name("mosh-pty-write".into())
            .spawn(move || {
                let fd = writer_fd.as_raw_fd();
                while let Ok(bytes) = write_rx.recv() {
                    if !write_all_fd(fd, &bytes) {
                        break;
                    }
                }
            })
            .map_err(|e| format!("failed to spawn mosh writer thread: {e}"))?;

        let reader_pid = child_pid.clone();
        let reader_closed = closed.clone();
        let reader_err = startup_error.clone();
        let started_at = Instant::now();
        std::thread::Builder::new()
            .name("mosh-pty-read".into())
            .spawn(move || {
                let fd = reader_fd.as_raw_fd();
                let mut buf = [0u8; 16384];
                let mut tail = Vec::<u8>::new();
                loop {
                    // SAFETY: fd is an open readable PTY master owned by this thread.
                    let n = unsafe { libc::read(fd, buf.as_mut_ptr().cast(), buf.len()) };
                    if n > 0 {
                        let chunk = &buf[..n as usize];
                        if started_at.elapsed() < Duration::from_secs(10) {
                            tail.extend_from_slice(chunk);
                            if tail.len() > 2048 {
                                let drain = tail.len() - 2048;
                                tail.drain(..drain);
                            }
                        }
                        if stream_tx.send_blocking(Stream::Data(chunk.to_vec())).is_err() {
                            break;
                        }
                    } else if n == 0 {
                        break;
                    } else {
                        let err = std::io::Error::last_os_error();
                        if err.raw_os_error() == Some(libc::EINTR) {
                            continue;
                        }
                        // On Linux, closing the slave PTY returns EIO.
                        break;
                    }
                }
                let status = child.wait().ok();
                reader_pid.store(0, Ordering::Release);
                if reader_closed.load(Ordering::Acquire) {
                    return;
                }
                if let Some((core, address)) = core_check
                    && let Ok(rec) = core.call("terminal.get", json!({"terminal": address}))
                    && rec["state"] == "finished"
                {
                    let reason = rec["reason"].as_str().unwrap_or("finished");
                    let _ = stream_tx.send_blocking(Stream::Closed(json!({"reason": reason})));
                    return;
                }
                let failed_fast = started_at.elapsed() < Duration::from_secs(10)
                    && status.is_none_or(|s| !s.success());
                if failed_fast {
                    let detail = summarize_output(&tail).unwrap_or_else(|| {
                        match status.and_then(|s| s.code()) {
                            Some(code) => format!("mosh exited with status {code}"),
                            None => "mosh exited before connecting".into(),
                        }
                    });
                    *reader_err.lock().unwrap_or_else(|e| e.into_inner()) = Some(detail);
                }
                let _ = stream_tx.send_blocking(Stream::Lost);
            })
            .map_err(|e| format!("failed to spawn mosh reader thread: {e}"))?;

        let handle = Arc::new(PtyHandle {
            master: Mutex::new(Some(master)),
            write_tx: Mutex::new(Some(write_tx)),
            child_pid,
            closed,
            startup_error,
        });
        Ok(MoshAttached { handle, stream: stream_rx })
    }

    #[cfg(test)]
    pub(crate) fn spawn_for_test(argv: &[String], cols: u16, rows: u16) -> Result<MoshAttached, String> {
        spawn(argv, cols, rows, cols * 9, rows * 18, None)
    }
}

#[cfg(all(test, unix))]
pub(crate) fn spawn_pty_for_test(argv: &[String], cols: u16, rows: u16) -> Result<MoshAttached, String> {
    pty::spawn_for_test(argv, cols, rows)
}

#[cfg(not(unix))]
mod pty {
    use super::MoshAttached;
    use crate::hc::Core;
    use std::sync::Arc;

    pub(super) fn stagger_target(_target: &str) {}

    pub struct PtyHandle;

    impl PtyHandle {
        pub fn write(&self, _bytes: &[u8]) {}
        pub fn resize(&self, _cols: u16, _rows: u16, _pixel_w: u16, _pixel_h: u16) {}
        pub fn close(&self) {}
        pub fn startup_error(&self) -> Option<String> { None }
    }

    pub(super) fn spawn(
        _argv: &[String],
        _cols: u16,
        _rows: u16,
        _pixel_w: u16,
        _pixel_h: u16,
        _core_check: Option<(Arc<Core>, String)>,
    ) -> Result<MoshAttached, String> {
        Err("mosh PTY transport is only supported on Unix".into())
    }
}

/// Default tab/space name for a mosh target: `"me@box:2222"` → `"box"`.
pub fn default_name(target: &str) -> String {
    let body = target
        .trim()
        .trim_start_matches("ssh://")
        .trim_start_matches("mosh://")
        .trim_end_matches('/');
    let host_part = body.rsplit('@').next().unwrap_or(body);
    if let Some(rest) = host_part.strip_prefix('[')
        && let Some((host, _)) = rest.split_once(']')
    {
        return host.to_owned();
    }
    if host_part.matches(':').count() > 1 {
        return host_part.to_owned();
    }
    host_part.split(':').next().unwrap_or(host_part).to_owned()
}

fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// `host`, `host:port`, `[v6]` or `[v6]:port`; `None` when there is no port.
fn split_port<'a>(host_part: &'a str, target: &str) -> Result<(&'a str, Option<u16>), String> {
    if let Some(rest) = host_part.strip_prefix('[') {
        let Some((host, after)) = rest.split_once(']') else {
            return Err(format!("bad mosh target {target:?}: unclosed IPv6 bracket"));
        };
        if host.is_empty() {
            return Err(format!("bad mosh target {target:?}: empty host"));
        }
        return match after.strip_prefix(':') {
            None if after.is_empty() => Ok((host, None)),
            Some(port) => Ok((host, Some(port_number(port, target)?))),
            None => Err(format!("bad mosh target {target:?}")),
        };
    }
    match host_part.rsplit_once(':') {
        // A bare IPv6 address (several colons) has no port.
        Some(_) if host_part.matches(':').count() > 1 => Ok((host_part, None)),
        Some((host, port)) => Ok((host, Some(port_number(port, target)?))),
        None => Ok((host_part, None)),
    }
}

fn port_number(port: &str, target: &str) -> Result<u16, String> {
    let port: u16 = port.parse().map_err(|_| format!("bad port in mosh target {target:?}"))?;
    if port == 0 {
        return Err(format!("bad port in mosh target {target:?}"));
    }
    Ok(port)
}

#[cfg(test)]
mod tests {
    use super::{argv, argv_with, attach_argv, default_name};

    #[test]
    fn a_target_becomes_a_mosh_command_with_the_port_on_ssh() {
        assert_eq!(argv("vps").unwrap(), ["mosh", "--", "vps"]);
        assert_eq!(argv("me@box").unwrap(), ["mosh", "--", "me@box"]);
        assert_eq!(argv("me@box:2222").unwrap(), ["mosh", "--ssh=ssh -p 2222", "--", "me@box"]);
        assert_eq!(argv("ssh://me@box:2222/").unwrap(), ["mosh", "--ssh=ssh -p 2222", "--", "me@box"]);
        assert_eq!(argv("mosh://box").unwrap(), ["mosh", "--", "box"]);
        assert_eq!(argv("[::1]:2222").unwrap(), ["mosh", "--ssh=ssh -p 2222", "--", "::1"]);
        assert_eq!(argv("::1").unwrap(), ["mosh", "--", "::1"]);
    }

    #[test]
    fn argv_with_folder_and_command() {
        let with_dir = argv_with("vps", Some("/srv/my app"), None).unwrap();
        assert_eq!(&with_dir[..5], ["mosh", "--", "vps", "sh", "-lc"]);
        assert!(with_dir[5].contains("cd '/srv/my app' || true"));
        assert!(with_dir[5].contains("exec \"${SHELL:-/bin/sh}\" -l"));

        let with_tilde = argv_with("vps", Some("~/code/a'b"), None).unwrap();
        assert!(with_tilde[5].contains("cd \"$HOME\"/'code/a'\\''b' || true"));

        let cmd = vec!["claude".to_owned(), "fix bug".to_owned()];
        let with_cmd = argv_with("me@box:2222", Some("/srv/api"), Some(&cmd)).unwrap();
        assert_eq!(&with_cmd[..6], ["mosh", "--ssh=ssh -p 2222", "--", "me@box", "sh", "-c"]);
        assert!(with_cmd[6].starts_with("cd '/srv/api' || true\n"));
        assert_eq!(&with_cmd[7..], ["sh", "claude", "fix bug"]);
    }

    #[test]
    fn attach_argv_runs_remote_hc_attach_with_validated_terminal_id() {
        let cmd = attach_argv("me@box:2222", "t64").unwrap();
        assert_eq!(&cmd[..6], ["mosh", "--ssh=ssh -p 2222", "--", "me@box", "sh", "-c"]);
        assert!(cmd[6].contains("exec \"$hc\" attach \"$1\""));
        assert_eq!(&cmd[7..], ["sh", "t64"]);

        for bad in ["", " ", "devbox/t64", "t64;rm", "t64\n"] {
            assert!(attach_argv("devbox", bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn default_name_extracts_host() {
        assert_eq!(default_name("vps"), "vps");
        assert_eq!(default_name("me@box:2222"), "box");
        assert_eq!(default_name("ssh://me@box:2222/"), "box");
        assert_eq!(default_name("[::1]:2222"), "::1");
        assert_eq!(default_name("::1"), "::1");
    }

    #[test]
    fn a_bad_target_is_refused_and_never_reaches_the_command_line() {
        for bad in ["", "  ", "two words", "-oProxyCommand=x", "user@", "@box", "host:0", "host:port", "ftp://box", "a/b"] {
            assert!(argv(bad).is_err(), "{bad:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn pty_supports_io_resize_and_startup_failure_detection() {
        use crate::hc::Stream;
        let argv: Vec<String> = [
            "/bin/sh",
            "-c",
            "stty -echo; read line; printf 'got:%s\\n' \"$line\"; stty size",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        let attached = super::pty::spawn_for_test(&argv, 80, 24).unwrap();
        attached.handle.resize(104, 33, 936, 594);
        attached.handle.write(b"ping\n");
        let mut out = String::new();
        while let Ok(item) = attached.stream.recv_blocking() {
            match item {
                Stream::Data(bytes) => out.push_str(&String::from_utf8_lossy(&bytes)),
                Stream::Lost | Stream::Closed(_) => break,
                _ => {}
            }
        }
        assert!(out.contains("got:ping"), "output was: {out:?}");
        assert!(out.contains("33 104"), "resized stty output was: {out:?}");
        assert!(attached.handle.startup_error().is_none());

        let fail_argv: Vec<String> = ["/bin/sh", "-c", "echo 'mosh-server missing' >&2; exit 127"]
            .into_iter()
            .map(String::from)
            .collect();
        let failed = super::pty::spawn_for_test(&fail_argv, 80, 24).unwrap();
        while let Ok(item) = failed.stream.recv_blocking() {
            if matches!(item, Stream::Lost | Stream::Closed(_)) {
                break;
            }
        }
        let err = failed.handle.startup_error().expect("expected startup error");
        assert!(err.contains("mosh-server missing"), "{err:?}");
    }
}
