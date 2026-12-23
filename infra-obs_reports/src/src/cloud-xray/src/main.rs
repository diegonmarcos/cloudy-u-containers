//! cloud-xray (#1978): collects, then hands everything to the pure engine. Collection = one tcp probe per VM mesh address (health-core
//! prober), one SSH collection script per reachable VM (parse::SCRIPT), one tcp probe per declared service port. Output (cwd = reports
//! dist): <family>.json (c3-report/v1) and <family>.md per report, and the `xray` slice of _run_state.json for the vacuity guard.
//!
//! Run selection: XRAY_KIND (or argv 1) = full | vm | service, XRAY_SUBJECT (or argv 2) = the VM id or service name.
//!   full    -> cloud_xray_full, cloud_health_layers, every cloud_xray_vm_<id>, every cloud_xray_service_<name>
//!   vm      -> cloud_xray_vm_<id> (the hub is collected too: the VM's mesh readings need it)
//!   service -> cloud_xray_service_<name>

use cloud_xray::engine::{self, CertObs, Fleet, Out, Run, SvcObs, Tcp, VmObs};
use cloud_xray::parse;
use health_core::model::Status;
use health_core::prober;
use reports_common::context::{load_consolidated, parse_services, parse_vms};
use reports_common::run_state::{RunState, RUN_STATE_FILENAME};
use reports_common::ssh::ssh_exec;
use serde_json::json;
use std::path::Path;
use std::time::Duration;

/// The mesh hub's address: every spoke's traffic crosses it (hub-and-spoke WireGuard), so its readings explain the spokes'.
const HUB_WG_IP: &str = "10.0.0.1";
const SSH_TIMEOUT_S: u64 = 60;

fn valid_subject(s: &str) -> bool {
    !s.is_empty() && s.len() <= 64 && s.chars().all(|c| c.is_ascii_alphanumeric() || "_.-".contains(c))
}

async fn tcp(addr: String) -> Tcp {
    let a = addr.clone();
    match tokio::task::spawn_blocking(move || prober::probe(&format!("tcp://{}", a), Duration::from_secs(5))).await {
        Ok(p) => Tcp { ok: p.status == Status::Ok, ms: p.phases.tcp, error: p.error, addr: if p.addr.is_empty() { addr } else { p.addr } },
        Err(e) => Tcp { ok: false, ms: None, error: format!("probe task: {}", e), addr },
    }
}

async fn collect_vm(mut v: VmObs) -> VmObs {
    if v.wg_ip.is_empty() { return v; }
    let t = tcp(format!("{}:22", v.wg_ip)).await;
    let up = t.ok;
    v.tcp = Some(t);
    if up {
        v.ssh = Some(match ssh_exec(&v.alias, parse::SCRIPT, SSH_TIMEOUT_S).await {
            Ok(out) => Ok(parse::parse_vm(&out)),
            Err(e) => Err(e.to_string()),
        });
    }
    v
}

async fn collect_svc(mut s: SvcObs, wg_ip: Option<String>) -> SvcObs {
    if let (Some(ip), Some(port)) = (wg_ip, s.port) {
        s.tcp = Some(tcp(format!("{}:{}", ip, port)).await);
    }
    s
}

/// The https probe of one public hostname; the TLS phase of health-core's prober gives the notAfter and the days left.
async fn cert(host: String) -> CertObs {
    let h = host.clone();
    match tokio::task::spawn_blocking(move || prober::probe(&format!("https://{}/", h), Duration::from_secs(8))).await {
        Ok(p) => CertObs {
            host,
            days_left: p.tls.as_ref().and_then(|t| t.days_left),
            not_after: p.tls.as_ref().and_then(|t| t.not_after),
            error: p.error,
            ms: p.phases.tls,
        },
        Err(e) => CertObs { host, days_left: None, not_after: None, error: format!("tls: probe task: {}", e), ms: None },
    }
}

fn write(out: &Out) -> anyhow::Result<()> {
    let text = health_core::json::write(&out.json);
    std::fs::write(format!("{}.json", out.family), text)?;
    std::fs::write(format!("{}.md", out.family), engine::markdown(&out.json))?;
    println!("[xray] wrote {}.json and {}.md (status {})", out.family, out.family, out.json.str("status"));
    Ok(())
}

