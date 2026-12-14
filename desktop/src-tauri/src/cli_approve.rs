// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

//! `edgecoder login` approved in this app (src/terminal/login.ts, docs/terminal.md).
//!
//! The terminal writes its pending sign-in to ~/.edgecoder/cli-login-pending.json (0600:
//! `{ userCode, portalUrl, expiresAtMs }`) and opens `edgecoder://cli-approve?code=ABCD-EFGH`.
//! The app only acts on a link whose code matches that file, so a web page can't put a stranger's
//! code in front of the user: only a terminal on this computer, as this user, can. Once the app
//! shows the approve screen it writes the code to `<pending>.ack`, which tells the terminal the app
//! answered (without it the terminal opens the browser page instead).

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// A terminal sign-in waiting for the user in this app.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CliApprove {
    pub user_code: String,
    pub portal_url: String,
}

/// The code from the last cli-approve link, until the page takes it (a link can arrive before the
/// page has loaded, e.g. when it launched the app).
#[derive(Default)]
pub struct PendingCliApprove(pub Mutex<Option<String>>);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingFile {
    user_code: String,
    portal_url: String,
    expires_at_ms: u64,
}

fn edgecoder_dir() -> Option<PathBuf> {
    let home = if cfg!(windows) {
        std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"))
    } else {
        std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))
    }?;
    Some(PathBuf::from(home).join(".edgecoder"))
}

/// Where the terminal writes its pending sign-in (the same rule as cliLoginPendingPath in login.ts).
pub fn pending_path() -> Option<PathBuf> {
    match std::env::var("EDGECODER_CLI_LOGIN_PENDING_FILE") {
        Ok(p) if !p.trim().is_empty() => Some(PathBuf::from(p.trim())),
        _ => edgecoder_dir().map(|d| d.join("cli-login-pending.json")),
    }
}

pub fn ack_path(pending: &Path) -> PathBuf {
    let mut s = pending.as_os_str().to_os_string();
    s.push(".ack");
    PathBuf::from(s)
}

/// "abcd-efgh", " ABCD EFGH " -> "ABCD-EFGH"; None when it can't be a user code.
pub fn normalize_code(raw: &str) -> Option<String> {
    let s: String = raw.chars().filter(|c| !c.is_whitespace() && *c != '-').collect::<String>().to_ascii_uppercase();
    if s.len() != 8 || !s.chars().all(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    Some(format!("{}-{}", &s[..4], &s[4..]))
}

/// The code of `edgecoder://cli-approve[/]?code=<code>` (nothing else on it), normalized.
pub fn code_from_link(url: &tauri::Url) -> Option<String> {
    if url.scheme() != "edgecoder" || url.host_str() != Some("cli-approve") {
        return None;
    }
    if !(url.path().is_empty() || url.path() == "/") || url.fragment().is_some() {
        return None;
    }
    if !url.username().is_empty() || url.password().is_some() || url.port().is_some() {
        return None;
    }
    let mut code: Option<String> = None;
    for (k, v) in url.query_pairs() {
        if k != "code" || code.is_some() || v.len() > 32 {
            return None;
        }
        code = Some(v.into_owned());
    }
    normalize_code(&code?)
}

/// The terminal's pending sign-in at `path`, when it is for `code` and hasn't expired.
pub fn matching(path: &Path, code: &str, now_ms: u64) -> Option<CliApprove> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > 4096 {
        return None;
    }
    let p: PendingFile = serde_json::from_str(&fs::read_to_string(path).ok()?).ok()?;
    let want = normalize_code(code)?;
    if normalize_code(&p.user_code)? != want || p.expires_at_ms <= now_ms {
        return None;
    }
    let portal = p.portal_url.trim_end_matches('/');
    let web = portal.starts_with("https://") || portal.starts_with("http://");
    if !web || portal.len() > 256 || portal.chars().any(|c| c.is_whitespace() || c == '"' || c == '\'') {
        return None;
    }
    Some(CliApprove { user_code: want, portal_url: portal.to_string() })
}

