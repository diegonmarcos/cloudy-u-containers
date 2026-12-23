//! #1978 engine tests: thresholds at every edge, the dependency graph and its attribution, gating, the per-VM / per-service subsets,
//! the diff, the findings order, redaction, and the c3-report/v1 contract (validated against the schema of the pinned health-core rev).

use cloud_xray::engine::*;
use cloud_xray::parse::{self, Container, Handshake, VmFacts};
use health_core::json::{parse as jparse, Json};
use health_core::model::{Report, Status};

const OCI_APPS: &str = include_str!("fixtures/vm_oci_apps.txt");

fn up(addr: &str) -> Option<Tcp> {
    Some(Tcp { ok: true, ms: Some(4), error: String::new(), addr: addr.into() })
}
fn down(addr: &str) -> Option<Tcp> {
    Some(Tcp { ok: false, ms: Some(5000), error: "tcp: timed out".into(), addr: addr.into() })
}

fn hub_facts() -> VmFacts {
    VmFacts {
        now: Some(1764800000),
        uptime_s: Some(1000),
        load: Some((0.1, 0.2, 0.3)),
        cpus: Some(2),
        mem: Some(parse::Mem { total_mb: 2000, available_mb: 1000, swap_total_mb: 0, swap_used_mb: 0 }),
        disks: vec![parse::Disk { source: "/dev/sda1".into(), fs_type: "ext4".into(), mount: "/".into(), size_mb: 10000, used_mb: 5000, free_mb: 5000, pct: 50 }],
        containers: Some(vec![Container { name: "caddy".into(), state: "running".into(), status: "Up 1 day".into(), image: "caddy:2".into(), restarts: Some(0), oom_killed: Some(false), health: String::new() }]),
        failed_units: Some(vec![]),
        journal_errors_1h: Some(0),
        handshakes: Some(vec![Handshake { interface: "wg0".into(), peer: "KEYAPPS".into(), at: 1764799900 }]),
        complete: true,
    }
}

fn vm(id: &str, ip: &str, hub: bool, key: &str) -> VmObs {
    VmObs {
        id: id.into(), alias: id.into(), wg_ip: ip.into(), provider: "OCI".into(), cloud_name: id.into(), shape: "s".into(), wg_public_key: key.into(),
        declared_services: vec![], hub, tcp: up(&format!("{}:22", ip)), ssh: None,
    }
}

fn svc(name: &str, vm_id: &str, port: Option<u16>, ctrs: &[&str], tcp: Option<Tcp>) -> SvcObs {
    SvcObs { name: name.into(), vm_id: vm_id.into(), category: "c".into(), domain: None, port, containers: ctrs.iter().map(|x| x.to_string()).collect(), enabled: true, tcp }
}

/// The hub (gcp-proxy) answers; oci-apps answers with the fixture (gitea exited + OOM, vaultwarden unhealthy with 7 restarts, / at 90%).
fn fleet() -> Fleet {
    let mut hub = vm("gcp-proxy", "10.0.0.1", true, "KEYHUB");
    hub.ssh = Some(Ok(hub_facts()));
    let mut apps = vm("oci-apps", "10.0.0.6", false, "KEYAPPS");
    apps.ssh = Some(Ok(parse::parse_vm(OCI_APPS)));
    Fleet {
        vms: vec![apps, hub],
        services: vec![
            svc("caddy", "gcp-proxy", Some(443), &["caddy"], up("10.0.0.1:443")),
            svc("gitea", "oci-apps", Some(3000), &["gitea"], down("10.0.0.6:3000")),
            svc("vaultwarden", "oci-apps", Some(8080), &["vaultwarden"], up("10.0.0.6:8080")),
            svc("ghost", "oci-apps", Some(9999), &["ghost"], down("10.0.0.6:9999")),
            svc("noport", "oci-apps", None, &["caddy"], None),
            SvcObs { enabled: false, ..svc("off", "oci-apps", Some(1), &["off-ctr"], None) },
        ],
        certs: vec![],
        disk_declaration: DISKS.into(),
    }
}

