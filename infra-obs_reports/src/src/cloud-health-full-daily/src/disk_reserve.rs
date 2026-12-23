//! #2249 one disk rule with the ship preflight (cloudy-t-infra ship_runtime_reserve_mib) and health_disk-guard:
//! R = ceil(5% x (df total - os_reserve_gb)) MiB. CRIT free < R; WARN free < R + alert_burst_mib + 1 GiB.
//! The per-VM figures are read from infra-obs_dagu/src/dags/lib/disk-budget.json, the one declaration.

use serde::{Deserialize, Serialize};

const DECLARATION: &str = "a_solutions/infra-obs_dagu/src/dags/lib/disk-budget.json";

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub enum DiskAlert {
    #[default]
    Ok,
    Warn,
    Crit,
}

fn reserve_mib(total_mib: u64, os_reserve_gb: u64) -> u64 {
    let base = match total_mib.checked_sub(os_reserve_gb * 1024) {
        Some(b) if b > 0 => b,
        _ => total_mib,
    };
    (base * 5 + 99) / 100
}

/// `df` is "<free MiB> <total MiB>" of `df -Pm /`. An unreadable df is no disk finding (as before).
/// An undeclared VM gets 5% of the whole disk (stricter) and a 1 GiB burst.
fn alert(df: &str, vm: &str, declaration: &str) -> DiskAlert {
    let mut n = df.split_whitespace().map(str::parse::<u64>);
    let (Some(Ok(free)), Some(Ok(total))) = (n.next(), n.next()) else { return DiskAlert::Ok };
    let decl: serde_json::Value = serde_json::from_str(declaration).unwrap_or_default();
    let get = |key: &str| decl["vms"][vm][key].as_u64();
    let reserve = reserve_mib(total, get("os_reserve_gb").unwrap_or(0));
    if free < reserve {
        DiskAlert::Crit
    } else if free < reserve + get("alert_burst_mib").unwrap_or(1024) + 1024 {
        DiskAlert::Warn
    } else {
        DiskAlert::Ok
    }
}

/// The alert of one VM against the declaration in `$CLOUD_REPO_DIR`.
pub fn vm_alert(df: &str, vm: &str) -> DiskAlert {
    let path = std::path::Path::new(&std::env::var("CLOUD_REPO_DIR").unwrap_or_default()).join(DECLARATION);
    let declaration = std::fs::read_to_string(&path).unwrap_or_else(|e| {
        eprintln!("  disk rule: {} unreadable ({}), 5% of the whole disk and a 1 GiB burst", path.display(), e);
        String::new()
    });
    alert(df, vm, &declaration)
}

#[cfg(test)]
mod tests {
    use super::DiskAlert::{Crit, Ok, Warn};
    use super::{alert, reserve_mib};

    const DECL: &str = r#"{"vms":{"oci-apps":{"os_reserve_gb":16,"alert_burst_mib":3612}}}"#;

    fn at(free: u64, vm: &str) -> super::DiskAlert {
        alert(&format!("{} 147719", free), vm, DECL)
    }

    #[test]
    fn reserve_is_five_percent_of_disk_minus_os_rounded_up() {
        assert_eq!(reserve_mib(147719, 16), 6567);
        assert_eq!(reserve_mib(147719, 0), 7386);
        assert_eq!(reserve_mib(1000, 16), 50);
    }

    #[test]
    fn crit_under_the_reserve_warn_under_reserve_plus_burst_plus_one_gib() {
        assert_eq!(at(6566, "oci-apps"), Crit);
        assert_eq!(at(6567, "oci-apps"), Warn);
        assert_eq!(at(11202, "oci-apps"), Warn);
        assert_eq!(at(11203, "oci-apps"), Ok);
    }

    #[test]
    fn ninety_percent_used_with_15_gib_free_is_no_finding() {
        assert_eq!(at(15287, "oci-apps"), Ok);
    }

    #[test]
    fn an_undeclared_vm_gets_the_whole_disk_and_one_gib() {
        assert_eq!(at(7385, "new-vm"), Crit);
        assert_eq!(at(9433, "new-vm"), Warn);
        assert_eq!(at(9434, "new-vm"), Ok);
    }

    #[test]
    fn an_unreadable_df_is_no_finding() {
        assert_eq!(alert("", "oci-apps", DECL), Ok);
    }
}
