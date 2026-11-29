//! Desktop handoff to the installed MailCraft app.

use std::io;
use std::path::Path;
use std::process::{Child, Command, Stdio};

#[cfg(not(target_os = "windows"))]
const APP_ID: &str = "io.github.billsecond.mailcraft";

pub fn opens(path: &str) -> bool {
    Path::new(path)
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("eml"))
}

/// Desktop launchers return after dispatching. For a direct launch the caller reaps the child
/// on its worker thread after reporting that it started.
pub fn launch(message: Option<&Path>) -> Result<Option<Child>, String> {
    let message = message
        .map(std::path::absolute)
        .transpose()
        .map_err(|e| e.to_string())?;
    if let Some(path) = &message
        && !path.is_file()
    {
        return Err(format!(
            "Can't open {}. The message file is missing or unreadable.",
            path.display()
        ));
    }

    let message = message.as_deref();
    if let Some(exe) = std::env::var_os("OFFICECRAFT_MAILCRAFT").filter(|exe| !exe.is_empty()) {
        let path = Path::new(&exe);
        if !path.is_absolute() {
            return Err(
                "Set OFFICECRAFT_MAILCRAFT to the full path of the MailCraft executable.".into(),
            );
        }
        return spawn(&mut Command::new(path), message)
            .map(Some)
            .map_err(|e| format!("Couldn't start {} ({e}).", path.display()));
    }
    launch_installed(message)
}

fn spawn(command: &mut Command, message: Option<&Path>) -> io::Result<Child> {
    command.args(message).stdin(Stdio::null()).spawn()
}

#[cfg(not(target_os = "windows"))]
fn dispatch(command: &mut Command, message: Option<&Path>) -> io::Result<()> {
    let status = command
        .args(message)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .status()?;
    if status.success() {
        return Ok(());
    }
    Err(io::Error::other(status.to_string()))
}

#[cfg(target_os = "macos")]
fn launch_installed(message: Option<&Path>) -> Result<Option<Child>, String> {
    dispatch(Command::new("open").args(["-b", APP_ID]), message)
        .map(|()| None)
        .map_err(install_error)
}

#[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
fn launch_installed(message: Option<&Path>) -> Result<Option<Child>, String> {
    use std::path::PathBuf;

    let user_data = crate::platform::data_dir().and_then(|dir| dir.parent().map(Path::to_path_buf));
    let system_data = std::env::var_os("XDG_DATA_DIRS")
        .filter(|dirs| !dirs.is_empty())
        .unwrap_or_else(|| "/usr/local/share:/usr/share".into());
    let entry = user_data
        .into_iter()
        .chain(std::env::split_paths(&system_data))
        .filter(|dir| dir.is_absolute())
        .map(|dir: PathBuf| dir.join("applications").join(format!("{APP_ID}.desktop")))
        .find(|entry| entry.is_file());
    if let Some(entry) = entry {
        match dispatch(Command::new("gio").arg("launch").arg(entry), message) {
            Ok(()) => return Ok(None),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return dispatch(Command::new("gtk-launch").arg(APP_ID), message)
                    .map(|()| None)
                    .map_err(install_error);
            }
            Err(e) => return Err(install_error(e)),
        }
    }
    spawn(&mut Command::new("mailcraft"), message)
        .map(Some)
        .map_err(install_error)
}

#[cfg(target_os = "windows")]
fn launch_installed(message: Option<&Path>) -> Result<Option<Child>, String> {
    let installed = ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"]
        .into_iter()
        .filter_map(std::env::var_os)
        .map(|dir| Path::new(&dir).join("MailCraft").join("mailcraft.exe"))
        .find(|path| path.is_file());
    let exe = installed
        .as_deref()
        .unwrap_or_else(|| Path::new("mailcraft.exe"));
    spawn(&mut Command::new(exe), message)
        .map(Some)
        .map_err(install_error)
}

fn install_error(error: io::Error) -> String {
    format!(
        "Couldn't open MailCraft ({error}). Install MailCraft or set OFFICECRAFT_MAILCRAFT to its executable."
    )
}