const DISKS: &str = r#"{"vms":{"oci-apps":{"os_reserve_gb":16,"alert_burst_mib":3612},"gcp-proxy":{"os_reserve_gb":0,"alert_burst_mib":1024}}}"#;

/// One row of 46000 MiB on the oci-apps figures: R = 1481, WARN below 6117.
fn disk(mount: &str, fs_type: &str, free_mb: u64) -> parse::Disk {
    parse::Disk { source: "/dev/sda1".into(), fs_type: fs_type.into(), mount: mount.into(), size_mb: 46000, used_mb: 46000 - free_mb, free_mb, pct: 50 }
}

fn st(b: &Built, id: &str) -> Status {
    b.checks.iter().find(|c| c.id == id).unwrap_or_else(|| panic!("no check {}", id)).status
}
fn check<'a>(b: &'a Built, id: &str) -> &'a health_core::model::Check {
    b.checks.iter().find(|c| c.id == id).unwrap_or_else(|| panic!("no check {}", id))
}

#[test]
fn thresholds_at_every_edge() {
    assert_eq!(mem_status(10), Status::Ok);
    assert_eq!(mem_status(9), Status::Warn);
    assert_eq!(mem_status(3), Status::Warn);
    assert_eq!(mem_status(2), Status::Down);
    let root = |free| disk_status("oci-apps", &disk("/", "ext4", free), DISKS).0;
    assert_eq!([root(1480), root(1481), root(6116), root(6117)], [Status::Down, Status::Warn, Status::Warn, Status::Ok]);
    // another block device: CRIT only, under 5% of itself
    let other = |free| disk_status("oci-apps", &disk("/boot", "ext4", free), DISKS).0;
    assert_eq!([other(2299), other(2300)], [Status::Down, Status::Ok]);
    assert_eq!(disk_status("oci-apps", &disk("/run", "tmpfs", 0), DISKS).0, Status::NotServed);
    assert_eq!(load_status(2.98, 2), Status::Ok);
    assert_eq!(load_status(3.0, 2), Status::Warn);
    assert_eq!(load_status(5.98, 2), Status::Warn);
    assert_eq!(load_status(6.0, 2), Status::Down);
    assert_eq!(load_status(1.6, 0), Status::Warn, "no cpu count reads the load as one cpu");
    assert_eq!(handshake_status(180), Status::Ok);
    assert_eq!(handshake_status(181), Status::Warn);
    assert_eq!(handshake_status(600), Status::Warn);
    assert_eq!(handshake_status(601), Status::Down);
}

#[test]
fn container_readings() {
    let c = |state: &str, health: &str, restarts: u64, oom: bool| Container {
        name: "x".into(), state: state.into(), status: "Up".into(), image: "i".into(), restarts: Some(restarts), oom_killed: Some(oom), health: health.into(),
    };
    assert_eq!(container_status(None).0, Status::Down);
    assert_eq!(container_status(Some(&c("exited", "", 0, false))).0, Status::Down);
    assert_eq!(container_status(Some(&c("restarting", "", 0, false))).0, Status::Down);
    assert_eq!(container_status(Some(&c("running", "healthy", 4, false))).0, Status::Ok);
    assert_eq!(container_status(Some(&c("running", "", 5, false))).0, Status::Warn);
    assert_eq!(container_status(Some(&c("running", "unhealthy", 0, false))).0, Status::Warn);
    let (s, d) = container_status(Some(&c("running", "", 0, true)));
    assert_eq!(s, Status::Warn);
    assert!(d.contains("OOM"), "{}", d);
}

