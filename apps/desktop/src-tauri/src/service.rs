//! Runs Traicer's own program beside the window, and answers what it asks for.
//!
//! The two talk through the program's input and output, one line of JSON at a
//! time. No other program can listen in, and nothing here is written to a log.

use crate::{certificates, vault, windows};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    io::{BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{path::BaseDirectory, AppHandle, Manager};

const RESTART_WINDOW: Duration = Duration::from_secs(5 * 60);
const RESTART_LIMIT: usize = 3;
const CLOSE_WAIT: Duration = Duration::from_secs(15);

type Input = Arc<Mutex<Option<ChildStdin>>>;

#[derive(Default)]
struct Running {
    child: Option<Child>,
    input: Input,
    is_closing: bool,
    starts: VecDeque<Instant>,
}

#[derive(Default)]
pub struct Service(Mutex<Running>);

#[derive(Deserialize)]
struct Message {
    event: Option<String>,
    id: Option<u64>,
    method: Option<String>,
    url: Option<String>,
    #[serde(default)]
    value: Value,
}

#[derive(Deserialize)]
struct VaultWrite {
    key: String,
    value: Option<String>,
}

/// Lets the program start again after a crash, but not over and over.
fn may_start(starts: &mut VecDeque<Instant>, now: Instant) -> bool {
    while starts
        .front()
        .is_some_and(|started| now.duration_since(*started) > RESTART_WINDOW)
    {
        starts.pop_front();
    }
    if starts.len() >= RESTART_LIMIT {
        return false;
    }
    starts.push_back(now);
    true
}

fn program(app: &AppHandle) -> Result<PathBuf, String> {
    #[cfg(debug_assertions)]
    if let Some(path) = std::env::var_os("TRAICER_SERVICE_PATH") {
        return Ok(PathBuf::from(path));
    }
    let file = if cfg!(windows) {
        "traicer-daemon.exe"
    } else {
        "traicer-daemon"
    };
    if let Some(adjacent) = std::env::current_exe()
        .ok()
        .and_then(|current| current.parent().map(|folder| folder.join(file)))
        .filter(|path| path.is_file())
    {
        return Ok(adjacent);
    }
    app.path()
        .resolve(file, BaseDirectory::Resource)
        .map_err(|_| "Part of Traicer is missing".into())
}

fn send(input: &Input, message: &Value) {
    if let Ok(mut input) = input.lock() {
        if let Some(input) = input.as_mut() {
            let _ = writeln!(input, "{message}").and_then(|()| input.flush());
        }
    }
}

/// The folder earlier versions used, so their saved traces and settings carry on.
fn directory(app: &AppHandle) -> Result<PathBuf, String> {
    let directory = app
        .path()
        .app_data_dir()
        .map_err(|_| "Traicer's folder couldn't be found")?
        .join("runtime");
    std::fs::create_dir_all(&directory).map_err(|_| "Traicer's folder couldn't be made")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))
            .map_err(|_| "Traicer's folder couldn't be made private")?;
    }
    Ok(directory)
}

pub fn start(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<Service>();
    let mut running = state.0.lock().map_err(|_| "Traicer is busy")?;
    if running.is_closing || running.child.is_some() {
        return Ok(());
    }
    if !may_start(&mut running.starts, Instant::now()) {
        return Err("Traicer closed unexpectedly several times".into());
    }
    let directory = directory(app)?;
    let mut command = Command::new(program(app)?);
    command
        .arg("app")
        .arg(&directory)
        .arg(app.package_info().version.to_string())
        .current_dir(&directory)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // Without this, a black console window opens beside Traicer.
        command.creation_flags(0x0800_0000);
    }
    let mut child = command.spawn().map_err(|_| "Traicer couldn't start")?;
    let output = child.stdout.take().ok_or("Traicer couldn't start")?;
    let input: Input = Arc::new(Mutex::new(child.stdin.take()));
    running.input = Arc::clone(&input);
    running.child = Some(child);
    drop(running);

    let handle = app.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(output).lines() {
            let Ok(line) = line else { break };
            if let Ok(message) = serde_json::from_str::<Message>(&line) {
                receive(&handle, &input, message);
            }
        }
        ended(&handle);
    });
    Ok(())
}

fn receive(app: &AppHandle, input: &Input, message: Message) {
    if message.event.as_deref() == Some("storage-return") {
        windows::show(app);
        return;
    }
    if let (Some("ready"), Some(url)) = (message.event.as_deref(), message.url.as_deref()) {
        windows::show_app(app, url);
        return;
    }
    let (Some(id), Some(method)) = (message.id, message.method) else {
        return;
    };
    let app = app.clone();
    let input = Arc::clone(input);
    // The password store can wait for the person to allow it, and an update has to
    // download, so neither may hold up the next question.
    tauri::async_runtime::spawn(async move {
        let answer = match method.as_str() {
            "update_check" => update_check(&app).await,
            "update_install" => update_install(&app).await,
            _ => {
                let handle = app.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    answer(&handle, &method, message.value)
                })
                .await
                .unwrap_or_else(|_| Err("Traicer couldn't do that".into()))
            }
        };
        send(
            &input,
            &match answer {
                Ok(result) => json!({ "id": id, "result": result }),
                Err(error) => json!({ "error": error, "id": id }),
            },
        );
    });
}

