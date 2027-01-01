//! The provider key store (#2217 plan 6.1, decision 3): the owner enters the key once on the phone; the gateway seals
//! it with XChaCha20-Poly1305 under C3ML_KEK (32 bytes from SOPS) into /data/keys.sealed. The provider name is the
//! associated data, so a sealed blob cannot be moved to another provider. The memory copy is zeroized on replace and
//! on drop. The key appears in no log line, no error and no response; only its last four characters are reported.
//! C3ML_OPENROUTER_API_KEY (SOPS) is the bootstrap before the first app entry; an app-entered key wins.

use crate::errors::ApiError;
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;
use zeroize::{Zeroize, Zeroizing};

pub const PROVIDERS: &[&str] = &["openrouter", "artificialanalysis"];

#[derive(Serialize, Deserialize, Clone, Default)]
struct SealedFile {
    version: u32,
    providers: BTreeMap<String, SealedEntry>,
}
#[derive(Serialize, Deserialize, Clone)]
struct SealedEntry {
    nonce: String,
    ct: String,
    last4: String,
    set_at: u64,
}

struct Held {
    key: Zeroizing<String>,
    last4: String,
    source: &'static str,
    set_at: u64,
}

pub struct KeyStore {
    kek: Option<Zeroizing<[u8; 32]>>,
    path: Option<PathBuf>,
    app: Mutex<BTreeMap<String, Held>>,
    bootstrap: Mutex<BTreeMap<String, Held>>,
    pub load_error: Option<String>,
}

fn last4(k: &str) -> String {
    let c: Vec<char> = k.chars().collect();
    c[c.len().saturating_sub(4)..].iter().collect()
}

pub fn parse_kek(b64: &str) -> Result<Zeroizing<[u8; 32]>, String> {
    let mut raw = Zeroizing::new(B64.decode(b64.trim()).map_err(|_| "C3ML_KEK is not base64".to_string())?);
    if raw.len() != 32 {
        return Err(format!("C3ML_KEK decodes to {} bytes, not 32", raw.len()));
    }
    let mut k = Zeroizing::new([0u8; 32]);
    k.copy_from_slice(&raw);
    raw.zeroize();
    Ok(k)
}

impl KeyStore {
    /// `bootstrap`: provider -> key from the environment (already removed from the process environment).
    pub fn open(kek: Option<Zeroizing<[u8; 32]>>, path: Option<PathBuf>, bootstrap: BTreeMap<String, Zeroizing<String>>) -> KeyStore {
        let mut ks = KeyStore { kek, path, app: Mutex::new(BTreeMap::new()), bootstrap: Mutex::new(BTreeMap::new()), load_error: None };
        {
            let mut b = ks.bootstrap.lock().unwrap();
            for (p, k) in bootstrap {
                if !k.trim().is_empty() {
                    let l4 = last4(&k);
                    b.insert(p, Held { key: k, last4: l4, source: "sops", set_at: 0 });
                }
            }
        }
        if let (Some(kek), Some(path)) = (ks.kek.as_ref(), ks.path.as_ref()) {
            if let Ok(s) = std::fs::read_to_string(path) {
                match serde_json::from_str::<SealedFile>(&s) {
                    Err(_) => ks.load_error = Some("keys.sealed is not readable JSON".into()),
                    Ok(f) => {
                        let cipher = XChaCha20Poly1305::new(kek.as_ref().into());
                        let mut app = ks.app.lock().unwrap();
                        for (p, e) in f.providers {
                            let nonce = B64.decode(&e.nonce).ok();
                            let ct = B64.decode(&e.ct).ok();
                            match (nonce, ct) {
                                (Some(n), Some(ct)) if n.len() == 24 => {
                                    match cipher.decrypt(XNonce::from_slice(&n), Payload { msg: &ct, aad: p.as_bytes() }) {
                                        Ok(pt) => {
                                            let key = Zeroizing::new(String::from_utf8(pt).unwrap_or_default());
                                            app.insert(p, Held { key, last4: e.last4, source: "app", set_at: e.set_at });
                                        }
                                        Err(_) => ks.load_error = Some(format!("the sealed {p} key does not open with this C3ML_KEK")),
                                    }
                                }
                                _ => ks.load_error = Some(format!("the sealed {p} entry is malformed")),
                            }
                        }
                    }
                }
            }
        }
        ks
    }