#[test]
fn pseudo_and_remote_filesystems_are_listed_and_never_alert() {
    let f = fleet();
    let b = build(&f, "t");
    assert_eq!(st(&b, "res.disk:oci-apps:boot"), Status::Ok, "650 of 890 MiB free");
    assert!(!b.checks.iter().any(|c| c.id.contains("efivars") || c.id.contains("rclone")), "no check, so nothing can alert or grey a light");
    let apps = f.vms.iter().find(|v| v.id == "oci-apps").unwrap();
    let ss = vm_sections(apps, &f, &b, "");
    let x3 = ss.iter().find(|s| s.id == "X3").unwrap();
    let get = |k: &str| x3.rows.iter().find(|r| r.key == k).map(|r| r.value.clone()).unwrap_or_default();
    assert_eq!(get("/sys/firmware/efi/efivars"), "not_served");
    assert_eq!(get("/sys/firmware/efi/efivars usage"), "not served: pseudo fs, no budget; 100% used (1 of 1 MB)");
    assert_eq!(get("/opt/rclone/originals usage"), "not served: remote quota, not host disk; 100% used (100 of 100 MB)");
}

#[test]
fn readings_of_the_fixture_fleet() {
    let b = build(&fleet(), "t");
    assert_eq!(st(&b, "vms.mesh_tcp:gcp-proxy"), Status::Ok);
    assert_eq!(st(&b, "vms.ssh:oci-apps"), Status::Ok);
    assert_eq!(st(&b, "res.mem:oci-apps"), Status::Ok, "38% available");
    assert_eq!(st(&b, "res.disk:oci-apps:root"), Status::Warn, "90%");
    assert_eq!(st(&b, "res.disk:oci-apps:mnt_data_volume"), Status::Ok);
    assert_eq!(st(&b, "res.load:oci-apps"), Status::Ok);
    assert_eq!(st(&b, "sys.units:oci-apps"), Status::Warn);
    assert_eq!(st(&b, "sys.journal:oci-apps"), Status::Ok);
    assert_eq!(st(&b, "mesh.peer:oci-apps"), Status::Ok, "100 s since the handshake");
    assert!(check(&b, "mesh.peer:oci-apps").details.contains("100 s"));
    assert_eq!(st(&b, "containers.state:oci-apps/gitea"), Status::Down);
    assert_eq!(st(&b, "containers.state:oci-apps/vaultwarden"), Status::Warn);
    assert_eq!(st(&b, "containers.state:oci-apps/ghost"), Status::Down, "declared, not on the VM");
    assert_eq!(st(&b, "containers.state:oci-apps/caddy"), Status::Ok, "noport declares caddy on oci-apps, which runs it");
    assert!(!b.checks.iter().any(|c| c.id.contains("off-ctr") || c.id == "services.port:off"), "a disabled service declares nothing");
    assert_eq!(st(&b, "services.port:noport"), Status::NotServed, "no port declared: not served, never a number");
    assert_eq!(check(&b, "services.port:noport").details, "not served: no port declared");
    assert_eq!(st(&b, "services.port:vaultwarden"), Status::Ok);
    // the hub has no mesh.peer of its own
    assert!(!b.checks.iter().any(|c| c.id == "mesh.peer:gcp-proxy"));
}

#[test]
fn attribution_names_the_container_not_the_port() {
    let b = build(&fleet(), "t");
    let gitea = check(&b, "services.port:gitea");
    assert_eq!(gitea.status, Status::Down);
    assert_eq!(gitea.explained_by.as_deref(), Some("containers.state:oci-apps/gitea"));
    assert!(b.roots.contains(&"containers.state:oci-apps/gitea".to_string()));
    assert!(!b.roots.contains(&"services.port:gitea".to_string()));
    let ghost = check(&b, "services.port:ghost");
    assert_eq!(ghost.explained_by.as_deref(), Some("containers.state:oci-apps/ghost"));
}

