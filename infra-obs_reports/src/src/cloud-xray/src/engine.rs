//! The X-ray engine (#1978), pure: observations in, c3-report/v1 envelopes out. The check logic, the thresholds, the dependency graph,
//! the attribution (health-core graph), the redaction (health-core redact) and the diff (health-core diff) all live here; the binary only
//! collects (tcp probe, one ssh script per VM) and writes files. Apps never compute any of this: they trigger runs and render reports.
//!
//! Layers, most fundamental first (attribution rank): vms (mesh tcp + ssh), mesh (the hub's WireGuard handshake per peer), resources
//! (memory, disks, load), system (failed units, journal errors), containers (each declared container), services (each declared port).
//!
//! X-ray sections per VM: X1 identity, X2 cpu and memory, X3 disks, X4 containers, X5 services, X6 mesh, X7 system, X8 diff.
//! Per service: S1 declaration, S2 containers, S3 probe, S4 host, S5 diff. Every number row is marked volatile and paired with a
//! stable band row (ok / warn / down / ...), so the diff reports band changes and presence changes, never jitter.

use crate::parse::{Container, VmFacts};
use crate::parse::Disk;
use reports_common::disk_reserve::{mount_alert, DiskAlert, Mount};
use health_core::diff::{self, Row as DiffRow};
use health_core::graph::{self, Layer, Light};
use health_core::json::{obj, s, Json};
use health_core::model::{Check, Report, Status};
use health_core::redact;
use std::collections::{BTreeMap, BTreeSet, HashMap};

pub const ENGINE_XRAY: &str = "cloud-xray";
pub const ENGINE_LAYERS: &str = "cloud-health-layers";
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

pub const FULL_FAMILY: &str = "cloud_xray_full";
pub const LAYERS_FAMILY: &str = "cloud_health_layers";
pub fn vm_family(id: &str) -> String { format!("cloud_xray_vm_{}", id) }
pub fn service_family(name: &str) -> String { format!("cloud_xray_service_{}", name) }

// thresholds (one place; the tests pin each edge)
pub const MEM_WARN_PCT: u64 = 10;
pub const MEM_DOWN_PCT: u64 = 3;
pub const LOAD_WARN_PER_CPU: f64 = 1.5;
pub const LOAD_DOWN_PER_CPU: f64 = 3.0;
pub const JOURNAL_WARN_1H: u64 = 100;
pub const RESTARTS_WARN: u64 = 5;
pub const HANDSHAKE_WARN_S: u64 = 180;
pub const HANDSHAKE_DOWN_S: u64 = 600;
/// A certificate with fewer days left than this is a warning (the same edge as health-core's prober CERT_WARN_DAYS).
pub const CERT_WARN_DAYS: i64 = 14;

