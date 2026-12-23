//! #2249 the one disk rule of the Rust reports, the same as the ship preflight (cloudy-t-infra ship_runtime_reserve_mib)
//! and health_disk-guard. All figures in MiB.
//!   "/" (and any mount declared under vms.<vm>.mounts): R = ceil(5% x (size - OS reserve));
//!        CRIT free < R; WARN free < R + burst + 1 GiB.
//!   other local block devices: CRIT free < 5% of that mount; no burst, no WARN.
//!   pseudo and remote filesystems: listed by the caller, never judged.
//! The per-VM figures are read from infra-obs_dagu/src/dags/lib/disk-budget.json, the one declaration.

use serde::{Deserialize, Serialize};
use serde_json::Value;

const DECLARATION: &str = "a_solutions/infra-obs_dagu/src/dags/lib/disk-budget.json";
const PSEUDO: [&str; 15] = [
    "tmpfs", "devtmpfs", "squashfs", "efivarfs", "overlay", "proc", "sysfs", "ramfs", "devpts", "cgroup", "cgroup2",
    "securityfs", "debugfs", "tracefs", "nsfs",
];
const REMOTE: [&str; 6] = ["nfs", "nfs4", "cifs", "smb3", "sshfs", "9p"];

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub enum DiskAlert {
    #[default]
    Ok,
    Warn,
    Crit,
}

/// One row of `df -P -T -m`.
pub struct Mount<'a> {
    pub source: &'a str,
    pub fs_type: &'a str,
    pub mount: &'a str,
    pub free_mib: u64,
    pub total_mib: u64,
}

fn reserve_mib(total_mib: u64, os_reserve_gb: u64) -> u64 {
    let base = match total_mib.checked_sub(os_reserve_gb * 1024) {
        Some(b) if b > 0 => b,
        _ => total_mib,
    };
    let reserve = (base * 5 + 99) / 100;
    // planted mutant: the reserve rounded up to whole GiB
    if cfg!(feature = "mutant-disk-gib-rounding") {
        return reserve.next_multiple_of(1024);
    }
    reserve
}

/// The full rule with the figures of `entry`. No OS reserve declared = 5% of the whole disk (stricter); no burst = 1 GiB.
fn full(free: u64, total: u64, entry: &Value) -> (DiskAlert, String) {
    let reserve = reserve_mib(total, entry["os_reserve_gb"].as_u64().unwrap_or(0));
    let need = reserve + entry["alert_burst_mib"].as_u64().unwrap_or(1024) + 1024;
    let alert = if free < reserve {
        DiskAlert::Crit
    } else if free < need {
        DiskAlert::Warn
    } else {
        DiskAlert::Ok
    };
    (alert, format!("{} MiB free; crit<{}, warn<{} MiB", free, reserve, need))
}

/// The judgment of one mount of `vm`, or why it is not judged.
pub fn mount_alert(vm: &str, m: &Mount, declaration: &str) -> Result<(DiskAlert, String), &'static str> {
    let decl: Value = serde_json::from_str(declaration).unwrap_or_default();
    let entry = &decl["vms"][vm];
    let own = &entry["mounts"][m.mount];
    if own.is_object() {
        return Ok(full(m.free_mib, m.total_mib, own));
    }
    if m.mount == "/" {
        return Ok(full(m.free_mib, m.total_mib, entry));
    }
    // planted mutant: pseudo filesystems judged like a disk
    if PSEUDO.contains(&m.fs_type) && !cfg!(feature = "mutant-disk-pseudo-alerts") {
        return Err("pseudo fs, no budget");
    }
    if REMOTE.contains(&m.fs_type) || (m.fs_type.starts_with("fuse") && !m.source.starts_with("/dev/")) {
        return Err("remote quota, not host disk");
    }
    let reserve = reserve_mib(m.total_mib, 0);
    let alert = if m.free_mib < reserve { DiskAlert::Crit } else { DiskAlert::Ok };
    Ok((alert, format!("{} MiB free; crit<{} MiB", m.free_mib, reserve)))
}

/// "/" of `vm` from "<free MiB> <total MiB>" of `df -Pm /`. An unreadable df gives nothing.
pub fn root_alert(df: &str, vm: &str, declaration: &str) -> Option<(DiskAlert, String)> {
    let mut n = df.split_whitespace().map(str::parse::<u64>);
    let (Some(Ok(free_mib)), Some(Ok(total_mib))) = (n.next(), n.next()) else { return None };
    mount_alert(vm, &Mount { source: "/dev/root", fs_type: "ext4", mount: "/", free_mib, total_mib }, declaration).ok()
}

/// The declaration in `$CLOUD_REPO_DIR`; empty (5% of the whole disk, 1 GiB burst) when it cannot be read.
pub fn declaration() -> String {
    let path = std::path::Path::new(&std::env::var("CLOUD_REPO_DIR").unwrap_or_default()).join(DECLARATION);
    std::fs::read_to_string(&path).unwrap_or_else(|e| {
        eprintln!("  disk rule: {} unreadable ({}), 5% of the whole disk and a 1 GiB burst", path.display(), e);
        String::new()
    })
}