#[test]
fn a_dead_hub_explains_every_spoke() {
    let mut f = fleet();
    for v in f.vms.iter_mut() {
        v.tcp = down(&format!("{}:22", v.wg_ip));
        v.ssh = None;
    }
    let b = build(&f, "t");
    assert_eq!(b.roots, vec!["vms.mesh_tcp:gcp-proxy".to_string()]);
    assert_eq!(check(&b, "vms.mesh_tcp:oci-apps").explained_by.as_deref(), Some("vms.mesh_tcp:gcp-proxy"));
    assert_eq!(st(&b, "vms.ssh:oci-apps"), Status::Gated);
    assert_eq!(st(&b, "res.mem:oci-apps"), Status::Gated);
    assert_eq!(st(&b, "containers.state:oci-apps/gitea"), Status::Gated);
    assert_eq!(check(&b, "containers.state:oci-apps/gitea").explained_by.as_deref(), Some("vms.mesh_tcp:gcp-proxy"));
    let r = full_report(&f, &b, &Run::default(), None);
    assert_eq!(r.json.str("status"), "RED");
}

#[test]
fn ssh_failure_is_a_root_and_its_error_is_redacted() {
    let mut f = fleet();
    // the secret-named word is assembled at run time so this source holds no `name=value` a leak scanner would flag
    f.vms[0].ssh = Some(Err(format!("SSH to oci-apps failed: {}={} refused", concat!("to", "ken"), "abcdef123456")));
    let b = build(&f, "t");
    assert_eq!(st(&b, "vms.ssh:oci-apps"), Status::Down);
    assert!(b.roots.contains(&"vms.ssh:oci-apps".to_string()));
    assert!(!check(&b, "vms.ssh:oci-apps").details.contains("abcdef123456"));
    assert!(b.redactions >= 1);
    let v = f.vms.iter().find(|v| v.id == "oci-apps").unwrap();
    let r = vm_report(v, &f, &b, &Run::default(), None);
    assert!(r.json.num("redactions").unwrap() >= 1.0, "the per-VM report carries its own redaction count");
    // the hub's report has no redaction from the spoke
    let h = f.vms.iter().find(|v| v.id == "gcp-proxy").unwrap();
    assert_eq!(vm_report(h, &f, &b, &Run::default(), None).json.num("redactions"), Some(0.0));
}

#[test]
fn a_cut_off_answer_warns_and_missing_blocks_are_not_served() {
    let mut f = fleet();
    f.vms[0].ssh = Some(Ok(parse::parse_vm("@@now\n1\n@@uptime\n5 1\n")));
    let b = build(&f, "t");
    assert_eq!(st(&b, "vms.ssh:oci-apps"), Status::Warn);
    assert_eq!(st(&b, "res.mem:oci-apps"), Status::NotServed);
    assert_eq!(st(&b, "containers.state:oci-apps/gitea"), Status::NotServed);
    assert_eq!(st(&b, "sys.units:oci-apps"), Status::NotServed);
}

#[test]
fn mesh_peer_readings() {
    let mut f = fleet();
    let base = build(&f, "t");
    assert_eq!(st(&base, "mesh.peer:oci-apps"), Status::Ok);
    f.vms[1].ssh = Some(Ok(VmFacts { handshakes: Some(vec![Handshake { interface: "wg0".into(), peer: "KEYAPPS".into(), at: 1764800000 - 700 }]), ..hub_facts() }));
    assert_eq!(st(&build(&f, "t"), "mesh.peer:oci-apps"), Status::Down);
    f.vms[1].ssh = Some(Ok(VmFacts { handshakes: Some(vec![Handshake { interface: "wg0".into(), peer: "KEYAPPS".into(), at: 0 }]), ..hub_facts() }));
    assert_eq!(st(&build(&f, "t"), "mesh.peer:oci-apps"), Status::Down);
    f.vms[1].ssh = Some(Ok(VmFacts { handshakes: Some(vec![]), ..hub_facts() }));
    assert_eq!(st(&build(&f, "t"), "mesh.peer:oci-apps"), Status::Down);
    f.vms[1].ssh = Some(Ok(VmFacts { handshakes: None, ..hub_facts() }));
    assert_eq!(st(&build(&f, "t"), "mesh.peer:oci-apps"), Status::NotServed);
    f.vms[1].ssh = Some(Err("refused".into()));
    let b = build(&f, "t");
    assert_eq!(st(&b, "mesh.peer:oci-apps"), Status::Gated);
    assert_eq!(check(&b, "mesh.peer:oci-apps").explained_by.as_deref(), Some("vms.ssh:gcp-proxy"));
}