/// Tell the terminal this app is showing its sign-in (only for the pending one).
pub fn ack(path: &Path, code: &str, now_ms: u64) -> Result<(), String> {
    let a = matching(path, code, now_ms).ok_or_else(|| "no matching terminal sign-in".to_string())?;
    fs::write(ack_path(path), a.user_code).map_err(|e| e.to_string())
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn link(s: &str) -> Option<String> {
        code_from_link(&tauri::Url::parse(s).unwrap())
    }

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ec-cli-approve-{}-{}", std::process::id(), name));
        let _ = fs::create_dir_all(&d);
        d.join("cli-login-pending.json")
    }

    #[test]
    fn reads_the_code_from_a_cli_approve_link() {
        assert_eq!(link("edgecoder://cli-approve?code=ABCD-EFGH").as_deref(), Some("ABCD-EFGH"));
        assert_eq!(link("edgecoder://cli-approve/?code=abcdefgh").as_deref(), Some("ABCD-EFGH"));
    }

    #[test]
    fn rejects_other_link_shapes() {
        assert_eq!(link("edgecoder://oauth-callback?code=ABCD-EFGH"), None);
        assert_eq!(link("https://cli-approve/?code=ABCD-EFGH"), None);
        assert_eq!(link("edgecoder://cli-approve"), None);
        assert_eq!(link("edgecoder://cli-approve?code=ABC"), None);
        assert_eq!(link("edgecoder://cli-approve?code=ABCD-EFGH&code=WXYZ-WXYZ"), None);
        assert_eq!(link("edgecoder://cli-approve?code=ABCD-EFGH&portal=https://evil.example"), None);
        assert_eq!(link("edgecoder://cli-approve/x?code=ABCD-EFGH"), None);
        assert_eq!(link("edgecoder://cli-approve?code=ABCD-EFGH#f"), None);
        assert_eq!(link("edgecoder://u:p@cli-approve?code=ABCD-EFGH"), None);
    }

    #[test]
    fn matches_only_the_terminals_pending_code_until_it_expires() {
        let p = tmp("match");
        let _ = fs::remove_file(&p);
        assert_eq!(matching(&p, "ABCD-EFGH", 1), None, "no terminal waiting");
        fs::write(&p, r#"{"userCode":"ABCD-EFGH","portalUrl":"https://edgecoder.io/","expiresAtMs":1000}"#).unwrap();
        assert_eq!(
            matching(&p, "abcdefgh", 999),
            Some(CliApprove { user_code: "ABCD-EFGH".into(), portal_url: "https://edgecoder.io".into() })
        );
        assert_eq!(matching(&p, "WXYZ-WXYZ", 999), None, "another code");
        assert_eq!(matching(&p, "ABCD-EFGH", 1000), None, "expired");
        fs::write(&p, r#"{"userCode":"ABCD-EFGH","portalUrl":"javascript:alert(1)","expiresAtMs":1000}"#).unwrap();
        assert_eq!(matching(&p, "ABCD-EFGH", 1), None, "not a web portal");
        let _ = fs::remove_file(&p);
    }

    #[test]
    fn acks_only_the_pending_code() {
        let p = tmp("ack");
        let _ = fs::remove_file(ack_path(&p));
        fs::write(&p, r#"{"userCode":"ABCD-EFGH","portalUrl":"https://edgecoder.io","expiresAtMs":1000}"#).unwrap();
        assert!(ack(&p, "WXYZ-WXYZ", 1).is_err());
        assert!(!ack_path(&p).exists());
        ack(&p, "abcd efgh", 1).unwrap();
        assert_eq!(fs::read_to_string(ack_path(&p)).unwrap(), "ABCD-EFGH");
        let _ = fs::remove_file(ack_path(&p));
        let _ = fs::remove_file(&p);
    }
}
