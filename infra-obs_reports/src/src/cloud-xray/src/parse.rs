//! Pure parsers of the one SSH collection script the engine runs per VM (#1978). No I/O here: the script's stdout goes in, typed facts
//! come out, so every reading the X-ray reports is unit-tested against recorded output.
//!
//! The script prints one `@@<section>` marker line before each block; a block that is missing (an old shell, a command that is not
//! installed) parses to `None`/empty and the engine reports that reading as not served, never as healthy.

use std::collections::BTreeMap;

/// The collection script. Each block is independent: a failing command leaves its block empty, never the whole run.
/// `docker` runs without sudo (the fleet user is in the docker group, as the master engine assumes); `wg` needs `sudo -n`.
pub const SCRIPT: &str = r#"echo @@now; date +%s
echo @@uptime; cat /proc/uptime 2>/dev/null
echo @@loadavg; cat /proc/loadavg 2>/dev/null
echo @@nproc; nproc 2>/dev/null
echo @@mem; free -m 2>/dev/null
echo @@disk; df -P -T -m 2>/dev/null
echo @@containers; docker ps -a --format '{{.Names}}|{{.State}}|{{.Status}}|{{.Image}}' 2>/dev/null
echo @@inspect; docker ps -aq 2>/dev/null | xargs -r docker inspect --format '{{.Name}}|{{.RestartCount}}|{{.State.OOMKilled}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}' 2>/dev/null
echo @@failed; systemctl --failed --no-legend --plain 2>/dev/null
echo @@journal; journalctl -p err --since '-1h' -q --no-pager 2>/dev/null | wc -l
echo @@wg; sudo -n wg show all latest-handshakes 2>/dev/null
echo @@end"#;