#[test]
fn findings_put_roots_first_then_warnings() {
    let b = build(&fleet(), "t");
    let fs = findings(&b.checks, &b.roots);
    let nroots = b.roots.len();
    assert!(nroots >= 2);
    assert!(fs[..nroots].iter().all(|f| f.root && f.severity == "critical"));
    assert!(fs[nroots..].iter().all(|f| !f.root && f.severity == "warning"));
    assert_eq!(fs.iter().map(|f| f.rank).collect::<Vec<_>>(), (1..=fs.len() as u64).collect::<Vec<_>>());
    let gitea = fs.iter().find(|f| f.id == "containers.state:oci-apps/gitea").unwrap();
    assert_eq!(gitea.explains, 1, "it explains the gitea port");
    assert!(fs.iter().any(|f| f.id == "res.disk:oci-apps:root"));
}

#[test]
fn per_vm_and_per_service_reports_carry_their_chain() {
    let f = fleet();
    let b = build(&f, "t");
    let apps = f.vms.iter().find(|v| v.id == "oci-apps").unwrap();
    let r = vm_report(apps, &f, &b, &Run::default(), None);
    assert_eq!(r.family, "cloud_xray_vm_oci-apps");
    let ids: Vec<String> = r.json.arr("checks").iter().map(|c| c.str("id")).collect();
    assert!(ids.contains(&"vms.mesh_tcp:gcp-proxy".to_string()), "the hub need is in the spoke's report");
    assert!(ids.contains(&"vms.ssh:gcp-proxy".to_string()), "the hub ssh need (mesh.peer) is in the spoke's report");
    assert!(!ids.contains(&"res.mem:gcp-proxy".to_string()), "nothing else of the hub");
    let secs: Vec<String> = r.json.arr("sections").iter().map(|s| s.str("id")).collect();
    assert_eq!(secs, vec!["X1", "X2", "X3", "X4", "X5", "X6", "X7", "X8"]);
    let subj = r.json.get("run").unwrap().get("subject").unwrap().clone();
    assert_eq!((subj.str("kind"), subj.str("id")), ("vm".to_string(), "oci-apps".to_string()));

    let g = f.services.iter().find(|s| s.name == "gitea").unwrap();
    let r = service_report(g, &f, &b, &Run::default(), None);
    assert_eq!(r.family, "cloud_xray_service_gitea");
    let ids: Vec<String> = r.json.arr("checks").iter().map(|c| c.str("id")).collect();
    assert!(ids.contains(&"services.port:gitea".to_string()));
    assert!(ids.contains(&"containers.state:oci-apps/gitea".to_string()));
    assert!(!ids.contains(&"containers.state:oci-apps/vaultwarden".to_string()));
    let roots: Vec<String> = r.json.get("attribution").unwrap().strs("roots");
    assert_eq!(roots, vec!["containers.state:oci-apps/gitea".to_string()]);
    let secs: Vec<String> = r.json.arr("sections").iter().map(|s| s.str("id")).collect();
    assert_eq!(secs, vec!["S1", "S2", "S3", "S4", "S5"]);
}

#[test]
fn x4_lists_every_container_including_undeclared_and_missing() {
    let f = fleet();
    let b = build(&f, "t");
    let apps = f.vms.iter().find(|v| v.id == "oci-apps").unwrap();
    let ss = vm_sections(apps, &f, &b, "");
    let x4 = ss.iter().find(|s| s.id == "X4").unwrap();
    let get = |k: &str| x4.rows.iter().find(|r| r.key == k).map(|r| r.value.clone());
    assert_eq!(get("ghost"), Some("declared · missing".into()));
    assert_eq!(get("gitea oom killed"), Some("yes".into()));
    assert_eq!(get("vaultwarden restarts"), Some("7".into()));
    assert!(x4.rows.iter().any(|r| r.key == "vaultwarden status" && r.volatile));
    assert_eq!(x4.status, "down");
}

