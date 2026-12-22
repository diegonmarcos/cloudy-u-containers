//! Switches (#2217 plan 6.4): the global external-call switch, per service, per expert. Declared defaults in
//! build.json; runtime overrides in /data/switches.json through the admin API. OFF answers switched_off, always.

use crate::config::SwitchDecl;
use crate::errors::ApiError;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Overrides {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_calls: Option<bool>,
    #[serde(default)]
    pub services: BTreeMap<String, bool>,
    #[serde(default)]
    pub experts: BTreeMap<String, bool>,
}

pub struct Switches {
    declared: SwitchDecl,
    overrides: Mutex<Overrides>,
    path: Option<PathBuf>,
}

impl Switches {
    pub fn new(declared: SwitchDecl, path: Option<PathBuf>) -> Switches {
        let overrides = path
            .as_ref()
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|s| serde_json::from_str::<Overrides>(&s).ok())
            .unwrap_or_default();
        Switches { declared, overrides: Mutex::new(overrides), path }
    }
    pub fn external(&self) -> bool {
        self.overrides.lock().unwrap().external_calls.unwrap_or(self.declared.external_calls)
    }
    pub fn service(&self, id: &str) -> bool {
        let o = self.overrides.lock().unwrap();
        o.services.get(id).copied().or_else(|| self.declared.services.get(id).copied()).unwrap_or(true)
    }
    pub fn expert(&self, id: &str) -> bool {
        let o = self.overrides.lock().unwrap();
        o.experts.get(id).copied().or_else(|| self.declared.experts.get(id).copied()).unwrap_or(true)
    }
    pub fn check_external(&self, service: &str) -> Result<(), ApiError> {
        if !self.external() {
            return Err(ApiError::SwitchedOff("external calls (global switch)".into()));
        }
        if !self.service(service) {
            return Err(ApiError::SwitchedOff(format!("service {service}")));
        }
        Ok(())
    }
    pub fn check_local(&self, service: &str, expert: &str) -> Result<(), ApiError> {
        if !self.service(service) {
            return Err(ApiError::SwitchedOff(format!("service {service}")));
        }
        if !self.expert(expert) {
            return Err(ApiError::SwitchedOff(format!("expert {expert}")));
        }
        Ok(())
    }
    pub fn apply(&self, body: &Value, services: &[String], experts: &[String]) -> Result<(), ApiError> {
        let upd: Overrides = serde_json::from_value(body.clone()).map_err(|e| ApiError::BadRequest(format!("switches: {e}")))?;
        for k in upd.services.keys() {
            if !services.contains(k) {
                return Err(ApiError::BadRequest(format!("service {k} is not declared")));
            }
        }
        for k in upd.experts.keys() {
            if !experts.contains(k) {
                return Err(ApiError::BadRequest(format!("expert {k} is not declared")));
            }
        }
        let mut o = self.overrides.lock().unwrap();
        if let Some(e) = upd.external_calls {
            o.external_calls = Some(e);
        }
        o.services.extend(upd.services);
        o.experts.extend(upd.experts);
        if let Some(p) = &self.path {
            let tmp = p.with_extension("json.tmp");
            std::fs::write(&tmp, serde_json::to_vec_pretty(&*o).unwrap()).map_err(|e| ApiError::Internal(format!("switches write: {e}")))?;
            std::fs::rename(&tmp, p).map_err(|e| ApiError::Internal(format!("switches rename: {e}")))?;
        }
        Ok(())
    }
    pub fn report(&self, services: &[String], experts: &[String]) -> Value {
        json!({
            "external_calls": self.external(),
            "services": services.iter().map(|s| (s.clone(), json!(self.service(s)))).collect::<serde_json::Map<_, _>>(),
            "experts": experts.iter().map(|s| (s.clone(), json!(self.expert(s)))).collect::<serde_json::Map<_, _>>(),
            "overrides": *self.overrides.lock().unwrap(),
        })
    }
}
