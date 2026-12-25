use crate::probe::{retry, BACKOFF};
use reqwest::Client;
use std::sync::atomic::{AtomicU16, Ordering};
use std::time::Duration;
use tokio::time::timeout;
use trust_dns_resolver::config::{NameServerConfig, Protocol, ResolverConfig, ResolverOpts};
use trust_dns_resolver::TokioAsyncResolver;

pub const HTTP_TIMEOUT: Duration = Duration::from_secs(8);
pub const HICKORY_IP: &str = "10.0.0.1";

/// How often a throttled probe asks again.
pub const THROTTLE_RETRIES: u32 = 2;

/// The edge rate-limits anonymous requests per client address, and this runner shares its address with everything else on
/// its host, so a 429 says the probe was throttled, not that the service is down (#2341: four live checks failed that
/// way). The wait the edge asks for, when the answer is a 429; a minute window is the longest it can be.
pub fn throttle_wait(status: u16, retry_after: Option<&str>) -> Option<Duration> {
    if status != 429 {
        return None;
    }
    let asked = retry_after.and_then(|v| v.trim().parse::<u64>().ok()).unwrap_or(60);
    Some(Duration::from_secs(asked.clamp(1, 65)))
}

/// Send with HTTP_TIMEOUT per attempt; on 429 wait and ask again. The last answer is returned as it is, so a probe that
/// stays throttled still fails with 429 as its cause.
pub async fn send_unthrottled(
    req: reqwest::RequestBuilder,
) -> Result<Result<reqwest::Response, reqwest::Error>, tokio::time::error::Elapsed> {
    for _ in 0..THROTTLE_RETRIES {
        let Some(again) = req.try_clone() else { break };
        let out = timeout(HTTP_TIMEOUT, again.send()).await;
        let wait = match &out {
            Ok(Ok(r)) => throttle_wait(r.status().as_u16(), r.headers().get("retry-after").and_then(|v| v.to_str().ok())),
            _ => None,
        };
        match wait {
            Some(w) => tokio::time::sleep(w).await,
            None => return out,
        }
    }
    timeout(HTTP_TIMEOUT, req.send()).await
}

/// GET until the endpoint answers: a transport error, a timeout or a gateway status (502/503/504) is asked again
/// (#2446). `Err` is the last status seen (0 = none) and every try.
pub async fn get_retrying(client: &Client, url: &str) -> Result<reqwest::Response, (u16, String)> {
    let last = AtomicU16::new(0);
    let probe = retry(url, &BACKOFF, || {
        let last = &last;
        async move {
            match send_unthrottled(client.get(url)).await {
                Ok(Ok(r)) => {
                    let code = r.status().as_u16();
                    last.store(code, Ordering::SeqCst);
                    if matches!(code, 502..=504) { Err(format!("HTTP {}", code)) } else { Ok(r) }
                }
                Ok(Err(e)) => Err(format!("err: {}", e)),
                Err(_) => Err("timeout".to_string()),
            }
        }
    })
    .await;
    let log = probe.log();
    probe.result.ok_or_else(|| (last.load(Ordering::SeqCst), format!("GET {} failed on every try — {}", url, log)))
}

/// Native HTTP GET with reqwest
pub async fn http_get(client: &Client, url: &str) -> (bool, u16, String) {
    match get_retrying(client, url).await {
        Ok(resp) => {
            let code = resp.status().as_u16();
            let ok = code >= 200 && code < 500;
            (ok, code, code.to_string())
        }
        Err((code, why)) => (false, code, why),
    }
}

/// Build Hickory DNS resolver pointed at 10.0.0.1
pub fn hickory_resolver() -> TokioAsyncResolver {
    let mut rc = ResolverConfig::new();
    rc.add_name_server(NameServerConfig::new(
        format!("{}:53", HICKORY_IP).parse().unwrap(),
        Protocol::Udp,
    ));
    let mut opts = ResolverOpts::default();
    opts.timeout = Duration::from_secs(3);
    opts.attempts = 2;
    TokioAsyncResolver::tokio(rc, opts)
}