/// The alert of "/" of one VM against the declaration; an unreadable df is no disk finding.
pub fn vm_alert(df: &str, vm: &str) -> DiskAlert {
    root_alert(df, vm, &declaration()).map(|r| r.0).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::DiskAlert::{Crit, Ok as Fine, Warn};
    use super::*;

    const DECL: &str = r#"{"vms":{"oci-apps":{"os_reserve_gb":16,"alert_burst_mib":3612,
        "mounts":{"/data":{"os_reserve_gb":0,"alert_burst_mib":100}}},"oci-mail":{"os_reserve_gb":19,"alert_burst_mib":1024}}}"#;

    fn at(free: u64, vm: &str) -> DiskAlert {
        root_alert(&format!("{} 147719", free), vm, DECL).unwrap().0
    }

    fn mount(source: &str, fs_type: &str, path: &str, free_mib: u64, total_mib: u64) -> Result<DiskAlert, &'static str> {
        mount_alert("oci-apps", &Mount { source, fs_type, mount: path, free_mib, total_mib }, DECL).map(|r| r.0)
    }

    #[test]
    fn reserve_is_five_percent_of_disk_minus_os_rounded_up() {
        assert_eq!(reserve_mib(147719, 16), 6567);
        assert_eq!(reserve_mib(147719, 0), 7386);
        assert_eq!(reserve_mib(1000, 16), 50);
        assert_eq!(reserve_mib(16384, 16), 820);
    }

    #[test]
    fn crit_under_the_reserve_warn_under_reserve_plus_burst_plus_one_gib() {
        assert_eq!(at(6566, "oci-apps"), Crit);
        assert_eq!(at(6567, "oci-apps"), Warn);
        assert_eq!(at(11202, "oci-apps"), Warn);
        assert_eq!(at(11203, "oci-apps"), Fine);
        assert_eq!(at(15287, "oci-apps"), Fine);
        let mail = |free: u64| root_alert(&format!("{} 45130", free), "oci-mail", DECL).unwrap().0;
        assert_eq!([mail(1283), mail(1284), mail(3331), mail(3332)], [Crit, Warn, Warn, Fine]);
    }

    #[test]
    fn an_undeclared_vm_gets_the_whole_disk_and_one_gib() {
        assert_eq!(at(7385, "new-vm"), Crit);
        assert_eq!(at(9433, "new-vm"), Warn);
        assert_eq!(at(9434, "new-vm"), Fine);
    }

    #[test]
    fn an_unreadable_df_is_no_finding() {
        assert!(root_alert("", "oci-apps", DECL).is_none());
        assert!(root_alert("12", "oci-apps", DECL).is_none());
    }

    #[test]
    fn a_boot_partition_is_crit_under_five_percent_in_mib_and_never_warns() {
        // /boot 890 MiB: 45 MiB is the line; 650 free must not be judged against 1 GiB
        assert_eq!(mount("/dev/sda16", "ext4", "/boot", 650, 890), Ok(Fine));
        assert_eq!(mount("/dev/sda16", "ext4", "/boot", 45, 890), Ok(Fine));
        assert_eq!(mount("/dev/sda16", "ext4", "/boot", 44, 890), Ok(Crit));
        assert_eq!(mount("/dev/sda15", "vfat", "/boot/efi", 4, 97), Ok(Crit));
        assert_eq!(mount("/dev/sda2", "fuseblk", "/mnt/ntfs", 0, 1000), Ok(Crit));
    }

    #[test]
    fn pseudo_and_remote_filesystems_are_never_judged() {
        assert_eq!(mount("efivarfs", "efivarfs", "/sys/firmware/efi/efivars", 0, 1), Err("pseudo fs, no budget"));
        assert_eq!(mount("tmpfs", "tmpfs", "/run", 0, 100), Err("pseudo fs, no budget"));
        assert_eq!(mount("/dev/loop0", "squashfs", "/snap/core18/1", 0, 49), Err("pseudo fs, no budget"));
        assert_eq!(mount("oci{x}:photos", "fuse.rclone", "/mnt/r", 0, 100), Err("remote quota, not host disk"));
        assert_eq!(mount("host:/x", "nfs4", "/mnt/n", 0, 100), Err("remote quota, not host disk"));
    }

    #[test]
    fn a_declared_mount_uses_the_full_rule() {
        let at = |free| mount("/dev/sdb1", "ext4", "/data", free, 10000);
        assert_eq!([at(499), at(500), at(1623), at(1624)], [Ok(Crit), Ok(Warn), Ok(Warn), Ok(Fine)]);
    }

    #[test]
    fn the_declaration_is_read_from_the_repo_dir() {
        let dir = std::env::temp_dir().join(format!("disk-reserve-{}", std::process::id()));
        let file = dir.join(DECLARATION);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, DECL).unwrap();
        std::env::set_var("CLOUD_REPO_DIR", &dir);
        assert_eq!(declaration(), DECL);
        assert_eq!(vm_alert("11203 147719", "oci-apps"), Fine);
        assert_eq!(vm_alert("6566 147719", "oci-apps"), Crit);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