/// One tcp probe (health-core prober, tcp phase).
#[derive(Debug, Clone, PartialEq)]
pub struct Tcp {
    pub ok: bool,
    pub ms: Option<u64>,
    pub error: String,
    pub addr: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct VmObs {
    pub id: String,
    pub alias: String,
    pub wg_ip: String,
    pub provider: String,
    pub cloud_name: String,
    pub shape: String,
    pub wg_public_key: String,
    pub declared_services: Vec<String>,
    pub hub: bool,
    /// None = not probed (no mesh address)
    pub tcp: Option<Tcp>,
    /// None = not tried (gated on the tcp probe); Err = the ssh error text
    pub ssh: Option<Result<VmFacts, String>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SvcObs {
    pub name: String,
    pub vm_id: String,
    pub category: String,
    pub domain: Option<String>,
    pub port: Option<u16>,
    pub containers: Vec<String>,
    pub enabled: bool,
    /// None = not probed
    pub tcp: Option<Tcp>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Fleet {
    pub vms: Vec<VmObs>,
    pub services: Vec<SvcObs>,
    /// full runs only: one reading per declared public hostname (empty on vm and service runs: the layer then has no checks)
    pub certs: Vec<CertObs>,
    /// disk-budget.json text (reports_common::disk_reserve::declaration)
    pub disk_declaration: String,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Run {
    pub id: String,
    pub runner: String,
    pub vantage: String,
    pub started: String,
    pub finished: String,
}

/// One public hostname's certificate, read from an https probe with health-core's rustls TLS phase (#1978). `days_left` and `not_after`
/// come from the TLS session; `error` is the prober's error text ("tls: ..." when the handshake or the certificate was refused).
#[derive(Debug, Clone, PartialEq, Default)]
pub struct CertObs {
    pub host: String,
    pub days_left: Option<i64>,
    pub not_after: Option<i64>,
    pub error: String,
    pub ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SRow {
    pub key: String,
    pub value: String,
    pub volatile: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Section {
    pub id: String,
    pub title: String,
    pub layer: String,
    pub status: String,
    pub rows: Vec<SRow>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Finding {
    pub id: String,
    pub severity: String,
    pub rank: u64,
    pub layer: String,
    pub title: String,
    pub detail: String,
    pub root: bool,
    pub explains: u64,
}

pub fn layers() -> Vec<Layer> {
    let l = |id: &str, label: &str, rank: u32, dep: &[&str]| Layer { id: id.into(), label: label.into(), rank, depends_on: dep.iter().map(|x| x.to_string()).collect() };
    vec![
        l("vms", "VMs (mesh tcp, ssh)", 1, &[]),
        l("mesh", "Mesh (WireGuard handshakes)", 2, &["vms"]),
        l("resources", "Resources (memory, disks, load)", 3, &["vms"]),
        l("system", "System (units, journal)", 4, &["vms"]),
        l("containers", "Containers", 5, &["vms"]),
        l("services", "Services (declared ports)", 6, &["containers", "mesh"]),
        l("certs", "Certificates (public hostnames)", 7, &[]),
    ]
}

/// The checks, the VM each belongs to, and the services each belongs to.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Built {
    pub checks: Vec<Check>,
    pub roots: Vec<String>,
    pub vm_of: HashMap<String, String>,
    pub svc_of: HashMap<String, Vec<String>>,
    pub redactions: u64,
    /// redactions per check id, so a subset report carries its own count
    pub red_by: HashMap<String, u64>,
}

pub fn band(st: Status) -> &'static str { st.id() }

pub fn light_id(l: Light) -> &'static str {
    match l {
        Light::Red => "red",
        Light::RedHollow => "red_hollow",
        Light::Amber => "amber",
        Light::Green => "green",
        Light::Grey => "grey",
    }
}

pub fn mem_status(avail_pct: u64) -> Status {
    if avail_pct < MEM_DOWN_PCT { Status::Down } else if avail_pct < MEM_WARN_PCT { Status::Warn } else { Status::Ok }
}
/// One df row on the shared disk rule (reports_common::disk_reserve). NotServed = a pseudo or remote filesystem: listed, never judged.
pub fn disk_status(alias: &str, d: &Disk, declaration: &str) -> (Status, String) {
    let usage = format!("{}% used ({} of {} MB)", d.pct, d.used_mb, d.size_mb);
    let m = Mount { source: &d.source, fs_type: &d.fs_type, mount: &d.mount, free_mib: d.free_mb, total_mib: d.size_mb };
    match mount_alert(alias, &m, declaration) {
        Ok((alert, note)) => {
            let status = match alert { DiskAlert::Crit => Status::Down, DiskAlert::Warn => Status::Warn, DiskAlert::Ok => Status::Ok };
            (status, format!("{}; {}", usage, note))
        }
        Err(why) => (Status::NotServed, format!("not served: {}; {}", why, usage)),
    }
}
pub fn load_status(load5: f64, cpus: u32) -> Status {
    let per = if cpus == 0 { load5 } else { load5 / cpus as f64 };
    if per >= LOAD_DOWN_PER_CPU { Status::Down } else if per >= LOAD_WARN_PER_CPU { Status::Warn } else { Status::Ok }
}
/// The hostnames whose certificate is checked: derived from the declared public routes of the Caddy build data (reports-common
/// caddy::load_public_targets), never a hand-written list. Only `tls: public` routes, no wildcard and no dotless name, lowercased,
/// unique, sorted.
pub fn cert_hosts(targets: &[reports_common::caddy::CaddyTarget]) -> Vec<String> {
    let mut hs: BTreeSet<String> = BTreeSet::new();
    for t in targets {
        let h = t.host.trim().to_ascii_lowercase();
        if t.tls == "public" && !h.is_empty() && h.contains('.') && !h.contains('*') && !h.contains(char::is_whitespace) {
            hs.insert(h);
        }
    }
    hs.into_iter().collect()
}

/// A certificate reading: expired is down, fewer than CERT_WARN_DAYS left is warn, a session without a notAfter never passes.
pub fn cert_reading(c: &CertObs) -> (Status, String) {
    match c.days_left {
        Some(d) if d < 0 => (Status::Down, format!("certificate expired {} day{} ago", -d, if d == -1 { "" } else { "s" })),
        Some(d) if d < CERT_WARN_DAYS => (Status::Warn, format!("certificate expires in {} day{}", d, if d == 1 { "" } else { "s" })),
        Some(d) => (Status::Ok, format!("certificate valid, {} days left", d)),
        None => {
            let low = c.error.to_ascii_lowercase();
            if low.contains("expired") {
                (Status::Down, c.error.clone())
            } else if low.starts_with("tls: certificate") {
                (Status::Warn, c.error.clone())
            } else if low.starts_with("tls:") || low.starts_with("tcp:") || low.starts_with("dns:") {
                (Status::Down, c.error.clone())
            } else {
                (Status::Warn, "no certificate notAfter was reported by the TLS session".into())
            }
        }
    }
}

pub fn handshake_status(age_s: u64) -> Status {
    if age_s > HANDSHAKE_DOWN_S { Status::Down } else if age_s > HANDSHAKE_WARN_S { Status::Warn } else { Status::Ok }
}
/// A declared container's reading: missing or not running is down; unhealthy, OOM-killed or restarting often is warn.
pub fn container_status(c: Option<&Container>) -> (Status, String) {
    let c = match c { Some(c) => c, None => return (Status::Down, "declared, but no such container on the VM".into()) };
    if c.state != "running" { return (Status::Down, format!("state {}: {}", c.state, c.status)); }
    let mut why = Vec::new();
    if c.health == "unhealthy" { why.push("healthcheck unhealthy".to_string()); }
    if c.oom_killed == Some(true) { why.push("last exit was an OOM kill".to_string()); }
    if let Some(r) = c.restarts { if r >= RESTARTS_WARN { why.push(format!("{} restarts", r)); } }
    if why.is_empty() { (Status::Ok, format!("running: {}", c.status)) } else { (Status::Warn, format!("running: {}; {}", c.status, why.join(", "))) }
}

struct B<'a> {
    out: Vec<Check>,
    st: HashMap<String, Status>,
    vm_of: HashMap<String, String>,
    svc_of: HashMap<String, Vec<String>>,
    at: &'a str,
}

impl<'a> B<'a> {
    /// The first need that is failing (down, blind, gated), if any: such a check is gated, not probed.
    fn blocked(&self, needs: &[String]) -> Option<String> {
        needs.iter().find(|n| self.st.get(n.as_str()).map(|s| s.failing()).unwrap_or(false)).cloned()
    }
    #[allow(clippy::too_many_arguments)]
    fn push(&mut self, id: String, layer: &str, kind: &str, entity: &str, name: String, needs: Vec<String>, vm: &str, reading: (Status, String), ms: Option<u64>) {
        let (status, details) = match self.blocked(&needs) {
            // a reading that exists is kept even under a failing need (it explains itself); a missing one is gated
            Some(r) if matches!(reading.0, Status::NotServed | Status::Pending) => (Status::Gated, format!("not probed: blocked by {}", r)),
            _ => reading,
        };
        let mut c = Check::new(&id, layer, status);
        c.entity_kind = kind.into();
        c.entity_id = entity.into();
        c.name = name;
        c.details = details;
        c.needs = needs;
        c.duration_ms = ms;
        c.vantage = "runner".into();
        c.at = self.at.into();
        if layer == "vms" || layer == "services" { c.phases.tcp = ms; }
        self.st.insert(id.clone(), status);
        self.vm_of.insert(id, vm.into());
        self.out.push(c);
    }
}

fn facts(v: &VmObs) -> Option<&VmFacts> {
    match &v.ssh { Some(Ok(f)) => Some(f), _ => None }
}

fn disk_key(mount: &str) -> String {
    if mount == "/" { "root".into() } else { mount.trim_start_matches('/').replace(['/', ' '], "_") }
}

/// Every check of the fleet, in dependency order, attributed (health-core graph) and redacted (health-core redact).
pub fn build(f: &Fleet, at: &str) -> Built {
    let mut b = B { out: Vec::new(), st: HashMap::new(), vm_of: HashMap::new(), svc_of: HashMap::new(), at };
    let hub = f.vms.iter().find(|v| v.hub);
    let mut vms: Vec<&VmObs> = f.vms.iter().collect();
    // the hub first: every spoke needs it
    vms.sort_by_key(|v| (!v.hub, v.id.clone()));

    for v in &vms {
        let tcp_id = format!("vms.mesh_tcp:{}", v.id);
        let needs = match hub { Some(h) if !v.hub => vec![format!("vms.mesh_tcp:{}", h.id)], _ => vec![] };
        let reading = match &v.tcp {
            Some(t) if t.ok => (Status::Ok, format!("tcp {} answered", t.addr)),
            Some(t) => (Status::Down, format!("tcp {}: {}", if t.addr.is_empty() { format!("{}:22", v.wg_ip) } else { t.addr.clone() }, t.error)),
            None => (Status::NotServed, "not served: no mesh address declared".into()),
        };
        let ms = v.tcp.as_ref().and_then(|t| t.ms);
        b.push(tcp_id.clone(), "vms", "vm", &v.id, format!("{} mesh tcp :22", v.id), needs, &v.id, reading, ms);

        let ssh_id = format!("vms.ssh:{}", v.id);
        let reading = match &v.ssh {
            Some(Ok(fx)) if fx.complete => (Status::Ok, "the collection script answered every block".into()),
            Some(Ok(_)) => (Status::Warn, "the answer was cut off before its end marker: later blocks are not served".into()),
            Some(Err(e)) => (Status::Down, format!("ssh: {}", e.lines().last().unwrap_or(e))),
            None => (Status::NotServed, "not served: ssh was not attempted".into()),
        };
        b.push(ssh_id.clone(), "vms", "vm", &v.id, format!("{} ssh", v.id), vec![tcp_id.clone()], &v.id, reading, None);
    }

    for v in &vms {
        let ssh_id = format!("vms.ssh:{}", v.id);
        let fx = facts(v);
        let ns = |what: &str| (Status::NotServed, format!("not served: {}", what));

        // mesh: the hub's own handshake table, per spoke
        if let (Some(h), false) = (hub, v.hub) {
            let id = format!("mesh.peer:{}", v.id);
            let hub_ssh = format!("vms.ssh:{}", h.id);
            let reading = match facts(h) {
                None => ns("the hub did not answer over ssh"),
                Some(hf) => match (&hf.handshakes, hf.now) {
                    (None, _) => ns("the hub gave no `sudo -n wg show` answer"),
                    (_, None) => ns("the hub gave no clock"),
                    _ if v.wg_public_key.is_empty() => ns("no wg_public_key declared for this VM"),
                    (Some(hs), Some(now)) => match hs.iter().find(|x| x.peer == v.wg_public_key) {
                        None => (Status::Down, "the hub has no peer with this VM's key".into()),
                        Some(x) if x.at == 0 => (Status::Down, format!("{}: no handshake ever", x.interface)),
                        Some(x) => {
                            let age = now.saturating_sub(x.at);
                            (handshake_status(age), format!("{}: last handshake {} s ago", x.interface, age))
                        }
                    },
                },
            };
            b.push(id, "mesh", "vm", &v.id, format!("{} hub handshake", v.id), vec![hub_ssh], &v.id, reading, None);
        }

        // resources
        let mem = match fx {
            None => ns("no ssh answer"),
            Some(x) => match &x.mem {
                None => ns("`free -m` gave no Mem row"),
                Some(m) => (mem_status(m.available_pct()), format!("available {} of {} MB ({}%), swap used {} of {} MB", m.available_mb, m.total_mb, m.available_pct(), m.swap_used_mb, m.swap_total_mb)),
            },
        };
        b.push(format!("res.mem:{}", v.id), "resources", "vm", &v.id, format!("{} memory", v.id), vec![ssh_id.clone()], &v.id, mem, None);
        match fx {
            Some(x) if !x.disks.is_empty() => {
                for d in &x.disks {
                    let reading = disk_status(&v.alias, d, &f.disk_declaration);
                    // not judged = no check (it would grey the layer light); X3 still lists it
                    if reading.0 == Status::NotServed { continue; }
                    b.push(format!("res.disk:{}:{}", v.id, disk_key(&d.mount)), "resources", "vm", &v.id, format!("{} disk {}", v.id, d.mount), vec![ssh_id.clone()], &v.id,
                        reading, None);
                }
            }
            Some(_) => b.push(format!("res.disk:{}", v.id), "resources", "vm", &v.id, format!("{} disks", v.id), vec![ssh_id.clone()], &v.id, ns("`df` gave no filesystem"), None),
            None => b.push(format!("res.disk:{}", v.id), "resources", "vm", &v.id, format!("{} disks", v.id), vec![ssh_id.clone()], &v.id, ns("no ssh answer"), None),
        }
        let load = match fx.map(|x| (x.load, x.cpus)) {
            None => ns("no ssh answer"),
            Some((Some(l), Some(c))) => (load_status(l.1, c), format!("load {:.2} {:.2} {:.2} on {} cpus", l.0, l.1, l.2, c)),
            Some(_) => ns("no loadavg or cpu count"),
        };
        b.push(format!("res.load:{}", v.id), "resources", "vm", &v.id, format!("{} load", v.id), vec![ssh_id.clone()], &v.id, load, None);

        // system
        let units = match fx.map(|x| &x.failed_units) {
            None => ns("no ssh answer"),
            Some(None) => ns("systemctl gave no answer"),
            Some(Some(u)) if u.is_empty() => (Status::Ok, "no failed unit".into()),
            Some(Some(u)) => (Status::Warn, format!("{} failed: {}", u.len(), u.join(", "))),
        };
        b.push(format!("sys.units:{}", v.id), "system", "vm", &v.id, format!("{} failed units", v.id), vec![ssh_id.clone()], &v.id, units, None);
        let journal = match fx.map(|x| x.journal_errors_1h) {
            None => ns("no ssh answer"),
            Some(None) => ns("journalctl gave no count"),
            Some(Some(n)) => (if n >= JOURNAL_WARN_1H { Status::Warn } else { Status::Ok }, format!("{} error lines in the last hour", n)),
        };
        b.push(format!("sys.journal:{}", v.id), "system", "vm", &v.id, format!("{} journal errors", v.id), vec![ssh_id.clone()], &v.id, journal, None);

        // containers declared on this VM by enabled services
        let mut declared: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for svc in f.services.iter().filter(|x| x.enabled && x.vm_id == v.id) {
            for c in &svc.containers { declared.entry(c.clone()).or_default().push(svc.name.clone()); }
        }
        for (cname, owners) in &declared {
            let id = format!("containers.state:{}/{}", v.id, cname);
            let reading = match fx.map(|x| &x.containers) {
                None => ns("no ssh answer"),
                Some(None) => ns("docker gave no answer"),
                Some(Some(cs)) => container_status(cs.iter().find(|c| &c.name == cname)),
            };
            b.push(id.clone(), "containers", "container", cname, format!("{} on {}", cname, v.id), vec![ssh_id.clone()], &v.id, reading, None);
            b.svc_of.insert(id, owners.clone());
        }
    }

    // services: the declared port on the VM's mesh address
    let mut svcs: Vec<&SvcObs> = f.services.iter().filter(|x| x.enabled).collect();
    svcs.sort_by(|a, c| a.name.cmp(&c.name));
    for svc in svcs {
        if !f.vms.iter().any(|v| v.id == svc.vm_id) { continue; }
        let id = format!("services.port:{}", svc.name);
        let mut needs = vec![format!("vms.mesh_tcp:{}", svc.vm_id)];
        for c in &svc.containers { needs.push(format!("containers.state:{}/{}", svc.vm_id, c)); }
        let reading = match (&svc.tcp, svc.port) {
            (Some(t), _) if t.ok => (Status::Ok, format!("tcp {} answered", t.addr)),
            (Some(t), _) => (Status::Down, format!("tcp {}: {}", t.addr, t.error)),
            (None, None) => (Status::NotServed, "not served: no port declared".into()),
            (None, Some(_)) => (Status::NotServed, "not served: not probed".into()),
        };
        let ms = svc.tcp.as_ref().and_then(|t| t.ms);
        b.push(id.clone(), "services", "service", &svc.name, format!("{} port", svc.name), needs, &svc.vm_id, reading, ms);
        b.svc_of.insert(id, vec![svc.name.clone()]);
    }

    // certificates: one check per declared public hostname (full runs only), read from the https probe's TLS phase
    let mut certs: Vec<&CertObs> = f.certs.iter().collect();
    certs.sort_by(|a, c| a.host.cmp(&c.host));
    for c in certs {
        let id = format!("certs.tls:{}", c.host);
        b.push(id.clone(), "certs", "host", &c.host, format!("{} certificate", c.host), vec![], "", cert_reading(c), c.ms);
    }

    let mut checks = b.out;
    let mut red = 0u64;
    let mut red_by: HashMap<String, u64> = HashMap::new();
    for c in checks.iter_mut() {
        let (d, n) = redact::redact(&c.details);
        c.details = d;
        red += n as u64;
        red_by.insert(c.id.clone(), n as u64);
    }
    let roots = graph::attribute(&mut checks, &layers());
    Built { checks, roots, vm_of: b.vm_of, svc_of: b.svc_of, redactions: red, red_by }
}

/// The ids of [seed] plus everything they need, transitively.
pub fn closure(b: &Built, seed: &[String]) -> BTreeSet<String> {
    let by: HashMap<&str, &Check> = b.checks.iter().map(|c| (c.id.as_str(), c)).collect();
    let mut out: BTreeSet<String> = BTreeSet::new();
    let mut stack: Vec<String> = seed.to_vec();
    while let Some(id) = stack.pop() {
        if !out.insert(id.clone()) { continue; }
        if let Some(c) = by.get(id.as_str()) { stack.extend(c.needs.iter().cloned()); }
    }
    out
}

/// The findings: every root first (critical, ranked by how much it explains), then every unexplained warn.
pub fn findings(checks: &[Check], roots: &[String]) -> Vec<Finding> {
    let mut out = Vec::new();
    let explains = |r: &str| checks.iter().filter(|c| c.explained_by.as_deref() == Some(r)).count() as u64;
    for r in roots {
        if let Some(c) = checks.iter().find(|c| &c.id == r) {
            out.push(Finding { id: c.id.clone(), severity: "critical".into(), rank: 0, layer: c.layer.clone(), title: c.name.clone(), detail: c.details.clone(), root: true, explains: explains(r) });
        }
    }
    for c in checks.iter().filter(|c| c.status == Status::Warn) {
        out.push(Finding { id: c.id.clone(), severity: "warning".into(), rank: 0, layer: c.layer.clone(), title: c.name.clone(), detail: c.details.clone(), root: false, explains: 0 });
    }
    for (i, f) in out.iter_mut().enumerate() { f.rank = i as u64 + 1; }
    out
}

fn worst(checks: &[&Check]) -> String {
    let order = [Status::Down, Status::Gated, Status::Blind, Status::Warn, Status::Pending, Status::NotServed, Status::Ok];
    for st in order { if checks.iter().any(|c| c.status == st) { return st.id().into(); } }
    "not_served".into()
}

fn row(k: &str, v: &str) -> SRow { SRow { key: k.into(), value: v.into(), volatile: false } }
fn vrow(k: &str, v: &str) -> SRow { SRow { key: k.into(), value: v.into(), volatile: true } }

fn sec(id: &str, title: &str, layer: &str, checks: &[&Check], rows: Vec<SRow>) -> Section {
    Section { id: id.into(), title: title.into(), layer: layer.into(), status: worst(checks), rows }
}

fn find<'a>(b: &'a Built, id: &str) -> Option<&'a Check> { b.checks.iter().find(|c| c.id == id) }
fn band_of(b: &Built, id: &str) -> String { find(b, id).map(|c| band(c.status).to_string()).unwrap_or_else(|| "not_served".into()) }

/// X1 to X7 of one VM ([prefix] namespaces the ids in the full report).
pub fn vm_sections(v: &VmObs, f: &Fleet, b: &Built, prefix: &str) -> Vec<Section> {
    let mine: Vec<&Check> = b.checks.iter().filter(|c| b.vm_of.get(&c.id).map(|x| x == &v.id).unwrap_or(false)).collect();
    let of = |layer: &str| mine.iter().filter(|c| c.layer == layer).copied().collect::<Vec<&Check>>();
    let fx = facts(v);
    let id = |x: &str| format!("{}{}", prefix, x);
    let mut out = Vec::new();

    let vmc = of("vms");
    out.push(sec(&id("X1"), &format!("{} identity", v.id), "vms", &vmc, vec![
        row("vm", &v.id), row("ssh alias", &v.alias), row("provider", &v.provider), row("cloud name", &v.cloud_name), row("shape", &v.shape),
        row("mesh ip", &v.wg_ip), row("hub", if v.hub { "yes" } else { "no" }), row("declared services", &v.declared_services.join(", ")),
        row("mesh tcp", &band_of(b, &format!("vms.mesh_tcp:{}", v.id))), row("ssh", &band_of(b, &format!("vms.ssh:{}", v.id))),
    ]));

    let res = of("resources");
    let mut x2 = vec![row("memory", &band_of(b, &format!("res.mem:{}", v.id))), row("load", &band_of(b, &format!("res.load:{}", v.id)))];
    if let Some(x) = fx {
        if let Some(c) = x.cpus { x2.push(row("cpus", &c.to_string())); }
        if let Some(m) = &x.mem {
            x2.push(row("memory total MB", &m.total_mb.to_string()));
            x2.push(vrow("memory available MB", &m.available_mb.to_string()));
            x2.push(row("swap total MB", &m.swap_total_mb.to_string()));
            x2.push(vrow("swap used MB", &m.swap_used_mb.to_string()));
        }
        if let Some(l) = x.load { x2.push(vrow("load 1/5/15", &format!("{:.2} {:.2} {:.2}", l.0, l.1, l.2))); }
        if let Some(u) = x.uptime_s { x2.push(vrow("uptime s", &u.to_string())); }
    }
    out.push(sec(&id("X2"), &format!("{} cpu and memory", v.id), "resources", &res, x2));

    let mut x3 = Vec::new();
    if let Some(x) = fx {
        for d in &x.disks {
            x3.push(row(&d.mount, &band_of(b, &format!("res.disk:{}:{}", v.id, disk_key(&d.mount)))));
            let (status, why) = disk_status(&v.alias, d, &f.disk_declaration);
            let usage = if status == Status::NotServed { why } else { format!("{}% ({} of {} MB)", d.pct, d.used_mb, d.size_mb) };
            x3.push(vrow(&format!("{} usage", d.mount), &usage));
        }
    }
    if x3.is_empty() { x3.push(row("disks", &band_of(b, &format!("res.disk:{}", v.id)))); }
    out.push(sec(&id("X3"), &format!("{} disks", v.id), "resources", &res, x3));

    let ctr = of("containers");
    let mut x4 = Vec::new();
    let declared: BTreeSet<String> = ctr.iter().map(|c| c.entity_id.clone()).collect();
    match fx.and_then(|x| x.containers.as_ref()) {
        Some(cs) => {
            for c in cs {
                let decl = declared.contains(&c.name);
                x4.push(row(&c.name, &format!("{}{}{}", c.state, if c.health.is_empty() { String::new() } else { format!(" ({})", c.health) }, if decl { "" } else { " · not declared" })));
                x4.push(vrow(&format!("{} status", c.name), &c.status));
                x4.push(row(&format!("{} image", c.name), &c.image));
                if let Some(r) = c.restarts { x4.push(row(&format!("{} restarts", c.name), &r.to_string())); }
                if let Some(o) = c.oom_killed { x4.push(row(&format!("{} oom killed", c.name), if o { "yes" } else { "no" })); }
            }
            for d in &declared {
                if !cs.iter().any(|c| &c.name == d) { x4.push(row(d, "declared · missing")); }
            }
        }
        None => x4.push(row("containers", &ctr.first().map(|c| c.details.clone()).unwrap_or_else(|| "not served: no ssh answer".into()))),
    }
    out.push(sec(&id("X4"), &format!("{} containers", v.id), "containers", &ctr, x4));

    let svc_checks: Vec<&Check> = b.checks.iter().filter(|c| c.layer == "services" && b.vm_of.get(&c.id) == Some(&v.id)).collect();
    let mut x5 = Vec::new();
    for svc in f.services.iter().filter(|x| x.vm_id == v.id) {
        if !svc.enabled { x5.push(row(&svc.name, "disabled")); continue; }
        x5.push(row(&svc.name, &band_of(b, &format!("services.port:{}", svc.name))));
        if let Some(p) = svc.port { x5.push(row(&format!("{} port", svc.name), &p.to_string())); }
        if let Some(t) = &svc.tcp { if let Some(ms) = t.ms { x5.push(vrow(&format!("{} tcp ms", svc.name), &ms.to_string())); } }
    }
    out.push(sec(&id("X5"), &format!("{} services", v.id), "services", &svc_checks, x5));

    let mut mesh: Vec<&Check> = of("mesh");
    mesh.extend(vmc.iter().filter(|c| c.id.starts_with("vms.mesh_tcp:")).copied());
    let mut x6 = vec![row("mesh tcp", &band_of(b, &format!("vms.mesh_tcp:{}", v.id)))];
    if let Some(t) = &v.tcp { if let Some(ms) = t.ms { x6.push(vrow("mesh tcp ms", &ms.to_string())); } }
    if !v.hub {
        x6.push(row("hub handshake", &band_of(b, &format!("mesh.peer:{}", v.id))));
        if let Some(c) = find(b, &format!("mesh.peer:{}", v.id)) { x6.push(vrow("hub handshake detail", &c.details)); }
    } else if let Some(hs) = fx.and_then(|x| x.handshakes.as_ref()) {
        x6.push(row("peers", &hs.len().to_string()));
        let now = fx.and_then(|x| x.now).unwrap_or(0);
        for h in hs {
            let short: String = h.peer.chars().take(8).collect();
            x6.push(vrow(&format!("{} {}", h.interface, short), &if h.at == 0 { "never".to_string() } else { format!("{} s ago", now.saturating_sub(h.at)) }));
        }
    }
    out.push(sec(&id("X6"), &format!("{} mesh", v.id), "mesh", &mesh, x6));

    let sys = of("system");
    let mut x7 = vec![row("failed units", &band_of(b, &format!("sys.units:{}", v.id))), row("journal errors", &band_of(b, &format!("sys.journal:{}", v.id)))];
    if let Some(u) = fx.and_then(|x| x.failed_units.as_ref()) { x7.push(row("failed unit list", &u.join(", "))); }
    if let Some(n) = fx.and_then(|x| x.journal_errors_1h) { x7.push(vrow("journal error lines 1h", &n.to_string())); }
    out.push(sec(&id("X7"), &format!("{} system", v.id), "system", &sys, x7));
    out
}

/// S1 to S4 of one service.
pub fn service_sections(svc: &SvcObs, f: &Fleet, b: &Built) -> Vec<Section> {
    let port_id = format!("services.port:{}", svc.name);
    let ctr: Vec<&Check> = b.checks.iter().filter(|c| c.layer == "containers" && b.svc_of.get(&c.id).map(|o| o.contains(&svc.name)).unwrap_or(false)).collect();
    let port: Vec<&Check> = find(b, &port_id).into_iter().collect();
    let mut out = Vec::new();
    out.push(sec("S1", &format!("{} declaration", svc.name), "services", &port, vec![
        row("service", &svc.name), row("category", &svc.category), row("vm", &svc.vm_id), row("domain", svc.domain.as_deref().unwrap_or("")),
        row("port", &svc.port.map(|p| p.to_string()).unwrap_or_default()), row("containers", &svc.containers.join(", ")), row("enabled", if svc.enabled { "yes" } else { "no" }),
    ]));
    let host = f.vms.iter().find(|v| v.id == svc.vm_id);
    let mut s2 = Vec::new();
    for c in &svc.containers {
        s2.push(row(c, &band_of(b, &format!("containers.state:{}/{}", svc.vm_id, c))));
        if let Some(found) = host.and_then(facts).and_then(|x| x.containers.as_ref()).and_then(|cs| cs.iter().find(|x| &x.name == c)) {
            s2.push(vrow(&format!("{} status", c), &found.status));
            if let Some(r) = found.restarts { s2.push(row(&format!("{} restarts", c), &r.to_string())); }
        }
    }
    out.push(sec("S2", &format!("{} containers", svc.name), "containers", &ctr, s2));
    let mut s3 = vec![row("port probe", &band_of(b, &port_id))];
    if let Some(c) = find(b, &port_id) { s3.push(vrow("detail", &c.details)); }
    if let Some(t) = &svc.tcp { if let Some(ms) = t.ms { s3.push(vrow("tcp ms", &ms.to_string())); } }
    out.push(sec("S3", &format!("{} probe", svc.name), "services", &port, s3));
    let hostc: Vec<&Check> = b.checks.iter().filter(|c| b.vm_of.get(&c.id) == Some(&svc.vm_id) && matches!(c.layer.as_str(), "vms" | "resources")).collect();
    out.push(sec("S4", &format!("{} host {}", svc.name, svc.vm_id), "vms", &hostc, vec![
        row("mesh tcp", &band_of(b, &format!("vms.mesh_tcp:{}", svc.vm_id))), row("ssh", &band_of(b, &format!("vms.ssh:{}", svc.vm_id))),
        row("memory", &band_of(b, &format!("res.mem:{}", svc.vm_id))), row("load", &band_of(b, &format!("res.load:{}", svc.vm_id))),
    ]));
    out
}

/// The layer lights (health-core graph::layer_light) as one section per layer.
pub fn layer_sections(checks: &[Check]) -> Vec<Section> {
    layers().iter().map(|l| {
        let (light, k) = graph::layer_light(&l.id, checks);
        let mut rows = vec![
            row("light", light_id(light)), row("ok", &k.ok.to_string()), row("warn", &k.warn.to_string()), row("down", &k.down.to_string()),
            row("caused", &k.caused.to_string()), row("blocked", &k.blocked.to_string()), row("not served", &k.not_served.to_string()),
        ];
        for c in checks.iter().filter(|c| c.layer == l.id && c.status != Status::Ok) {
            rows.push(row(&c.id, &format!("{} · {}", c.status.id(), c.details)));
        }
        Section { id: l.id.clone(), title: l.label.clone(), layer: l.id.clone(), status: light_id(light).into(), rows }
    }).collect()
}

/// The diff section against the previous report of the same family ([prev] = its JSON text), and a `missing` entry when there is none.
pub fn diff_section(id: &str, title: &str, prev: Option<&str>, cur: &[Section]) -> (Section, Option<(String, String)>) {
    let rows_of = |ss: &[Section]| -> Vec<DiffRow> {
        ss.iter().filter(|s| !s.id.ends_with("X8") && !s.id.ends_with("S5") && s.id != "diff")
            .flat_map(|s| s.rows.iter().map(move |r| DiffRow { section: s.id.clone(), key: r.key.clone(), value: r.value.clone(), volatile: r.volatile })).collect()
    };
    let prev_sections: Option<Vec<Section>> = prev.and_then(|t| health_core::json::parse(t).ok()).map(|j| sections_from_json(&j));
    match prev_sections {
        None => (
            Section { id: id.into(), title: title.into(), layer: "diff".into(), status: "not_served".into(), rows: vec![row("previous", "not served: no previous report of this family to compare")] },
            Some(("diff".into(), "no previous report of this family: the diff starts with the next run".into())),
        ),
        Some(p) => {
            let d = diff::diff(&rows_of(p.as_slice()), &rows_of(cur));
            let mut rows = vec![row("added", &d.added.len().to_string()), row("removed", &d.removed.len().to_string()), row("changed", &d.changed.len().to_string())];
            for (s_, k) in &d.added { rows.push(row(&format!("+ {}/{}", s_, k), "added")); }
            for (s_, k) in &d.removed { rows.push(row(&format!("- {}/{}", s_, k), "removed")); }
            for (s_, k, a, b2) in &d.changed { rows.push(row(&format!("~ {}/{}", s_, k), &format!("{} -> {}", a, b2))); }
            let st = if d.added.is_empty() && d.removed.is_empty() && d.changed.is_empty() { "ok" } else { "warn" };
            (Section { id: id.into(), title: title.into(), layer: "diff".into(), status: st.into(), rows }, None)
        }
    }
}

pub fn sections_from_json(j: &Json) -> Vec<Section> {
    j.arr("sections").iter().map(|s_| Section {
        id: s_.str("id"), title: s_.str("title"), layer: s_.str("layer"), status: s_.str("status"),
        rows: s_.arr("rows").iter().map(|r| SRow { key: r.str("key"), value: r.str("value"), volatile: matches!(r.get("volatile"), Some(Json::Bool(true))) }).collect(),
    }).collect()
}

fn set(j: &mut Json, key: &str, v: Json) {
    if let Json::Obj(kv) = j {
        match kv.iter_mut().find(|(k, _)| k == key) {
            Some(slot) => slot.1 = v,
            None => kv.push((key.to_string(), v)),
        }
    }
}

/// The c3-report/v1 envelope: health-core's Report (summary, status, attribution) plus sections, findings and the run subject.
#[allow(clippy::too_many_arguments)]
pub fn envelope(engine: &str, run: &Run, subject: Option<(&str, &str)>, checks: Vec<Check>, roots: Vec<String>, sections: &[Section], missing: Vec<(String, String)>, redactions: u64) -> Json {
    let fs = findings(&checks, &roots);
    let r = Report {
        engine: engine.into(), engine_version: VERSION.into(), run_id: run.id.clone(), runner: run.runner.clone(), vantage: run.vantage.clone(),
        started: run.started.clone(), finished: run.finished.clone(), checks, roots, missing, redactions,
    };
    let mut j = r.to_json();
    if let Some((k, id)) = subject {
        if let Some(mut runj) = j.get("run").cloned() {
            set(&mut runj, "subject", obj(vec![("kind", s(k)), ("id", s(id))]));
            set(&mut j, "run", runj);
        }
    }
    set(&mut j, "sections", Json::Arr(sections.iter().map(|x| obj(vec![
        ("id", s(&x.id)), ("title", s(&x.title)), ("layer", s(&x.layer)), ("status", s(&x.status)),
        ("rows", Json::Arr(x.rows.iter().map(|r| obj(vec![("key", s(&r.key)), ("value", s(&r.value)), ("volatile", Json::Bool(r.volatile))])).collect())),
    ])).collect()));
    set(&mut j, "findings", Json::Arr(fs.iter().map(|f| obj(vec![
        ("id", s(&f.id)), ("severity", s(&f.severity)), ("rank", Json::Num(f.rank as f64)), ("layer", s(&f.layer)), ("title", s(&f.title)),
        ("detail", s(&f.detail)), ("root", Json::Bool(f.root)), ("explains", Json::Num(f.explains as f64)),
    ])).collect()));
    j
}

fn subset(b: &Built, ids: &BTreeSet<String>) -> (Vec<Check>, Vec<String>, u64) {
    let checks: Vec<Check> = b.checks.iter().filter(|c| ids.contains(&c.id)).cloned().collect();
    let roots: Vec<String> = b.roots.iter().filter(|r| ids.contains(*r)).cloned().collect();
    let red: u64 = checks.iter().map(|c| b.red_by.get(&c.id).copied().unwrap_or(0)).sum();
    (checks, roots, red)
}

/// One report: its family and its envelope.
pub struct Out {
    pub family: String,
    pub json: Json,
}

/// The per-VM X-ray (X1 to X8): the VM's checks plus everything they need (the hub), so the attribution chain is in the report.
pub fn vm_report(v: &VmObs, f: &Fleet, b: &Built, run: &Run, prev: Option<&str>) -> Out {
    let seed: Vec<String> = b.checks.iter().filter(|c| b.vm_of.get(&c.id) == Some(&v.id)).map(|c| c.id.clone()).collect();
    let (checks, roots, red) = subset(b, &closure(b, &seed));
    let mut ss = vm_sections(v, f, b, "");
    let (d, miss) = diff_section("X8", &format!("{} diff", v.id), prev, &ss);
    ss.push(d);
    Out { family: vm_family(&v.id), json: envelope(ENGINE_XRAY, run, Some(("vm", v.id.as_str())), checks, roots, &ss, miss.into_iter().collect(), red) }
}

/// The per-service X-ray (S1 to S5).
pub fn service_report(svc: &SvcObs, f: &Fleet, b: &Built, run: &Run, prev: Option<&str>) -> Out {
    let seed: Vec<String> = b.checks.iter().filter(|c| b.svc_of.get(&c.id).map(|o| o.contains(&svc.name)).unwrap_or(false)).map(|c| c.id.clone()).collect();
    let (checks, roots, red) = subset(b, &closure(b, &seed));
    let mut ss = service_sections(svc, f, b);
    let (d, miss) = diff_section("S5", &format!("{} diff", svc.name), prev, &ss);
    ss.push(d);
    Out { family: service_family(&svc.name), json: envelope(ENGINE_XRAY, run, Some(("service", svc.name.as_str())), checks, roots, &ss, miss.into_iter().collect(), red) }
}

/// X-ray C3 full: every VM (X1 to X7 namespaced by VM), every service's probe, the layer lights and the fleet diff.
pub fn full_report(f: &Fleet, b: &Built, run: &Run, prev: Option<&str>) -> Out {
    let mut ss = layer_sections(&b.checks);
    let mut vms: Vec<&VmObs> = f.vms.iter().collect();
    vms.sort_by(|a, c| a.id.cmp(&c.id));
    for v in vms { ss.extend(vm_sections(v, f, b, &format!("{}/", v.id))); }
    let svc_checks: Vec<&Check> = b.checks.iter().filter(|c| c.layer == "services").collect();
    let mut rows = Vec::new();
    for c in &svc_checks { rows.push(row(&c.entity_id, &format!("{} · {}", c.status.id(), c.details))); }
    ss.push(sec("services", "Services (declared ports)", "services", &svc_checks, rows));
    let (d, miss) = diff_section("diff", "Fleet diff", prev, &ss);
    ss.push(d);
    Out { family: FULL_FAMILY.into(), json: envelope(ENGINE_XRAY, run, Some(("fleet", "fleet")), b.checks.clone(), b.roots.clone(), &ss, miss.into_iter().collect(), b.redactions) }
}

/// The fleet layer report the Health page reads (engine cloud-health-layers).
pub fn layers_report(b: &Built, run: &Run) -> Out {
    let ss = layer_sections(&b.checks);
    Out { family: LAYERS_FAMILY.into(), json: envelope(ENGINE_LAYERS, run, None, b.checks.clone(), b.roots.clone(), &ss, vec![], b.redactions) }
}

/// A short markdown rendering (the app renders the JSON; this is for the manifest and a human reading cloud-data).
pub fn markdown(j: &Json) -> String {
    let mut o = String::new();
    let run = j.get("run").cloned().unwrap_or(Json::Null);
    let subj = run.get("subject").map(|x| format!(" {}:{}", x.str("kind"), x.str("id"))).unwrap_or_default();
    o.push_str(&format!("# {}{}\n\n", j.str("engine"), subj));
    o.push_str(&format!("status {} · engine {} {} · run {} · {} · {} -> {}\n\n", j.str("status"), j.str("engine"), j.str("engine_version"), run.str("id"), run.str("runner"), run.str("started"), run.str("finished")));
    let f = j.arr("findings");
    if !f.is_empty() {
        o.push_str("## Findings\n\n");
        for x in f { o.push_str(&format!("{}. [{}] {} ({}): {}\n", x.str("rank"), x.str("severity"), x.str("title"), x.str("layer"), x.str("detail"))); }
        o.push('\n');
    }
    for sct in j.arr("sections") {
        o.push_str(&format!("## {} ({})\n\n| key | value |\n|---|---|\n", sct.str("title"), sct.str("status")));
        for r in sct.arr("rows") { o.push_str(&format!("| {} | {} |\n", r.str("key").replace('|', "/"), r.str("value").replace('|', "/"))); }
        o.push('\n');
    }
    o
}