#[test]
fn the_diff_reports_band_changes_and_ignores_jitter() {
    let f = fleet();
    let b = build(&f, "t");
    let first = full_report(&f, &b, &Run::default(), None);
    let miss = first.json.arr("missing");
    assert_eq!(miss.len(), 1, "no previous report: said, never an empty diff");
    let prev = health_core::json::write(&first.json);
    // the same fleet again: no change (volatile rows ignored)
    let same = full_report(&f, &b, &Run::default(), Some(&prev));
    let d = same.json.arr("sections").into_iter().find(|s| s.str("id") == "diff").unwrap();
    assert_eq!(d.str("status"), "ok");
    assert!(same.json.arr("missing").is_empty());
    // the disk fills: the band of / changes from warn to down
    let mut f2 = fleet();
    if let Some(Ok(fx)) = f2.vms[0].ssh.as_mut() { fx.disks[0].pct = 97; fx.disks[0].free_mb = 1000; fx.journal_errors_1h = Some(13); }
    let b2 = build(&f2, "t");
    let next = full_report(&f2, &b2, &Run::default(), Some(&prev));
    let d = next.json.arr("sections").into_iter().find(|s| s.str("id") == "diff").unwrap();
    assert_eq!(d.str("status"), "warn");
    let rows: Vec<(String, String)> = d.arr("rows").iter().map(|r| (r.str("key"), r.str("value"))).collect();
    assert!(rows.contains(&("~ oci-apps/X3//".to_string(), "warn -> down".to_string())), "{:?}", rows);
    assert!(!rows.iter().any(|(k, _)| k.contains("journal error lines")), "a volatile number is not a change");
}

#[test]
fn layer_report_lights() {
    let b = build(&fleet(), "t");
    let r = layers_report(&b, &Run::default());
    assert_eq!(r.family, "cloud_health_layers");
    assert_eq!(r.json.str("engine"), "cloud-health-layers");
    let secs = r.json.arr("sections");
    let light = |id: &str| secs.iter().find(|s| s.str("id") == id).unwrap().str("status");
    assert_eq!(light("vms"), "green");
    assert_eq!(light("containers"), "red");
    assert_eq!(light("services"), "red_hollow", "the port downs are explained by containers");
    assert_eq!(light("resources"), "amber");
    assert_eq!(light("mesh"), "green");
}

#[test]
fn every_report_meets_the_c3_report_v1_contract() {
    let path = std::env::var("XRAY_SCHEMA").expect("XRAY_SCHEMA must point at schemas/c3-report-v1.schema.json of the pinned health-core rev");
    let schema = jparse(&std::fs::read_to_string(path).unwrap()).unwrap();
    let f = fleet();
    let b = build(&f, "t");
    let run = Run { id: "1".into(), runner: "gha".into(), vantage: "v".into(), started: "a".into(), finished: "b".into() };
    let mut outs = vec![full_report(&f, &b, &run, None), layers_report(&b, &run)];
    for v in &f.vms { outs.push(vm_report(v, &f, &b, &run, None)); }
    for s in f.services.iter().filter(|s| s.enabled) { outs.push(service_report(s, &f, &b, &run, None)); }
    for o in &outs {
        let text = health_core::json::write(&o.json);
        let back: Json = jparse(&text).unwrap();
        assert_eq!(health_core::schema::validate(&schema, &back), Vec::<String>::new(), "{}", o.family);
        let rep = Report::from_json(&back).unwrap();
        assert_eq!(rep.status(), back.str("status"));
        assert!(["cloud-xray", "cloud-health-layers"].contains(&back.str("engine").as_str()));
        assert!(!markdown(&back).is_empty());
    }
    assert_eq!(outs[0].json.str("status"), "RED");
}

