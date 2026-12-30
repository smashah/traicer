//! Traicer's one window. It shows the page the program beside it serves on this computer.

use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder};

const WINDOW: &str = "main";
const LOADING: &str = "index.html";
const FAILED: &str = "failed.html";

/// Pages that came with the app, and pages on this computer. Nothing on the internet:
/// those open in the person's own browser instead.
fn may_open(url: &Url) -> bool {
    match url.scheme() {
        "tauri" | "blob" => true,
        "about" => url.as_str() == "about:blank",
        "http" | "https" => match url.host_str() {
            Some("tauri.localhost") => true,
            Some("127.0.0.1") => url.scheme() == "http" && url.port().is_some(),
            _ => false,
        },
        _ => false,
    }
}

pub fn create(app: &AppHandle, visible: bool) -> tauri::Result<()> {
    WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::App(LOADING.into()))
        .title("Traicer")
        .inner_size(1180.0, 800.0)
        .min_inner_size(380.0, 520.0)
        .visible(visible)
        .on_navigation(may_open)
        .on_download(|_, _| true)
        .build()?;
    Ok(())
}

pub fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(WINDOW) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn go(app: &AppHandle, url: Url) {
    if let Some(window) = app.get_webview_window(WINDOW) {
        let _ = window.navigate(url);
    }
}

pub fn show_app(app: &AppHandle, url: &str) {
    if let Some(url) = Url::parse(url)
        .ok()
        .filter(|url| url.host_str() == Some("127.0.0.1"))
    {
        go(app, url);
    }
}

fn bundled(page: &str) -> Option<Url> {
    let base = if cfg!(windows) {
        "http://tauri.localhost/"
    } else {
        "tauri://localhost/"
    };
    Url::parse(base).ok()?.join(page).ok()
}

pub fn show_loading(app: &AppHandle) {
    if let Some(url) = bundled(LOADING) {
        go(app, url);
    }
}

pub fn show_failed(app: &AppHandle) {
    if let Some(url) = bundled(FAILED) {
        go(app, url);
    }
}

#[cfg(test)]
mod tests {
    use super::may_open;
    use tauri::Url;

    #[test]
    fn the_window_only_shows_pages_from_this_computer() {
        let allowed = |url: &str| may_open(&Url::parse(url).expect("an address"));
        assert!(allowed("http://127.0.0.1:50123/#ticket=abc"));
        assert!(allowed("tauri://localhost/index.html"));
        assert!(allowed("http://tauri.localhost/failed.html"));
        for refused in [
            "https://example.com/",
            "http://127.0.0.1.example.com:80/",
            "https://127.0.0.1:443/",
            "http://localhost:3000/",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,hello",
        ] {
            assert!(!allowed(refused), "{refused}");
        }
    }
}