    pub fn has_kek(&self) -> bool {
        self.kek.is_some()
    }

    /// The key to send upstream: the app-entered one first, else the SOPS bootstrap.
    pub fn get(&self, provider: &str) -> Option<Zeroizing<String>> {
        if let Some(h) = self.app.lock().unwrap().get(provider) {
            return Some(h.key.clone());
        }
        self.bootstrap.lock().unwrap().get(provider).map(|h| h.key.clone())
    }

    pub fn status(&self) -> Value {
        let app = self.app.lock().unwrap();
        let boot = self.bootstrap.lock().unwrap();
        let rows: Vec<Value> = PROVIDERS
            .iter()
            .map(|p| {
                let h = app.get(*p).or_else(|| boot.get(*p));
                match h {
                    Some(h) => json!({ "provider": p, "held": true, "last4": h.last4, "source": h.source,
                                       "set_at": if h.set_at > 0 { json!(h.set_at) } else { Value::Null },
                                       "bootstrap_held": boot.contains_key(*p) }),
                    None => json!({ "provider": p, "held": false, "last4": null, "source": null, "set_at": null, "bootstrap_held": false }),
                }
            })
            .collect();
        json!({ "providers": rows, "sealing": if self.kek.is_some() { "xchacha20poly1305 under C3ML_KEK" } else { "unavailable: no C3ML_KEK" } })
    }

    fn persist(&self, app: &BTreeMap<String, Held>) -> Result<(), ApiError> {
        let (Some(kek), Some(path)) = (self.kek.as_ref(), self.path.as_ref()) else {
            return Err(ApiError::NoKek);
        };
        let cipher = XChaCha20Poly1305::new(kek.as_ref().into());
        let mut f = SealedFile { version: 1, providers: BTreeMap::new() };
        for (p, h) in app {
            let mut n = [0u8; 24];
            rand::thread_rng().fill_bytes(&mut n);
            let ct = cipher
                .encrypt(XNonce::from_slice(&n), Payload { msg: h.key.as_bytes(), aad: p.as_bytes() })
                .map_err(|_| ApiError::Internal("seal failed".into()))?;
            f.providers.insert(p.clone(), SealedEntry { nonce: B64.encode(n), ct: B64.encode(ct), last4: h.last4.clone(), set_at: h.set_at });
        }
        let tmp = path.with_extension("sealed.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(&f).unwrap()).map_err(|e| ApiError::Internal(format!("keys write: {}", e.kind())))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
        }
        std::fs::rename(&tmp, path).map_err(|e| ApiError::Internal(format!("keys rename: {}", e.kind())))?;
        Ok(())
    }

    pub fn put(&self, provider: &str, key: Zeroizing<String>, now: u64) -> Result<Value, ApiError> {
        if !PROVIDERS.contains(&provider) {
            return Err(ApiError::NotFound);
        }
        if self.kek.is_none() {
            return Err(ApiError::NoKek);
        }
        let k = key.trim();
        if k.len() < 8 || k.len() > 512 || k.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return Err(ApiError::BadRequest("the key must be 8 to 512 characters with no spaces".into()));
        }
        let mut app = self.app.lock().unwrap();
        let held = Held { key: Zeroizing::new(k.to_string()), last4: last4(k), source: "app", set_at: now };
        let prev = app.insert(provider.to_string(), held);
        if let Err(e) = self.persist(&app) {
            match prev {
                Some(p) => {
                    app.insert(provider.to_string(), p);
                }
                None => {
                    app.remove(provider);
                }
            }
            return Err(e);
        }
        drop(prev); // zeroized
        Ok(json!({ "provider": provider, "held": true, "last4": last4(k), "source": "app", "set_at": now }))
    }

    pub fn delete(&self, provider: &str) -> Result<Value, ApiError> {
        if !PROVIDERS.contains(&provider) {
            return Err(ApiError::NotFound);
        }
        let mut app = self.app.lock().unwrap();
        let removed = app.remove(provider).is_some();
        if removed && self.kek.is_some() {
            self.persist(&app)?;
        }
        Ok(json!({ "provider": provider, "removed": removed, "bootstrap_still_held": self.bootstrap.lock().unwrap().contains_key(provider) }))
    }
}