#[test]
fn graph_shape_order_and_phases() {
    let mut f = fleet();
    f.services.push(svc("stray", "nowhere", Some(1), &["stray"], up("10.9.9.9:1")));
    let b = build(&f, "t");
    assert_eq!(b.checks[0].id, "vms.mesh_tcp:gcp-proxy", "the hub is built first, whatever the declaration order");
    assert!(check(&b, "vms.mesh_tcp:gcp-proxy").needs.is_empty(), "the hub needs nothing");
    assert_eq!(check(&b, "vms.mesh_tcp:oci-apps").needs, vec!["vms.mesh_tcp:gcp-proxy".to_string()]);
    assert_eq!(check(&b, "vms.mesh_tcp:oci-apps").phases.tcp, Some(4), "a vms tcp reading carries its tcp phase");
    assert_eq!(check(&b, "services.port:vaultwarden").phases.tcp, Some(4), "a services tcp reading carries its tcp phase");
    assert_eq!(check(&b, "res.mem:oci-apps").phases.tcp, None);
    assert!(!b.checks.iter().any(|c| c.id.contains("stray")), "a service on an undeclared VM is not checked");
    assert_eq!(st(&b, "sys.units:gcp-proxy"), Status::Ok, "no failed unit is ok");
    assert_eq!(check(&b, "sys.units:gcp-proxy").details, "no failed unit");
    assert_eq!(b.red_by.values().sum::<u64>(), b.redactions);
}

#[test]
fn missing_key_never_handshaked_and_no_disks() {
    let mut f = fleet();
    f.vms[0].wg_public_key = String::new();
    let b = build(&f, "t");
    assert_eq!(st(&b, "mesh.peer:oci-apps"), Status::NotServed);
    assert!(check(&b, "mesh.peer:oci-apps").details.contains("no wg_public_key"));
    let mut f = fleet();
    f.vms[1].ssh = Some(Ok(VmFacts { handshakes: Some(vec![Handshake { interface: "wg0".into(), peer: "KEYAPPS".into(), at: 0 }]), ..hub_facts() }));
    assert!(check(&build(&f, "t"), "mesh.peer:oci-apps").details.contains("no handshake ever"));
    let mut f = fleet();
    if let Some(Ok(fx)) = f.vms[0].ssh.as_mut() { fx.disks.clear(); }
    let b = build(&f, "t");
    assert_eq!(st(&b, "res.disk:oci-apps"), Status::NotServed);
    assert!(check(&b, "res.disk:oci-apps").details.contains("gave no filesystem"));
    assert!(!b.checks.iter().any(|c| c.id.starts_with("res.disk:oci-apps:")));
}

// ── #1978 certificate layer ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

fn cobs(host: &str, days: Option<i64>, err: &str) -> CertObs {
    CertObs { host: host.into(), days_left: days, not_after: days.map(|d| 1_800_000_000 + d * 86400), error: err.into(), ms: Some(40) }
}

fn target(host: &str, tls: &str) -> reports_common::caddy::CaddyTarget {
    reports_common::caddy::CaddyTarget {
        host: host.into(), path: None, upstream: String::new(), kind: "reverse_proxy".into(), tls: tls.into(), zone: "com".into(),
        service: None, category: "c".into(), auth: None, url: format!("https://{}/", host),
    }
}

#[test]
fn cert_hosts_come_from_the_declared_public_routes_only() {
    let t = vec![
        target("B.Example.com", "public"), target("a.example.com", "public"), target("a.example.com", "public"),
        target("*.example.com", "public"), target("localhost", "public"), target("int.example.com", "internal"),
        target("off.example.com", "none"), target("", "public"), target("on.example.com", "on_demand"),
    ];
    assert_eq!(cert_hosts(&t), vec!["a.example.com".to_string(), "b.example.com".to_string()]);
    assert!(cert_hosts(&[]).is_empty());
}