fn answer(app: &AppHandle, method: &str, value: Value) -> Result<Value, String> {
    use tauri_plugin_autostart::ManagerExt;

    let invalid = "Traicer doesn't know how to do that";
    match method {
        "vault_read" => {
            let key = value.as_str().ok_or(invalid)?;
            if !vault::APP_KEYS.contains(&key) {
                return Err(invalid.into());
            }
            Ok(json!(vault::read(key)?))
        }
        "vault_write" => {
            let VaultWrite { key, value } = serde_json::from_value(value).map_err(|_| invalid)?;
            if !vault::APP_KEYS.contains(&key.as_str()) {
                return Err(invalid.into());
            }
            vault::write(&key, value.as_deref())?;
            Ok(Value::Null)
        }
        "certificates" => {
            let leaf = certificates::leaf()?;
            Ok(json!({
                "certificatePem": leaf.certificate_pem,
                "privateKeyPem": leaf.private_key_pem,
            }))
        }
        "certificate_trusted" => Ok(json!(certificates::is_trusted())),
        "set_certificate_trusted" => {
            certificates::set_trusted(value.as_bool().ok_or(invalid)?)?;
            Ok(Value::Null)
        }
        "opens_at_login" => app
            .autolaunch()
            .is_enabled()
            .map(|enabled| json!(enabled))
            .map_err(|_| "Your computer didn't say if Traicer opens by itself".into()),
        "set_opens_at_login" => {
            let manager = app.autolaunch();
            if value.as_bool().ok_or(invalid)? {
                manager.enable()
            } else {
                manager.disable()
            }
            .map(|()| Value::Null)
            .map_err(|_| "Your computer didn't allow that change".into())
        }
        _ => Err(invalid.into()),
    }
}

async fn find_update(app: &AppHandle) -> Result<Option<tauri_plugin_updater::Update>, String> {
    use tauri_plugin_updater::UpdaterExt;

    let failed = "Traicer couldn't check for updates";
    app.updater()
        .map_err(|_| failed)?
        .check()
        .await
        .map_err(|_| failed.into())
}

async fn update_check(app: &AppHandle) -> Result<Value, String> {
    Ok(json!(find_update(app).await?.map(|update| update.version)))
}

async fn update_install(app: &AppHandle) -> Result<Value, String> {
    let update = find_update(app)
        .await?
        .ok_or("You have the newest version")?;
    let bytes = update
        .download(|_, _| {}, || {})
        .await
        .map_err(|_| "The update couldn't be downloaded")?;
    let handle = app.clone();
    // Windows replaces files that are in use only after they're let go.
    tauri::async_runtime::spawn_blocking(move || stop(&handle))
        .await
        .map_err(|_| "The update couldn't be installed")?;
    if update.install(bytes).is_err() {
        if let Ok(mut running) = app.state::<Service>().0.lock() {
            running.is_closing = false;
        }
        let _ = start(app);
        return Err("The update couldn't be installed".into());
    }
    app.restart()
}

/// The program stopped. Unless it was told to, start it again.
fn ended(app: &AppHandle) {
    let is_closing = {
        let state = app.state::<Service>();
        let Ok(mut running) = state.0.lock() else {
            return;
        };
        if running.is_closing {
            true
        } else {
            if let Some(mut child) = running.child.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
            false
        }
    };
    if !is_closing {
        windows::show_loading(app);
        if start(app).is_err() {
            windows::show_failed(app);
        }
    }
}

/// Passes on what someone chose in the menu.
pub fn tell(app: &AppHandle, event: &str) {
    if let Ok(running) = app.state::<Service>().0.lock() {
        send(&running.input, &json!({ "event": event }));
    }
}

/// Closes the program, and gives a recording that is being saved time to finish.
pub fn stop(app: &AppHandle) {
    let state = app.state::<Service>();
    let child = {
        let Ok(mut running) = state.0.lock() else {
            return;
        };
        running.is_closing = true;
        send(&running.input, &json!({ "event": "quit" }));
        if let Ok(mut input) = running.input.lock() {
            input.take();
        }
        running.child.take()
    };
    let Some(mut child) = child else { return };
    let deadline = Instant::now() + CLOSE_WAIT;
    while Instant::now() < deadline {
        if !matches!(child.try_wait(), Ok(None)) {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(test)]
mod tests {
    use super::{may_start, Message, RESTART_WINDOW};
    use std::{collections::VecDeque, time::Instant};

    #[test]
    fn a_program_that_keeps_crashing_is_left_alone_for_a_while() {
        let now = Instant::now();
        let mut starts = VecDeque::new();
        for _ in 0..3 {
            assert!(may_start(&mut starts, now));
        }
        assert!(!may_start(&mut starts, now));
        assert!(may_start(
            &mut starts,
            now + RESTART_WINDOW + std::time::Duration::from_secs(1)
        ));
    }

    #[test]
    fn reads_questions_and_events() {
        let question: Message =
            serde_json::from_str(r#"{"id":1,"method":"vault_read","value":"settings-v2"}"#)
                .expect("a question");
        assert_eq!(question.id, Some(1));
        assert_eq!(question.value, "settings-v2");
        let event: Message =
            serde_json::from_str(r#"{"event":"ready","url":"http://127.0.0.1:1/"}"#)
                .expect("an event");
        assert_eq!(event.event.as_deref(), Some("ready"));
    }
}