/// Build public DNS resolver (1.1.1.1)
pub fn public_resolver() -> TokioAsyncResolver {
    let mut rc = ResolverConfig::new();
    rc.add_name_server(NameServerConfig::new(
        "1.1.1.1:53".parse().unwrap(),
        Protocol::Udp,
    ));
    let mut opts = ResolverOpts::default();
    opts.timeout = Duration::from_secs(5);
    opts.attempts = 2;
    TokioAsyncResolver::tokio(rc, opts)
}

/// DNS A record lookup; `Err` names the lookup and every try.
pub async fn dns_resolve(resolver: &TokioAsyncResolver, name: &str) -> Result<String, String> {
    let probe = retry(name, &BACKOFF, || async move {
        match timeout(Duration::from_secs(3), resolver.lookup_ip(name)).await {
            Ok(Ok(lookup)) => lookup.iter().next().map(|ip| ip.to_string()).ok_or_else(|| "empty answer".to_string()),
            Ok(Err(e)) => Err(e.to_string()),
            Err(_) => Err("timeout".to_string()),
        }
    })
    .await;
    let log = probe.log();
    probe.result.ok_or_else(|| format!("A {} unresolved — {}", name, log))
}

/// DNS TXT lookup; `Err` names the lookup and every try.
pub async fn dns_txt(resolver: &TokioAsyncResolver, name: &str) -> Result<String, String> {
    let probe = retry(name, &BACKOFF, || async move {
        match timeout(Duration::from_secs(5), resolver.txt_lookup(name)).await {
            Ok(Ok(lookup)) => {
                let txts: Vec<String> = lookup.iter().map(|r| r.to_string()).collect();
                if txts.is_empty() { Err("empty answer".to_string()) } else { Ok(txts.join(" ")) }
            }
            Ok(Err(e)) => Err(e.to_string()),
            Err(_) => Err("timeout".to_string()),
        }
    })
    .await;
    let log = probe.log();
    probe.result.ok_or_else(|| format!("TXT {} unresolved — {}", name, log))
}

/// DNS MX lookup; `Err` names the lookup and every try.
pub async fn dns_mx(resolver: &TokioAsyncResolver, name: &str) -> Result<Vec<(String, String)>, String> {
    let probe = retry(name, &BACKOFF, || async move {
        match timeout(Duration::from_secs(5), resolver.mx_lookup(name)).await {
            Ok(Ok(lookup)) => {
                let mx: Vec<(String, String)> =
                    lookup.iter().map(|mx| (mx.preference().to_string(), mx.exchange().to_string())).collect();
                if mx.is_empty() { Err("empty answer".to_string()) } else { Ok(mx) }
            }
            Ok(Err(e)) => Err(e.to_string()),
            Err(_) => Err("timeout".to_string()),
        }
    })
    .await;
    let log = probe.log();
    probe.result.ok_or_else(|| format!("MX {} unresolved — {}", name, log))
}

/// Build standard HTTP client (no auth)
pub fn http_client() -> Client {
    Client::builder()
        .timeout(HTTP_TIMEOUT)
        .danger_accept_invalid_certs(true)
        .redirect(reqwest::redirect::Policy::none())
        .pool_max_idle_per_host(20)
        .build()
        .unwrap()
}

/// Build auth HTTP client with bearer token
pub fn auth_client(token: &str) -> Client {
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert(
        "Authorization",
        format!("Bearer {}", token).parse().unwrap(),
    );
    Client::builder()
        .timeout(HTTP_TIMEOUT)
        .danger_accept_invalid_certs(true)
        .redirect(reqwest::redirect::Policy::limited(5))
        .default_headers(headers)
        .pool_max_idle_per_host(20)
        .build()
        .unwrap()
}

/// Run openssl s_client check via subprocess (for TLS probing mail ports)
pub async fn openssl_connect(host: &str, port: u16, starttls: Option<&str>) -> (bool, String) {
    openssl_connect_inner(host, port, host, starttls).await
}

