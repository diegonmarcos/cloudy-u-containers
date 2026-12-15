//! #2027 scheduled guard: a Stalwart `BlockedIp` whose address lies inside an `AllowedIp` CIDR.
//!
//! On 2026-12-02 the port-scan auto-ban put the docker bridge gateway (172.16.100.1) on the block list although
//! 172.16.100.0/24 was on the allow list, and mail (web, SMTP, IMAP) was down for 30 minutes. Health Mail Full runs
//! every 6 h and sends ntfy on a critical finding, so this check turns a repeat into an alert.
//! The registry is read-only (`x:AllowedIp/get`, `x:BlockedIp/get`) through the admin credentials that
//! cloudy-apps-communication-mcp already holds; the apps batch prints one JSON line or `ERR:<reason>`.
//!
//! INSIDE is Critical, unreadable is Warning, `OK ... inside=0` passes.
use crate::types::{Check, Severity};
use serde_json::Value;
use std::net::IpAddr;

/// Node script run inside the cloudy-apps-communication-mcp container (prints one line).
pub const NODE_PROBE: &str = r#"(async()=>{try{const u=process.env.STALWART_ADMIN_URL,a='Basic '+Buffer.from(process.env.STALWART_ADMIN_USER+':'+process.env.STALWART_ADMIN_PASSWORD).toString('base64');if(!u)throw new Error('no admin url');const s=await(await fetch(new URL('/jmap/session',u),{headers:{Authorization:a}})).json();const id=s.primaryAccounts['urn:stalwart:jmap'];const g=async t=>{const r=await(await fetch(new URL('/jmap/',u),{method:'POST',headers:{Authorization:a,'Content-Type':'application/json'},body:JSON.stringify({using:['urn:ietf:params:jmap:core','urn:stalwart:jmap'],methodCalls:[['x:'+t+'/get',{accountId:id,ids:null},'0']]})})).json();const m=r.methodResponses[0];if(m[0]==='error')throw new Error(JSON.stringify(m[1]));return m[1].list.map(o=>o.address)};console.log(JSON.stringify({allowed:await g('AllowedIp'),blocked:await g('BlockedIp')}))}catch(e){console.log('ERR:'+e.message)}})()"#;

/// `addr` or `addr/len` -> (ip, prefix length); None when it is neither.
pub fn parse_cidr(s: &str) -> Option<(IpAddr, u8)> {
    let s = s.trim();
    let (a, len) = match s.split_once('/') {
        Some((a, l)) => (a, Some(l.parse::<u8>().ok()?)),
        None => (s, None),
    };
    let ip: IpAddr = a.parse().ok()?;
    let max = if ip.is_ipv4() { 32 } else { 128 };
    let len = len.unwrap_or(max);
    if len > max {
        return None;
    }
    Some((ip, len))
}

/// Is `ip` inside the network `net/len`? Families never match each other.
pub fn contains(net: IpAddr, len: u8, ip: IpAddr) -> bool {
    match (net, ip) {
        (IpAddr::V4(n), IpAddr::V4(i)) => mask_eq(u32::from(n) as u128, u32::from(i) as u128, len as u32, 32),
        (IpAddr::V6(n), IpAddr::V6(i)) => mask_eq(u128::from(n), u128::from(i), len as u32, 128),
        _ => false,
    }
}

fn mask_eq(a: u128, b: u128, len: u32, bits: u32) -> bool {
    if len == 0 {
        return true;
    }
    let shift = bits - len;
    (a >> shift) == (b >> shift)
}

fn check(passed: bool, details: String, severity: Severity) -> Check {
    Check {
        name: "Stalwart BlockedIp inside allowed CIDR".into(),
        passed,
        error: if passed { None } else { Some(details.clone()) },
        details,
        duration_ms: 0,
        severity,
    }
}