/// Split the script output into its blocks (marker name -> body lines). Lines before the first marker are dropped.
pub fn sections(out: &str) -> BTreeMap<String, Vec<String>> {
    let mut m: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut cur: Option<String> = None;
    for line in out.lines() {
        if let Some(name) = line.strip_prefix("@@") {
            let name = name.trim().to_string();
            m.entry(name.clone()).or_default();
            cur = Some(name);
            continue;
        }
        if let Some(c) = &cur {
            if !line.trim().is_empty() {
                m.get_mut(c).unwrap().push(line.to_string());
            }
        }
    }
    m
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Mem {
    pub total_mb: u64,
    pub available_mb: u64,
    pub swap_total_mb: u64,
    pub swap_used_mb: u64,
}

impl Mem {
    /// Available memory as a whole percent of total (0 when total is 0).
    pub fn available_pct(&self) -> u64 {
        if self.total_mb == 0 { 0 } else { self.available_mb * 100 / self.total_mb }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Disk {
    pub source: String,
    pub fs_type: String,
    pub mount: String,
    pub size_mb: u64,
    pub used_mb: u64,
    pub free_mb: u64,
    pub pct: u64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Container {
    pub name: String,
    /// docker's State: running, exited, restarting, created, paused, dead
    pub state: String,
    /// docker's Status text ("Up 3 days (healthy)"), volatile
    pub status: String,
    pub image: String,
    pub restarts: Option<u64>,
    pub oom_killed: Option<bool>,
    /// healthy, unhealthy, starting, or empty when the image declares no healthcheck
    pub health: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Handshake {
    pub interface: String,
    pub peer: String,
    /// epoch seconds of the last handshake; 0 = never
    pub at: u64,
}

/// Everything one VM answered.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct VmFacts {
    pub now: Option<u64>,
    pub uptime_s: Option<u64>,
    pub load: Option<(f64, f64, f64)>,
    pub cpus: Option<u32>,
    pub mem: Option<Mem>,
    pub disks: Vec<Disk>,
    /// None when the docker block is missing (docker not answering), Some(empty) when it answered with no container
    pub containers: Option<Vec<Container>>,
    pub failed_units: Option<Vec<String>>,
    pub journal_errors_1h: Option<u64>,
    /// None when `sudo -n wg` gave nothing (not a hub, or no sudo): the mesh readings that need it are then not served
    pub handshakes: Option<Vec<Handshake>>,
    /// the script reached its last line (a cut-off answer is reported as such)
    pub complete: bool,
}

fn first(m: &BTreeMap<String, Vec<String>>, k: &str) -> Option<String> {
    m.get(k).and_then(|v| v.first().cloned())
}

pub fn parse_uptime(line: &str) -> Option<u64> {
    line.split_whitespace().next()?.parse::<f64>().ok().map(|f| f as u64)
}

pub fn parse_loadavg(line: &str) -> Option<(f64, f64, f64)> {
    let mut it = line.split_whitespace();
    let a = it.next()?.parse().ok()?;
    let b = it.next()?.parse().ok()?;
    let c = it.next()?.parse().ok()?;
    Some((a, b, c))
}

/// `free -m`: the Mem row (total in column 1, available in column 6 on procps >= 3.3) and the Swap row.
pub fn parse_free(lines: &[String]) -> Option<Mem> {
    let mut mem: Option<Mem> = None;
    let mut swap: Option<(u64, u64)> = None;
    for l in lines {
        let cols: Vec<&str> = l.split_whitespace().collect();
        match cols.first() {
            Some(&"Mem:") if cols.len() >= 7 => {
                let n = |i: usize| cols[i].parse::<u64>().ok();
                mem = Some(Mem { total_mb: n(1)?, available_mb: n(6)?, swap_total_mb: 0, swap_used_mb: 0 });
            }
            Some(&"Swap:") if cols.len() >= 3 => {
                swap = Some((cols[1].parse().ok()?, cols[2].parse().ok()?));
            }
            _ => {}
        }
    }
    let mut m = mem?;
    if let Some((t, u)) = swap {
        m.swap_total_mb = t;
        m.swap_used_mb = u;
    }
    Some(m)
}

/// `df -P -T -m`: header skipped; mount is the last column, so a mount path with spaces keeps them.
pub fn parse_df(lines: &[String]) -> Vec<Disk> {
    let mut out = Vec::new();
    for l in lines {
        let cols: Vec<&str> = l.split_whitespace().collect();
        if cols.len() < 7 || cols[0] == "Filesystem" { continue; }
        let n = |i: usize| cols[i].trim_end_matches('%').parse::<u64>();
        let (size, used, free, pct) = match (n(2), n(3), n(4), n(5)) {
            (Ok(s), Ok(u), Ok(f), Ok(p)) => (s, u, f, p),
            _ => continue,
        };
        out.push(Disk { source: cols[0].into(), fs_type: cols[1].into(), mount: cols[6..].join(" "), size_mb: size, used_mb: used, free_mb: free, pct });
    }
    out
}

/// `docker ps -a` rows joined with the `docker inspect` rows by name (inspect names carry a leading slash).
pub fn parse_containers(ps: &[String], inspect: &[String]) -> Vec<Container> {
    let mut extra: BTreeMap<String, (Option<u64>, Option<bool>, String)> = BTreeMap::new();
    for l in inspect {
        let p: Vec<&str> = l.split('|').collect();
        if p.len() < 3 { continue; }
        let name = p[0].trim().trim_start_matches('/').to_string();
        extra.insert(name, (p[1].trim().parse().ok(), p[2].trim().parse().ok(), p.get(3).map(|s| s.trim().to_string()).unwrap_or_default()));
    }
    let mut out = Vec::new();
    for l in ps {
        let p: Vec<&str> = l.splitn(4, '|').collect();
        if p.len() < 3 { continue; }
        let name = p[0].trim().to_string();
        let (restarts, oom, health) = extra.get(&name).cloned().unwrap_or((None, None, String::new()));
        out.push(Container {
            name,
            state: p[1].trim().to_string(),
            status: p[2].trim().to_string(),
            image: p.get(3).map(|s| s.trim().to_string()).unwrap_or_default(),
            restarts,
            oom_killed: oom,
            health,
        });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// `systemctl --failed --no-legend --plain`: the unit is the first column.
pub fn parse_failed(lines: &[String]) -> Vec<String> {
    let mut v: Vec<String> = lines.iter().filter_map(|l| l.split_whitespace().next().map(|s| s.trim_start_matches('●').to_string())).filter(|s| !s.is_empty()).collect();
    v.sort();
    v
}

/// `wg show all latest-handshakes`: interface, peer public key, epoch (tab separated).
pub fn parse_handshakes(lines: &[String]) -> Vec<Handshake> {
    lines.iter().filter_map(|l| {
        let p: Vec<&str> = l.split_whitespace().collect();
        if p.len() < 3 { return None; }
        Some(Handshake { interface: p[0].to_string(), peer: p[1].to_string(), at: p[2].parse().ok()? })
    }).collect()
}

/// The whole answer of one VM.
pub fn parse_vm(out: &str) -> VmFacts {
    let m = sections(out);
    let get = |k: &str| m.get(k).cloned().unwrap_or_default();
    VmFacts {
        now: first(&m, "now").and_then(|s| s.trim().parse().ok()),
        uptime_s: first(&m, "uptime").and_then(|s| parse_uptime(&s)),
        load: first(&m, "loadavg").and_then(|s| parse_loadavg(&s)),
        cpus: first(&m, "nproc").and_then(|s| s.trim().parse().ok()),
        mem: parse_free(&get("mem")),
        disks: parse_df(&get("disk")),
        // docker answering with zero containers prints nothing, so an empty block is "no container"; a missing marker is "not read"
        containers: if m.contains_key("containers") { Some(parse_containers(&get("containers"), &get("inspect"))) } else { None },
        failed_units: if m.contains_key("failed") { Some(parse_failed(&get("failed"))) } else { None },
        journal_errors_1h: first(&m, "journal").and_then(|s| s.trim().parse().ok()),
        handshakes: match m.get("wg") { Some(v) if !v.is_empty() => Some(parse_handshakes(v)), _ => None },
        complete: m.contains_key("end"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const OUT: &str = include_str!("../tests/fixtures/vm_oci_apps.txt");

    #[test]
    fn a_full_answer_parses_every_block() {
        let f = parse_vm(OUT);
        assert!(f.complete);
        assert_eq!(f.now, Some(1764800000));
        assert_eq!(f.uptime_s, Some(345600));
        assert_eq!(f.load, Some((0.52, 0.61, 0.70)));
        assert_eq!(f.cpus, Some(4));
        let m = f.mem.clone().unwrap();
        assert_eq!((m.total_mb, m.available_mb, m.swap_total_mb, m.swap_used_mb), (23996, 9120, 4095, 512));
        assert_eq!(m.available_pct(), 38);
        assert_eq!(f.disks.len(), 5);
        assert_eq!(f.disks[0], Disk { source: "/dev/sda1".into(), fs_type: "ext4".into(), mount: "/".into(), size_mb: 46000, used_mb: 41400, free_mb: 4600, pct: 90 });
        assert_eq!(f.disks[1].mount, "/mnt/data volume");
        let c = f.containers.clone().unwrap();
        assert_eq!(c.len(), 3);
        assert_eq!(c[0].name, "caddy");
        assert_eq!(c[0].restarts, Some(0));
        assert_eq!(c[0].health, "healthy");
        assert_eq!(c[1].name, "gitea");
        assert_eq!(c[1].state, "exited");
        assert_eq!(c[1].oom_killed, Some(true));
        assert_eq!(c[2].name, "vaultwarden");
        assert_eq!(c[2].restarts, Some(7));
        assert_eq!(c[2].health, "unhealthy");
        assert_eq!(f.failed_units, Some(vec!["apt-daily.service".to_string()]));
        assert_eq!(f.journal_errors_1h, Some(12));
        let h = f.handshakes.unwrap();
        assert_eq!(h.len(), 2);
        assert_eq!(h[1], Handshake { interface: "wg0".into(), peer: "PEERB".into(), at: 0 });
    }

    #[test]
    fn a_cut_off_answer_is_incomplete_and_missing_blocks_are_none() {
        let f = parse_vm("@@now\n1764800000\n@@uptime\n100.5 3.0\n");
        assert!(!f.complete);
        assert_eq!(f.uptime_s, Some(100));
        assert_eq!(f.mem, None);
        assert_eq!(f.containers, None, "no docker block is 'not read', never 'no container'");
        assert_eq!(f.failed_units, None);
        assert_eq!(f.handshakes, None);
    }

    #[test]
    fn an_empty_docker_block_is_zero_containers() {
        let f = parse_vm("@@containers\n@@inspect\n@@end\n");
        assert_eq!(f.containers, Some(vec![]));
        assert!(f.complete);
    }

    #[test]
    fn free_without_the_available_column_is_unread() {
        assert_eq!(parse_free(&["Mem: 1000 500 500".to_string()]), None);
        assert_eq!(Mem { total_mb: 0, available_mb: 0, swap_total_mb: 0, swap_used_mb: 0 }.available_pct(), 0);
    }

    #[test]
    fn df_skips_header_and_garbage() {
        let d = parse_df(&["Filesystem Type 1048576-blocks Used Available Capacity Mounted on".into(), "junk".into(), "/dev/sda1 ext4 100 50 40 50% /".into()]);
        assert_eq!(d, vec![Disk { source: "/dev/sda1".into(), fs_type: "ext4".into(), mount: "/".into(), size_mb: 100, used_mb: 50, free_mb: 40, pct: 50 }]);
    }

    #[test]
    fn short_and_minimal_rows_parse_or_are_skipped_without_panic() {
        // a Swap row without its columns is ignored; the Mem row still parses
        let m = parse_free(&["Mem: 100 1 1 1 1 40".into(), "Swap:".into()]).unwrap();
        assert_eq!((m.total_mb, m.available_mb, m.swap_total_mb), (100, 40, 0));
        // three fields are enough for docker ps and docker inspect rows; two are skipped
        let c = parse_containers(&["a|running|Up".into(), "b|exited".into()], &["/a|3|false".into(), "/b|1".into()]);
        assert_eq!(c.len(), 1);
        assert_eq!((c[0].name.as_str(), c[0].restarts, c[0].oom_killed, c[0].image.as_str()), ("a", Some(3), Some(false), ""));
        // a handshake row needs three fields
        assert_eq!(parse_handshakes(&["wg0 KEY".into(), "wg0 KEY 5".into(), "wg0 KEY 6 extra".into()]).len(), 2);
        // an empty wg block (no sudo, not a hub) is not served, never an empty peer table
        assert_eq!(parse_vm("@@wg\n@@end\n").handshakes, None);
    }

    #[test]
    fn the_script_marks_every_block_and_ends() {
        for k in ["now", "uptime", "loadavg", "nproc", "mem", "disk", "containers", "inspect", "failed", "journal", "wg", "end"] {
            assert!(SCRIPT.contains(&format!("echo @@{}", k)), "block {} missing from the script", k);
        }
        // oci-apps answers with BusyBox df: -x is an error there and left the VM with no disk row at all
        assert!(SCRIPT.contains("df -P -T -m 2>"), "df must use only flags BusyBox has");
    }
}
