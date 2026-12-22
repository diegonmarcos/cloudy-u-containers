//! Trained classifier artifacts (#2217 plan 5.4): /data/classifiers/<name>/<version>.bin plus `current`.
//! The previous `keep_previous` versions are kept for rollback; at most `max_artifacts` names.

use crate::config::Classifiers as Decl;
use crate::errors::ApiError;
use c3_ml_core::classifier::Model;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

pub struct Store {
    root: PathBuf,
    decl: Decl,
    cache: Mutex<HashMap<(String, u64), Arc<Model>>>,
    write: Mutex<()>,
}

fn valid_name(n: &str) -> bool {
    !n.is_empty() && n.len() <= 64 && n.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

impl Store {
    pub fn new(root: PathBuf, decl: Decl) -> Store {
        let _ = std::fs::create_dir_all(&root);
        Store { root, decl, cache: Mutex::new(HashMap::new()), write: Mutex::new(()) }
    }
    pub fn max_bytes(&self) -> usize {
        self.decl.max_artifact_mb * 1024 * 1024
    }
    pub fn device_max_bytes(&self) -> usize {
        self.decl.device_max_bytes
    }

    pub fn names(&self) -> Vec<String> {
        let mut v: Vec<String> = std::fs::read_dir(&self.root)
            .map(|it| it.filter_map(|e| e.ok()).filter(|e| e.path().is_dir()).filter_map(|e| e.file_name().into_string().ok()).filter(|n| valid_name(n)).collect())
            .unwrap_or_default();
        v.sort();
        v
    }

    pub fn versions(&self, name: &str) -> Vec<u64> {
        let mut v: Vec<u64> = std::fs::read_dir(self.root.join(name))
            .map(|it| {
                it.filter_map(|e| e.ok())
                    .filter_map(|e| e.file_name().into_string().ok())
                    .filter_map(|f| f.strip_suffix(".bin").and_then(|x| x.parse().ok()))
                    .collect()
            })
            .unwrap_or_default();
        v.sort();
        v
    }

    pub fn current(&self, name: &str) -> Option<u64> {
        if !valid_name(name) {
            return None;
        }
        std::fs::read_to_string(self.root.join(name).join("current")).ok()?.trim().parse().ok()
    }

    pub fn load(&self, name: &str, version: Option<u64>) -> Option<Arc<Model>> {
        if !valid_name(name) {
            return None;
        }
        let v = match version {
            Some(v) => v,
            None => self.current(name)?,
        };
        if let Some(m) = self.cache.lock().unwrap().get(&(name.to_string(), v)) {
            return Some(m.clone());
        }
        let b = std::fs::read(self.root.join(name).join(format!("{v}.bin"))).ok()?;
        let m = Arc::new(Model::from_bytes(&b).ok()?);
        let mut c = self.cache.lock().unwrap();
        c.retain(|(n, _), _| n != name || self.versions(name).contains(&v));
        c.insert((name.to_string(), v), m.clone());
        Some(m)
    }

    /// Allocate the next version, enforcing the name limit. Returns the version to train.
    pub fn next_version(&self, name: &str) -> Result<u64, ApiError> {
        if !valid_name(name) {
            return Err(ApiError::BadRequest("name must be 1 to 64 characters of a-z, A-Z, 0-9, '-' or '_'".into()));
        }
        let names = self.names();
        if !names.iter().any(|n| n == name) && names.len() >= self.decl.max_artifacts {
            return Err(ApiError::Conflict(format!("the gateway already holds {} classifiers (max_artifacts)", names.len())));
        }
        Ok(self.versions(name).last().copied().unwrap_or(0) + 1)
    }

    pub fn save(&self, m: &Model, promote: bool) -> Result<usize, ApiError> {
        let _g = self.write.lock().unwrap();
        let dir = self.root.join(&m.header.name);
        std::fs::create_dir_all(&dir).map_err(|e| ApiError::Internal(format!("classifier dir: {}", e.kind())))?;
        let bytes = m.to_bytes();
        let path = dir.join(format!("{}.bin", m.header.version));
        if path.exists() {
            return Err(ApiError::Conflict(format!("version {} already exists", m.header.version)));
        }
        let tmp = dir.join(format!("{}.bin.tmp", m.header.version));
        std::fs::write(&tmp, &bytes).map_err(|e| ApiError::Internal(format!("artifact write: {}", e.kind())))?;
        std::fs::rename(&tmp, &path).map_err(|e| ApiError::Internal(format!("artifact rename: {}", e.kind())))?;
        if promote {
            self.set_current(&m.header.name, m.header.version)?;
        }
        self.retain(&m.header.name);
        Ok(bytes.len())
    }

    fn set_current(&self, name: &str, v: u64) -> Result<(), ApiError> {
        let dir = self.root.join(name);
        let tmp = dir.join("current.tmp");
        std::fs::write(&tmp, v.to_string()).map_err(|e| ApiError::Internal(format!("current write: {}", e.kind())))?;
        std::fs::rename(&tmp, dir.join("current")).map_err(|e| ApiError::Internal(format!("current rename: {}", e.kind())))
    }

    /// Keep the newest keep_previous + 1 versions and whatever is current.
    fn retain(&self, name: &str) {
        let cur = self.current(name);
        let vs = self.versions(name);
        let keep = self.decl.keep_previous + 1;
        if vs.len() <= keep {
            return;
        }
        for v in &vs[..vs.len() - keep] {
            if Some(*v) != cur {
                let _ = std::fs::remove_file(self.root.join(name).join(format!("{v}.bin")));
            }
        }
    }

    /// Serve the version before the current one.
    pub fn rollback(&self, name: &str) -> Result<(u64, u64), ApiError> {
        let _g = self.write.lock().unwrap();
        let cur = self.current(name).ok_or(ApiError::NotFound)?;
        let prev = self.versions(name).into_iter().filter(|v| *v < cur).last().ok_or_else(|| ApiError::Conflict(format!("{name} has no version before {cur}")))?;
        self.set_current(name, prev)?;
        Ok((cur, prev))
    }
}
