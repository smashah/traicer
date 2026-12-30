//! Traicer's own certificate, for tools that can only be recorded through a proxy.

use crate::vault;
use rcgen::{
    BasicConstraints, CertificateParams, DnType, ExtendedKeyUsagePurpose, IsCa, KeyPair,
    KeyUsagePurpose,
};
use std::{path::PathBuf, process::Command};

const CA_NAME: &str = "Traicer Local Capture CA";
const CA_CERT: &str = "proxy-ca-certificate";
const CA_KEY: &str = "proxy-ca-private-key";
const LEAF_CERT: &str = "proxy-leaf-certificate";
const LEAF_KEY: &str = "proxy-leaf-private-key";
const TRUST_JOURNAL: &str = "proxy-trust-journal-v1";

pub struct Leaf {
    pub certificate_pem: String,
    pub private_key_pem: String,
}

/// The certificate the recorder uses. It's made the first time it's needed.
pub fn leaf() -> Result<Leaf, String> {
    if let (Some(_), Some(certificate_pem), Some(private_key_pem)) = (
        vault::read(CA_CERT)?,
        vault::read(LEAF_CERT)?,
        vault::read(LEAF_KEY)?,
    ) {
        return Ok(Leaf {
            certificate_pem,
            private_key_pem,
        });
    }
    make()
}

fn make() -> Result<Leaf, String> {
    let failed = |_| "Traicer's certificate couldn't be made".to_owned();
    let mut ca_params = CertificateParams::new(Vec::new()).map_err(failed)?;
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    ca_params
        .distinguished_name
        .push(DnType::CommonName, CA_NAME);
    ca_params.key_usages = vec![
        KeyUsagePurpose::DigitalSignature,
        KeyUsagePurpose::KeyCertSign,
        KeyUsagePurpose::CrlSign,
    ];
    let ca_key = KeyPair::generate().map_err(failed)?;
    let ca_cert = ca_params.self_signed(&ca_key).map_err(failed)?;

    let mut leaf_params = CertificateParams::new(vec![
        "api.openai.com".to_owned(),
        "api.anthropic.com".to_owned(),
    ])
    .map_err(failed)?;
    leaf_params
        .distinguished_name
        .push(DnType::CommonName, "Traicer Selected Provider Endpoints");
    leaf_params.use_authority_key_identifier_extension = true;
    leaf_params.key_usages = vec![
        KeyUsagePurpose::DigitalSignature,
        KeyUsagePurpose::KeyEncipherment,
    ];
    leaf_params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    let leaf_key = KeyPair::generate().map_err(failed)?;
    let leaf_cert = leaf_params
        .signed_by(&leaf_key, &ca_cert, &ca_key)
        .map_err(failed)?;

    let leaf = Leaf {
        certificate_pem: leaf_cert.pem(),
        private_key_pem: leaf_key.serialize_pem(),
    };
    vault::write(CA_CERT, Some(&ca_cert.pem()))?;
    vault::write(CA_KEY, Some(&ca_key.serialize_pem()))?;
    vault::write(LEAF_CERT, Some(&leaf.certificate_pem))?;
    vault::write(LEAF_KEY, Some(&leaf.private_key_pem))?;
    Ok(leaf)
}

pub fn is_trusted() -> bool {
    matches!(vault::read(TRUST_JOURNAL), Ok(Some(_)))
}

pub fn set_trusted(trusted: bool) -> Result<(), String> {
    if trusted {
        leaf()?;
        trust()?;
        vault::write(TRUST_JOURNAL, Some(std::env::consts::OS))
    } else {
        distrust()?;
        vault::write(TRUST_JOURNAL, None)
    }
}

#[cfg(not(windows))]
fn home() -> Result<PathBuf, String> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| "The home folder couldn't be found".into())
}

fn trust() -> Result<(), String> {
    let certificate = vault::read(CA_CERT)?.ok_or("Traicer's certificate is missing")?;
    let path = std::env::temp_dir().join(format!("traicer-ca-{}.pem", uuid::Uuid::new_v4()));
    std::fs::write(&path, certificate).map_err(|_| "The certificate couldn't be written")?;
    #[cfg(target_os = "macos")]
    let status = home().map(|home| {
        Command::new("security")
            .args(["add-trusted-cert", "-r", "trustRoot", "-k"])
            .arg(home.join("Library/Keychains/login.keychain-db"))
            .arg(&path)
            .status()
    });
    #[cfg(target_os = "windows")]
    let status: Result<_, String> = Ok(Command::new("certutil")
        .args(["-user", "-addstore", "Root"])
        .arg(&path)
        .status());
    #[cfg(target_os = "linux")]
    let status = home().map(|home| {
        Command::new("certutil")
            .args(["-A", "-d"])
            .arg(format!("sql:{}/.pki/nssdb", home.display()))
            .args(["-n", CA_NAME, "-t", "C,,", "-i"])
            .arg(&path)
            .status()
    });
    let _ = std::fs::remove_file(&path);
    match status? {
        Ok(status) if status.success() => Ok(()),
        _ => Err("The computer didn't accept Traicer's certificate".into()),
    }
}

fn distrust() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let status = Command::new("security")
        .args(["delete-certificate", "-c", CA_NAME])
        .arg(home()?.join("Library/Keychains/login.keychain-db"))
        .status();
    #[cfg(target_os = "windows")]
    let status = Command::new("certutil")
        .args(["-user", "-delstore", "Root", CA_NAME])
        .status();
    #[cfg(target_os = "linux")]
    let status = Command::new("certutil")
        .args(["-D", "-d"])
        .arg(format!("sql:{}/.pki/nssdb", home()?.display()))
        .args(["-n", CA_NAME])
        .status();
    match status {
        Ok(status) if status.success() => Ok(()),
        _ => Err("The computer didn't remove Traicer's certificate".into()),
    }
}