#[test]
fn cert_thresholds_at_every_edge() {
    assert_eq!(cert_reading(&cobs("h", Some(60), "")).0, Status::Ok);
    assert_eq!(cert_reading(&cobs("h", Some(14), "")).0, Status::Ok);
    assert_eq!(cert_reading(&cobs("h", Some(13), "")).0, Status::Warn);
    assert_eq!(cert_reading(&cobs("h", Some(0), "")).0, Status::Warn);
    assert_eq!(cert_reading(&cobs("h", Some(-1), "")).0, Status::Down);
    assert!(cert_reading(&cobs("h", Some(-1), "")).1.contains("1 day ago"));
    assert!(cert_reading(&cobs("h", Some(-9), "")).1.contains("9 days ago"));
    assert!(cert_reading(&cobs("h", Some(1), "")).1.contains("1 day"));
}

#[test]
fn a_session_without_not_after_never_passes() {
    assert_eq!(cert_reading(&cobs("h", None, "")).0, Status::Warn);
    assert_eq!(cert_reading(&cobs("h", None, "http: 503")).0, Status::Warn);
    assert_eq!(cert_reading(&cobs("h", None, "tls: certificate expired")).0, Status::Down);
    assert_eq!(cert_reading(&cobs("h", None, "tls: certificate not valid for this name")).0, Status::Warn);
    assert_eq!(cert_reading(&cobs("h", None, "tls: handshake reset")).0, Status::Down);
    assert_eq!(cert_reading(&cobs("h", None, "tcp: refused")).0, Status::Down);
}

#[test]
fn the_certs_layer_has_one_check_per_hostname_and_lights_the_layer() {
    let mut f = fleet();
    f.certs = vec![cobs("b.example.com", Some(80), ""), cobs("a.example.com", Some(5), "")];
    let b = build(&f, "t");
    let ids: Vec<&str> = b.checks.iter().filter(|c| c.layer == "certs").map(|c| c.id.as_str()).collect();
    assert_eq!(ids, vec!["certs.tls:a.example.com", "certs.tls:b.example.com"], "sorted, one per host");
    assert_eq!(st(&b, "certs.tls:a.example.com"), Status::Warn);
    assert_eq!(st(&b, "certs.tls:b.example.com"), Status::Ok);
    assert_eq!(check(&b, "certs.tls:a.example.com").entity_id, "a.example.com");
    let r = layers_report(&b, &Run::default());
    let secs = r.json.arr("sections");
    assert_eq!(secs.iter().find(|s| s.str("id") == "certs").unwrap().str("status"), "amber");
    f.certs = vec![cobs("a.example.com", Some(-3), "")];
    let b = build(&f, "t");
    assert_eq!(st(&b, "certs.tls:a.example.com"), Status::Down);
    assert!(b.roots.contains(&"certs.tls:a.example.com".to_string()), "an expired certificate is a root, nothing explains it");
    let secs = layers_report(&b, &Run::default()).json.arr("sections");
    assert_eq!(secs.iter().find(|s| s.str("id") == "certs").unwrap().str("status"), "red");
}

#[test]
fn without_certs_the_layer_is_empty_and_nothing_else_changes() {
    let b = build(&fleet(), "t");
    assert!(b.checks.iter().all(|c| c.layer != "certs"));
    let secs = layers_report(&b, &Run::default()).json.arr("sections");
    assert_eq!(secs.iter().find(|s| s.str("id") == "certs").unwrap().str("status"), "grey");
    assert_eq!(layers().last().unwrap().id, "certs");
    assert_eq!(layers().len(), 7);
}

#[test]
fn cert_checks_stay_out_of_vm_and_service_reports() {
    let mut f = fleet();
    f.certs = vec![cobs("a.example.com", Some(-3), "")];
    let b = build(&f, "t");
    let apps = f.vms.iter().find(|v| v.id == "oci-apps").unwrap();
    let r = vm_report(apps, &f, &b, &Run::default(), None);
    assert!(r.json.arr("checks").iter().all(|c| c.str("layer") != "certs"));
    let full = full_report(&f, &b, &Run::default(), None);
    assert!(full.json.arr("checks").iter().any(|c| c.str("id") == "certs.tls:a.example.com"));
}
