//! What the probes aim at, read from the fleet declarations (_cloud-data-consolidated.json, build-notify.json) instead of names
//! written into the probes: a retired container or a moved instance changes the declaration, not this crate (#2067 #2221).

use reports_common::context::find_cloud_data_file;
use serde_json::Value;

/// The service that serves mail tooling over MCP (successor of cloud-mail-mcp) and the one that holds the cloud CLIs.
pub const MAIL_TOOLS_SERVICE: &str = "cloudy-apps-communication-mcp";
pub const CLOUD_CLI_SERVICE: &str = "cloud-infra-mcp";

fn read(name: &str) -> Value {
    find_cloud_data_file(name)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or(Value::Null)
}

pub fn consolidated() -> Value {
    read("_cloud-data-consolidated.json")
}

fn safe(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "._:/-".contains(c))
}

/// The declared container of a service (its name when the declaration cannot be read, so the probe fails naming it).
pub fn container_of(data: &Value, service: &str) -> String {
    data["services"][service]["containers"]
        .as_object()
        .and_then(|m| m.values().find_map(|v| v["container_name"].as_str()))
        .filter(|n| safe(n))
        .unwrap_or(service)
        .to_string()
}

/// The status probe of one container. The remote login shell is fish, which rejects a bare `$` before a space, so the
/// anchored name is quoted.
pub fn status_line(container: &str) -> String {
    format!(r#"docker ps --filter name='^{container}$' --format '{{{{.Status}}}}' 2>/dev/null || echo "NOT FOUND""#)
}

/// The provider CLI call that prints the lifecycle state of the VM with this ssh alias, from its declared instance.
pub fn state_command(data: &Value, alias: &str) -> Option<String> {
    let vm = data["vms"].as_object()?.values().find(|v| v["ssh_alias"] == alias)?;
    if let (Some(name), Some(zone)) = (vm["gcloud_instance"].as_str(), vm["gcloud_zone"].as_str()) {
        return (safe(name) && safe(zone))
            .then(|| format!("gcloud compute instances describe {name} --zone={zone} --format='value(status)'"));
    }
    let id = vm["instance_id"].as_str().filter(|i| safe(i))?;
    Some(format!("oci compute instance get --instance-id {id} --query 'data.\"lifecycle-state\"' --raw-output"))
}

/// VMs declared HELD (stopped on purpose): notify-policy alert_layout.held.
pub fn held(notify: &Value) -> Vec<String> {
    notify["alert_layout"]["held"]
        .as_array()
        .map(|a| a.iter().filter_map(|h| h["id"].as_str().map(String::from)).collect())
        .unwrap_or_default()
}

pub fn held_vms() -> Vec<String> {
    held(&read("build-notify.json"))
}

/// The verdict on a VM's cloud state: a VM declared held is suspended and has none (never counted, so never a failure,
/// whatever the provider says or cannot say); any other VM must be running.
pub fn vm_verdict(status: &str, is_held: bool) -> Option<bool> {
    (!is_held).then(|| status.eq_ignore_ascii_case("RUNNING"))
}

/// The VMs among `aliases` that are declared held, for the report's "suspended, not counted" lines.
pub fn suspended(aliases: &[&str], held: &[String]) -> Vec<String> {
    aliases.iter().filter(|a| held.iter().any(|h| h == *a)).map(|a| a.to_string()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn probes_follow_the_declaration() {
        let d = json!({"services": {"cloudy-apps-communication-mcp": {"containers": {"app": {"container_name": "comm-x"}}}},
            "vms": {"a": {"ssh_alias": "gcp-proxy", "gcloud_instance": "gcp-proxy", "gcloud_zone": "us-central1-a"},
                    "b": {"ssh_alias": "oci-apps", "instance_id": "ocid1.instance.x"},
                    "c": {"ssh_alias": "bad", "instance_id": "x; rm -rf /"}}});
        assert_eq!(container_of(&d, MAIL_TOOLS_SERVICE), "comm-x");
        assert_eq!(container_of(&Value::Null, MAIL_TOOLS_SERVICE), MAIL_TOOLS_SERVICE);
        assert!(state_command(&d, "gcp-proxy").unwrap().starts_with("gcloud compute instances describe gcp-proxy --zone=us-central1-a"));
        assert!(state_command(&d, "oci-apps").unwrap().contains("--instance-id ocid1.instance.x "));
        assert!(state_command(&d, "bad").is_none());
        assert!(state_command(&d, "nope").is_none());
    }

    #[test]
    fn the_status_probe_quotes_its_anchor_for_fish() {
        let line = status_line("svc");
        assert!(line.starts_with("docker ps --filter name='^svc$' --format '{{.Status}}'"), "{line}");
    }

    #[test]
    fn a_held_vm_is_never_counted_and_only_a_held_one() {
        let h = held(&json!({"alert_layout": {"held": [{"id": "gcp-proxy"}]}}));
        assert_eq!(h, vec!["gcp-proxy".to_string()]);
        for s in ["TERMINATED", "RUNNING", "CLI_UNAVAILABLE", "API_FAIL"] {
            assert_eq!(vm_verdict(s, true), None, "{s}");
        }
        assert_eq!(vm_verdict("RUNNING", false), Some(true));
        assert_eq!(vm_verdict("TERMINATED", false), Some(false));
        assert_eq!(vm_verdict("CLI_UNAVAILABLE", false), Some(false));
        assert_eq!(suspended(&["oci-mail", "gcp-proxy"], &h), h);
    }
}
