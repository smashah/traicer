//! The native part of the Traicer app: a window, the menu, the system's password
//! store, opening at sign-in, and signed updates. Everything a person sees, and
//! everything that touches a chat, is in the program it starts (see `service`),
//! which is the same one the `traicer` command uses.

mod certificates;
mod service;
mod vault;
mod windows;

use service::Service;
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, RunEvent, WindowEvent,
};

/// Added when the computer opens Traicer at sign-in, so no window jumps up.
const HIDDEN: &str = "--hidden";

fn create_menu(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open Traicer", true, None::<&str>)?;
    let pause = MenuItem::with_id(app, "pause", "Pause recording", true, None::<&str>)?;
    let resume = MenuItem::with_id(app, "resume", "Carry on recording", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Traicer", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &pause, &resume, &quit])?;
    let mut tray = TrayIconBuilder::new().menu(&menu).tooltip("Traicer");
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

/// Earlier versions opened at sign-in without saying so. Renew it, so the window stays hidden.
fn renew_opening_at_login(app: &AppHandle) {
    use tauri_plugin_autostart::ManagerExt;

    let manager = app.autolaunch();
    if manager.is_enabled().unwrap_or(false) {
        let _ = manager.enable();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // No commands are registered on purpose: a page can't ask the native part for
    // anything. Only the program beside it can, and that isn't a web page.
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            windows::show(app);
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![HIDDEN]),
        ))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(Service::default())
        .setup(|app| {
            let handle = app.handle();
            create_menu(handle)?;
            windows::create(handle, !std::env::args().any(|argument| argument == HIDDEN))?;
            renew_opening_at_login(handle);
            if service::start(handle).is_err() {
                windows::show_failed(handle);
            }
            Ok(())
        })
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => windows::show(app),
            "pause" | "resume" => service::tell(app, event.id.as_ref()),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_window_event(|window, event| {
            // Closing the window leaves Traicer recording. Quit is in the menu.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("Traicer couldn't start")
        .run(|app, event| match event {
            RunEvent::Exit => service::stop(app),
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => windows::show(app),
            _ => {}
        });
}