fn prev(family: &str) -> Option<String> {
    std::fs::read_to_string(format!("{}.json", family)).ok()
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().collect();
    let kind = std::env::var("XRAY_KIND").ok().filter(|x| !x.is_empty()).or_else(|| args.get(1).cloned()).unwrap_or_else(|| "full".into());
    let subject = std::env::var("XRAY_SUBJECT").ok().filter(|x| !x.is_empty()).or_else(|| args.get(2).cloned()).unwrap_or_default();
    if !matches!(kind.as_str(), "full" | "vm" | "service") {
        anyhow::bail!("unknown XRAY_KIND '{}': full, vm or service", kind);
    }
    if kind != "full" && !valid_subject(&subject) {
        anyhow::bail!("XRAY_SUBJECT '{}' is not a plain declared name", subject);
    }

    let started = chrono::Utc::now().to_rfc3339();
    let cons = load_consolidated()?;
    let decl_vms = parse_vms(&cons);
    let decl_svcs = parse_services(&cons);

    let all_vms: Vec<VmObs> = decl_vms.iter().map(|v| VmObs {
        id: v.vm_id.clone(), alias: v.alias.clone(), wg_ip: v.wg_ip.clone(), provider: v.provider.clone(), cloud_name: v.cloud_name.clone(),
        shape: v.shape.clone(), wg_public_key: cons["vms"][&v.vm_id]["wg_public_key"].as_str().unwrap_or("").to_string(),
        declared_services: v.declared_services.clone(), hub: v.wg_ip == HUB_WG_IP, tcp: None, ssh: None,
    }).collect();
    let all_svcs: Vec<SvcObs> = decl_svcs.iter().map(|s| SvcObs {
        name: s.name.clone(), vm_id: s.vm_id.clone(), category: s.category.clone(), domain: s.domain.clone(), port: s.port,
        containers: s.containers.iter().map(|c| c.container_name.clone()).filter(|c| c != "?").collect(), enabled: s.enabled, tcp: None,
    }).collect();

    // the run's scope
    let (vm_ids, svc_names): (Vec<String>, Vec<String>) = match kind.as_str() {
        "vm" => {
            if !all_vms.iter().any(|v| v.id == subject) { anyhow::bail!("vm '{}' is not declared", subject); }
            let svcs = all_svcs.iter().filter(|s| s.vm_id == subject).map(|s| s.name.clone()).collect();
            (vec![subject.clone()], svcs)
        }
        "service" => {
            let s = all_svcs.iter().find(|s| s.name == subject).ok_or_else(|| anyhow::anyhow!("service '{}' is not declared", subject))?;
            (vec![s.vm_id.clone()], vec![s.name.clone()])
        }
        _ => (all_vms.iter().map(|v| v.id.clone()).collect(), all_svcs.iter().map(|s| s.name.clone()).collect()),
    };
    let scope_vms: Vec<VmObs> = all_vms.iter().filter(|v| v.hub || vm_ids.contains(&v.id)).cloned().collect();
    let vms = futures::future::join_all(scope_vms.into_iter().map(collect_vm)).await;
    let reachable = |id: &str| vms.iter().find(|v| v.id == id).and_then(|v| v.tcp.as_ref().filter(|t| t.ok).map(|_| v.wg_ip.clone()));
    // every service of a VM in scope is declared on it (its containers are checked), only the named ones are probed and reported
    let scope_svcs: Vec<SvcObs> = all_svcs.iter().filter(|s| vms.iter().any(|v| v.id == s.vm_id)).cloned().collect();
    let svcs = futures::future::join_all(scope_svcs.into_iter().map(|s| {
        let ip = if svc_names.contains(&s.name) { reachable(&s.vm_id) } else { None };
        collect_svc(s, ip)
    })).await;

    // certificates: full runs only, the hostnames come from the declared public routes (never a hand-written list)
    let certs = if kind == "full" {
        let hosts = engine::cert_hosts(&reports_common::caddy::load_public_targets());
        futures::future::join_all(hosts.into_iter().map(cert)).await
    } else {
        Vec::new()
    };
    let fleet = Fleet { vms, services: svcs, certs, disk_declaration: reports_common::disk_reserve::declaration() };
    let finished = chrono::Utc::now().to_rfc3339();
    let run = Run {
        id: std::env::var("GITHUB_RUN_ID").unwrap_or_else(|_| format!("local-{}", chrono::Utc::now().timestamp())),
        runner: std::env::var("XRAY_RUNNER").unwrap_or_else(|_| if std::env::var("GITHUB_ACTIONS").is_ok() { "gha".into() } else { "local".into() }),
        vantage: "reports runner on the mesh".into(),
        started,
        finished: finished.clone(),
    };
    let built = engine::build(&fleet, &finished);

    let mut outs: Vec<Out> = Vec::new();
    if kind == "full" {
        outs.push(engine::full_report(&fleet, &built, &run, prev(engine::FULL_FAMILY).as_deref()));
        outs.push(engine::layers_report(&built, &run));
    }
    for v in fleet.vms.iter().filter(|v| vm_ids.contains(&v.id) && kind != "service") {
        outs.push(engine::vm_report(v, &fleet, &built, &run, prev(&engine::vm_family(&v.id)).as_deref()));
    }
    for s in fleet.services.iter().filter(|s| svc_names.contains(&s.name) && s.enabled && kind != "vm") {
        outs.push(engine::service_report(s, &fleet, &built, &run, prev(&engine::service_family(&s.name)).as_deref()));
    }
    for o in &outs { write(o)?; }

    // the vacuity guard's slice: one `passed` per VM (ssh answered) and per probed service port
    let passed = |id: &str| built.checks.iter().find(|c| c.id == id).map(|c| c.status == Status::Ok);
    let mut vm_state = serde_json::Map::new();
    for v in fleet.vms.iter().filter(|v| vm_ids.contains(&v.id)) {
        if let Some(p) = passed(&format!("vms.ssh:{}", v.id)) { vm_state.insert(v.id.clone(), json!({ "passed": p })); }
    }
    let mut svc_state = serde_json::Map::new();
    for s in fleet.services.iter().filter(|s| svc_names.contains(&s.name) && s.tcp.is_some()) {
        if let Some(p) = passed(&format!("services.port:{}", s.name)) { svc_state.insert(s.name.clone(), json!({ "passed": p })); }
    }
    let slice = json!({ "kind": kind, "subject": subject, "families": outs.iter().map(|o| o.family.clone()).collect::<Vec<_>>(), "vms": vm_state, "services": svc_state });
    if let Err(e) = RunState::merge_section(Path::new(RUN_STATE_FILENAME), |s| s.xray = Some(slice)) {
        eprintln!("[run_state] xray merge failed: {e}");
    }
    println!("[xray] {} report(s), {} checks, {} root(s): {}", outs.len(), built.checks.len(), built.roots.len(), built.roots.join(", "));
    Ok(())
}
