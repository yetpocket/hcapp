//! `machine.mosh`: open a terminal running `mosh` to a machine or SSH target.
//!
//! Mosh keeps a session over UDP, so a laptop that sleeps or changes network
//! keeps it. It is not a core machine: the terminal is an ordinary local one
//! (the core runs `mosh`, nothing on the other side needs herdr-core).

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
    use super::{argv, argv_with, default_name};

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
}
