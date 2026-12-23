//! #2228 services the fleet declares held out of Ship (`build.ship_hold` in build.json: a shadow Go port, a superseded
//! server, a service behind a disk gate). Their containers and routes are expected to be absent, so they are listed as
//! held, never counted as down. A name or domain a shipped service also declares is still checked.

use std::collections::HashSet;

#[derive(Default)]
pub struct Held {
    pub containers: HashSet<String>,
    /// #2133 declared `on_demand: true`: stopped while idle is its normal state, so an exited one is not an issue.
    pub on_demand: HashSet<String>,
    names: HashSet<String>,
    hosts: HashSet<String>,
}

impl Held {
    pub fn from_declarations(all: &[serde_json::Value]) -> Held {
        let (mut held, mut live) = (Held::default(), Held::default());
        for bj in all {
            let is_held = bj["build"]["ship_hold"].as_str().is_some_and(|r| !r.is_empty());
            let into = if is_held { &mut held } else { &mut live };
            if let Some(n) = bj["name"].as_str() {
                into.names.insert(n.to_string());
            }
            if let Some(d) = bj["domain"].as_str() {
                into.hosts.insert(d.to_string());
            }
            if let Some(cts) = bj["containers"].as_object() {
                into.containers.extend(cts.values().filter_map(|c| c["container_name"].as_str().map(String::from)));
            }
        }
        held.on_demand = all
            .iter()
            .filter_map(|bj| bj["containers"].as_object())
            .flat_map(|cts| cts.values())
            .filter(|c| c["on_demand"].as_bool() == Some(true))
            .filter_map(|c| c["container_name"].as_str().map(String::from))
            .collect();
        held.containers.retain(|c| !live.containers.contains(c));
        held.names.retain(|n| !live.names.contains(n));
        held.hosts.retain(|h| !live.hosts.contains(h));
        held
    }

    /// Reads `$CLOUD_REPO_DIR/a_solutions/*/build.json`; nothing is held when that tree is not there.
    pub fn load() -> Held {
        let root = std::env::var("CLOUD_REPO_DIR").unwrap_or_default();
        let all: Vec<serde_json::Value> = std::fs::read_dir(std::path::Path::new(&root).join("a_solutions"))
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| std::fs::read_to_string(e.path().join("build.json")).ok())
            .filter_map(|t| serde_json::from_str(&t).ok())
            .collect();
        Held::from_declarations(&all)
    }

    /// A probed host of a held service: its declared domain or its derived `c3-<name>.` route.
    pub fn host(&self, host: &str) -> bool {
        self.hosts.contains(host) || self.names.iter().any(|n| host.starts_with(&format!("c3-{n}.")))
    }
}

/// Why a declared container that `docker ps -a` does not list is expected to be missing; None = it is an outage.
/// A completed init job is removed by the prune (umami-setup was reported "missing from VM" as Critical).
pub fn expected_absent(on_demand: bool, init_job: bool, held: bool) -> Option<&'static str> {
    if on_demand {
        Some("stopped (on-demand)")
    } else if init_job {
        Some("init job, not kept")
    } else if held {
        Some("held, not shipped")
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::{expected_absent, Held};
    use serde_json::json;

    #[test]
    fn held_absences_are_only_the_declared_ones() {
        assert_eq!(expected_absent(true, false, false), Some("stopped (on-demand)"));
        assert_eq!(expected_absent(false, true, false), Some("init job, not kept"));
        assert_eq!(expected_absent(false, false, true), Some("held, not shipped"));
        assert_eq!(expected_absent(false, false, false), None);
        let h = Held::from_declarations(&[json!({"name": "e", "containers": {
            "front": {"container_name": "front"}, "app": {"container_name": "model", "on_demand": true}}})]);
        assert!(h.on_demand.contains("model") && !h.on_demand.contains("front"));
    }

    #[test]
    fn only_what_is_declared_held_and_not_also_shipped() {
        let h = Held::from_declarations(&[
            json!({"name": "sync", "domain": "p.example", "build": {"ship_hold": "never buildable"}, "containers": {"app": {"container_name": "sync"}}}),
            json!({"name": "old", "domain": "drive.example", "build": {"ship_hold": "superseded"}, "containers": {"app": {"container_name": "old"}}}),
            json!({"name": "new", "domain": "drive.example", "containers": {"app": {"container_name": "new"}}}),
        ]);
        assert!(h.containers.contains("sync") && h.containers.contains("old") && !h.containers.contains("new"));
        assert!(h.host("p.example") && h.host("c3-sync.example"));
        assert!(!h.host("drive.example") && !h.host("c3-new.example") && !h.host("q.example"));
    }
}