/// Same as openssl_connect but lets the caller probe an explicit address while
/// keeping a different SNI (useful for WG-IP probes against a public cert name).
pub async fn openssl_connect_wg(
    addr: &str,
    port: u16,
    sni: &str,
    starttls: Option<&str>,
) -> (bool, String) {
    openssl_connect_inner(addr, port, sni, starttls).await
}

async fn openssl_connect_inner(
    addr: &str,
    port: u16,
    sni: &str,
    starttls: Option<&str>,
) -> (bool, String) {
    let address = format!("{}:{}", addr, port);
    let probe = retry(&address, &BACKOFF, || async move {
        let (ok, detail) = openssl_once(addr, port, sni, starttls).await;
        if ok { Ok(detail) } else { Err(detail) }
    })
    .await;
    let log = probe.log();
    match probe.result {
        Some(detail) => (true, detail),
        None => (false, format!("tls {} (SNI {}) failed on every try — {}", address, sni, log)),
    }
}

async fn openssl_once(
    addr: &str,
    port: u16,
    sni: &str,
    starttls: Option<&str>,
) -> (bool, String) {
    let mut args = vec![
        "s_client".to_string(),
        "-connect".to_string(),
        format!("{}:{}", addr, port),
        "-servername".to_string(),
        sni.to_string(),
    ];
    if let Some(proto) = starttls {
        args.push("-starttls".to_string());
        args.push(proto.to_string());
    }

    let result = timeout(Duration::from_secs(5), async {
        let mut child = tokio::process::Command::new("openssl")
            .args(&args)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()?;
        // Write "Q\n" to stdin and drop it
        if let Some(mut stdin) = child.stdin.take() {
            use tokio::io::AsyncWriteExt;
            let _ = stdin.write_all(b"Q\n").await;
            drop(stdin);
        }
        child.wait_with_output().await
    })
    .await;

    match result {
        Ok(Ok(output)) => {
            let combined = format!(
                "{}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            let connected = combined.contains("CONNECTED");
            let expiry = combined
                .lines()
                .find(|l| l.contains("Not After"))
                .map(|l| l.trim().to_string());
            let detail = if connected {
                if let Some(exp) = expiry {
                    format!("TLS OK ({})", exp)
                } else {
                    "TLS OK".to_string()
                }
            } else {
                "FAIL".to_string()
            };
            (connected, detail)
        }
        _ => (false, "timeout/error".to_string()),
    }
}

/// Run a curl command and return (ok, http_code_string)
#[allow(dead_code)]
pub async fn curl_status(url: &str, timeout_secs: u64) -> (bool, String) {
    let result = timeout(
        Duration::from_secs(timeout_secs + 2),
        tokio::process::Command::new("curl")
            .args([
                "-sk",
                "-o",
                "/dev/null",
                "-w",
                "%{http_code}",
                "--max-time",
                &timeout_secs.to_string(),
                url,
            ])
            .output(),
    )
    .await;

    match result {
        Ok(Ok(output)) if output.status.success() => {
            let code = String::from_utf8_lossy(&output.stdout).trim().to_string();
            let ok = matches!(code.as_str(), "200" | "301" | "302" | "303");
            (ok, code)
        }
        _ => (false, "0".to_string()),
    }
}

#[cfg(test)]
mod throttle_tests {
    use super::*;

    #[test]
    fn only_a_429_is_waited_out_and_never_longer_than_the_window() {
        assert_eq!(throttle_wait(429, Some("12")), Some(Duration::from_secs(12)));
        assert_eq!(throttle_wait(429, None), Some(Duration::from_secs(60)));
        assert_eq!(throttle_wait(429, Some("3600")), Some(Duration::from_secs(65)));
        for code in [200, 302, 401, 500, 502] {
            assert_eq!(throttle_wait(code, Some("5")), None, "{code} is a real answer");
        }
    }
}
