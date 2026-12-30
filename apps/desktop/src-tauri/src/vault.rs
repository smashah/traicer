//! Traicer's secrets, in the system's own password store.

const SERVICE: &str = "market.traice.traicer";
const MISSING: &str = "The system's password store isn't available";

/// The names the app may use. Anything else is refused.
pub const APP_KEYS: [&str; 7] = [
    "capture-config-v1",
    "device-signing-private-key",
    "marketplace-credential",
    "storage-secret-access-key",
    "trace-wrapping-key",
    "settings-v2",
    "storage-access-v2",
];

/// A plain file instead of the password store, so a test build can't touch real secrets.
#[cfg(debug_assertions)]
mod test_store {
    use serde_json::{Map, Value};
    use std::{path::PathBuf, sync::Mutex};

    static LOCK: Mutex<()> = Mutex::new(());

    pub fn path() -> Option<PathBuf> {
        std::env::var_os("TRAICER_TEST_VAULT").map(PathBuf::from)
    }

    fn load(path: &PathBuf) -> Map<String, Value> {
        std::fs::read_to_string(path)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default()
    }

    pub fn read(path: &PathBuf, key: &str) -> Option<String> {
        let _guard = LOCK.lock().ok()?;
        load(path)
            .get(key)
            .and_then(Value::as_str)
            .map(str::to_owned)
    }

    pub fn write(path: &PathBuf, key: &str, value: Option<&str>) -> Result<(), String> {
        let _guard = LOCK.lock().map_err(|_| super::MISSING)?;
        let mut values = load(path);
        match value {
            Some(value) => values.insert(key.into(), value.into()),
            None => values.remove(key),
        };
        std::fs::write(path, Value::Object(values).to_string()).map_err(|_| super::MISSING.into())
    }
}

fn entry(key: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, key).map_err(|_| MISSING.into())
}

pub fn read(key: &str) -> Result<Option<String>, String> {
    #[cfg(debug_assertions)]
    if let Some(path) = test_store::path() {
        return Ok(test_store::read(&path, key));
    }
    match entry(key)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err(MISSING.into()),
    }
}

/// `None` removes it.
pub fn write(key: &str, value: Option<&str>) -> Result<(), String> {
    #[cfg(debug_assertions)]
    if let Some(path) = test_store::path() {
        return test_store::write(&path, key, value);
    }
    let result = match value {
        Some(value) => entry(key)?.set_password(value),
        None => match entry(key)?.delete_credential() {
            Err(keyring::Error::NoEntry) => Ok(()),
            other => other,
        },
    };
    result.map_err(|_| "The system's password store didn't accept that".into())
}