/// Pure evaluation of the probe's output (None = the batch did not run).
pub fn evaluate(probe: Option<&str>) -> Check {
    let raw = match probe {
        None => return check(false, "no data (oci-apps batch unavailable)".into(), Severity::Warning),
        Some(r) => r.trim(),
    };
    let v: Value = match serde_json::from_str(raw) {
        Ok(v) => v,
        Err(_) => {
            let head: String = raw.chars().take(120).collect();
            return check(false, format!("registry unreadable: {}", head), Severity::Warning);
        }
    };
    let list = |k: &str| -> Option<Vec<String>> {
        v.get(k)?.as_array()?.iter().map(|x| x.as_str().map(str::to_string)).collect()
    };
    let (allowed, blocked) = match (list("allowed"), list("blocked")) {
        (Some(a), Some(b)) => (a, b),
        _ => return check(false, "registry unreadable: unexpected shape".into(), Severity::Warning),
    };
    let nets: Vec<(IpAddr, u8)> = allowed.iter().filter_map(|s| parse_cidr(s)).collect();
    let mut inside: Vec<String> = Vec::new();
    for b in &blocked {
        if let Some((ip, _)) = parse_cidr(b) {
            if nets.iter().any(|(n, l)| contains(*n, *l, ip)) {
                inside.push(b.clone());
            }
        }
    }
    if inside.is_empty() {
        check(true, format!("OK allowed={} blocked={} inside=0", allowed.len(), blocked.len()), Severity::Info)
    } else {
        check(
            false,
            format!("BlockedIp inside an allowed CIDR: {} (allowed={} blocked={} inside={})",
                    inside.join(","), allowed.len(), blocked.len(), inside.len()),
            Severity::Critical,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ev(j: &str) -> Check {
        evaluate(Some(j))
    }

    #[test]
    fn clean_registry_passes() {
        let c = ev(r#"{"allowed":["10.0.0.0/24","172.16.100.0/24","172.18.0.0/16"],"blocked":[]}"#);
        assert!(c.passed && c.severity == Severity::Info);
        assert_eq!(c.details, "OK allowed=3 blocked=0 inside=0");
    }

    #[test]
    fn the_2026_12_02_gateway_ban_is_critical() {
        let c = ev(r#"{"allowed":["172.16.100.0/24"],"blocked":["172.16.100.1"]}"#);
        assert!(!c.passed && c.severity == Severity::Critical);
        assert!(c.details.contains("172.16.100.1") && c.details.contains("inside=1"));
    }

    #[test]
    fn a_ban_outside_every_allowed_cidr_is_fine() {
        let c = ev(r#"{"allowed":["172.16.100.0/24","10.0.0.0/24"],"blocked":["172.16.101.1","8.8.8.8","10.0.1.5"]}"#);
        assert!(c.passed, "{}", c.details);
        assert!(c.details.ends_with("inside=0"));
    }

    #[test]
    fn cidr_edges() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        assert!(contains(ip("10.0.0.0"), 24, ip("10.0.0.255")));
        assert!(!contains(ip("10.0.0.0"), 24, ip("10.0.1.0")));
        assert!(contains(ip("172.18.0.0"), 16, ip("172.18.255.255")));
        assert!(!contains(ip("172.18.0.0"), 16, ip("172.19.0.0")));
        assert!(contains(ip("1.2.3.4"), 32, ip("1.2.3.4")));
        assert!(!contains(ip("1.2.3.4"), 32, ip("1.2.3.5")));
        assert!(contains(ip("0.0.0.0"), 0, ip("203.0.113.9")));
        assert!(contains(ip("fd00::"), 8, ip("fd12::1")));
        assert!(!contains(ip("fd00::"), 16, ip("fd01::1")));
        assert!(contains(ip("2001:db8::"), 32, ip("2001:db8:ffff::1")));
        assert!(!contains(ip("2001:db8::"), 32, ip("2001:db9::1")));
        assert!(!contains(ip("10.0.0.0"), 8, ip("::ffff:10.1.1.1")), "families never match");
        assert!(!contains(ip("::"), 0, ip("10.0.0.1")), "families never match");
    }

    #[test]
    fn v6_ban_inside_a_v6_allow_is_critical() {
        let c = ev(r#"{"allowed":["fd00::/8"],"blocked":["fd12::1"]}"#);
        assert!(!c.passed && c.severity == Severity::Critical);
    }

    #[test]
    fn a_single_address_allow_matches_only_itself() {
        assert!(!ev(r#"{"allowed":["1.2.3.4"],"blocked":["1.2.3.4"]}"#).passed);
        assert!(ev(r#"{"allowed":["1.2.3.4"],"blocked":["1.2.3.5"]}"#).passed);
    }

    #[test]
    fn unreadable_is_a_warning_never_critical_never_a_pass() {
        for p in [None, Some("ERR:fetch failed"), Some(""), Some("not json"), Some(r#"{"allowed":[1],"blocked":[]}"#),
                  Some(r#"{"allowed":[]}"#)] {
            let c = evaluate(p);
            assert!(!c.passed && c.severity == Severity::Warning, "{:?} -> {:?}", p, c);
        }
    }

    #[test]
    fn unparsable_entries_are_skipped_not_fatal() {
        let c = ev(r#"{"allowed":["junk","10.0.0.0/99","10.0.0.0/24"],"blocked":["also junk","10.0.0.7"]}"#);
        assert!(!c.passed && c.severity == Severity::Critical && c.details.contains("10.0.0.7"));
    }

    #[test]
    fn the_node_probe_is_read_only() {
        assert!(NODE_PROBE.contains("/get") && !NODE_PROBE.contains("/set") && !NODE_PROBE.contains("destroy"));
    }
}
