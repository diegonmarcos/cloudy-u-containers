//! The module switches: defaults from build.json, runtime overrides in
//! `<data>/switches.json` (written only through `PUT /v1/switches`). OFF means
//! the module does no work at all; its JMAP token stays where it was, so
//! switching it back on catches up from there.

use anyhow::{bail, Context, Result};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq)]
pub struct Switches {
    pub on: BTreeMap<String, bool>,
    path: PathBuf,
}

impl Switches {
    /// Every module gets a value: the override, else the declared default,
    /// else OFF (a module nobody switched on spends nothing).
    pub fn load(data_dir: &Path, defaults_json: &str) -> Result<Self> {
        let defaults: BTreeMap<String, bool> =
            serde_json::from_str(defaults_json).context("MAIL_INTEL_SWITCHES is not a {module: bool} object")?;
        for k in defaults.keys() {
            if !crate::MODULES.contains(&k.as_str()) {
                bail!("declared switch for unknown module {k:?}");
            }
        }
        let path = data_dir.join("switches.json");
        let overrides: BTreeMap<String, bool> = match std::fs::read_to_string(&path) {
            Ok(raw) => serde_json::from_str(&raw).with_context(|| format!("{} is not a {{module: bool}} object", path.display()))?,
            Err(_) => BTreeMap::new(),
        };
        let mut on = BTreeMap::new();
        for m in crate::MODULES {
            let v = overrides.get(*m).or_else(|| defaults.get(*m)).copied().unwrap_or(false);
            on.insert(m.to_string(), v);
        }
        Ok(Self { on, path })
    }

    pub fn is_on(&self, module: &str) -> bool {
        self.on.get(module).copied().unwrap_or(false)
    }

    /// Apply a partial update and persist it. Unknown module names are refused
    /// as a whole (nothing is written).
    pub fn update(&mut self, patch: &BTreeMap<String, bool>) -> Result<()> {
        for k in patch.keys() {
            if !crate::MODULES.contains(&k.as_str()) {
                bail!("unknown module {k:?}");
            }
        }
        let mut next = self.on.clone();
        next.extend(patch.iter().map(|(k, v)| (k.clone(), *v)));
        let tmp = self.path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(&next)?).with_context(|| format!("writing {}", tmp.display()))?;
        std::fs::rename(&tmp, &self.path).with_context(|| format!("replacing {}", self.path.display()))?;
        self.on = next;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_overrides_and_off_by_default() {
        let dir = tempfile::tempdir().unwrap();
        let s = Switches::load(dir.path(), r#"{"search_graph": true}"#).unwrap();
        assert!(s.is_on("search_graph"));
        assert!(!s.is_on("folders_tier1"), "an undeclared module is OFF");
        assert!(!s.is_on("folders_tier2"));
        let mut s = s;
        s.update(&[("folders_tier1".to_string(), true)].into_iter().collect()).unwrap();
        let again = Switches::load(dir.path(), r#"{"search_graph": true}"#).unwrap();
        assert!(again.is_on("folders_tier1"), "an override survives a restart");
    }

    #[test]
    fn unknown_modules_are_refused_whole() {
        let dir = tempfile::tempdir().unwrap();
        assert!(Switches::load(dir.path(), r#"{"tier3": true}"#).is_err());
        let mut s = Switches::load(dir.path(), "{}").unwrap();
        let bad: BTreeMap<String, bool> = [("search_graph".to_string(), true), ("nope".to_string(), true)].into_iter().collect();
        assert!(s.update(&bad).is_err());
        assert!(!s.is_on("search_graph"), "nothing of a refused patch is applied");
    }
}
