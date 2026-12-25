//! #2446 liveness probes: a port is declared down only after every try failed, and the finding names the address that
//! was probed and what each try saw. One TLS greeting read with a 3s cap, over the hub, once raised a false critical
//! while the same run's connect to the same port answered.

use crate::types::{Check, Severity};
use std::future::Future;
use std::time::{Duration, Instant};
use tokio::net::TcpStream;
use tokio::time::{sleep, timeout};

/// Waits between tries: three tries, the last one starting about 15s after the first (30s with slow failures).
pub const BACKOFF: [Duration; 2] = [Duration::from_secs(5), Duration::from_secs(10)];
pub const TCP_TIMEOUT: Duration = Duration::from_secs(3);

pub struct Probe<T> {
    pub address: String,
    pub result: Option<T>,
    pub failures: Vec<String>,
    pub tries: usize,
    pub elapsed_ms: u64,
}

impl<T> Probe<T> {
    pub fn ok(&self) -> bool {
        self.result.is_some()
    }

    /// "try 1/3: …; try 2/3: …" for the tries that failed.
    pub fn log(&self) -> String {
        self.failures
            .iter()
            .enumerate()
            .map(|(i, why)| format!("try {}/{}: {}", i + 1, self.tries, why))
            .collect::<Vec<_>>()
            .join("; ")
    }
}

/// Run `attempt` until it answers, waiting `backoff[i]` after failure i; `backoff.len() + 1` tries in all.
pub async fn retry<T, F, Fut>(address: &str, backoff: &[Duration], mut attempt: F) -> Probe<T>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, String>>,
{
    let start = Instant::now();
    let tries = backoff.len() + 1;
    let mut failures = Vec::new();
    let mut result = None;
    for i in 0..tries {
        match attempt().await {
            Ok(v) => {
                result = Some(v);
                break;
            }
            Err(why) => failures.push(why),
        }
        if let Some(wait) = backoff.get(i) {
            sleep(*wait).await;
        }
    }
    Probe { address: address.to_string(), result, failures, tries, elapsed_ms: start.elapsed().as_millis() as u64 }
}

async fn connect(address: &str) -> Result<(), String> {
    match timeout(TCP_TIMEOUT, TcpStream::connect(address)).await {
        Ok(Ok(_)) => Ok(()),
        Ok(Err(e)) => Err(e.to_string()),
        Err(_) => Err(format!("no answer within {}s", TCP_TIMEOUT.as_secs())),
    }
}

pub async fn tcp_probe_with(host: &str, port: u16, backoff: &[Duration]) -> Probe<()> {
    let address = format!("{}:{}", host, port);
    retry(&address, backoff, || connect(&address)).await
}

pub async fn tcp_probe(host: &str, port: u16) -> Probe<()> {
    tcp_probe_with(host, port, &BACKOFF).await
}

impl Probe<()> {
    pub fn detail(&self) -> String {
        if !self.ok() {
            return format!("tcp {} CLOSED on every try — {}", self.address, self.log());
        }
        if self.failures.is_empty() {
            format!("tcp {} OPEN", self.address)
        } else {
            format!("tcp {} OPEN on try {}/{} — {}", self.address, self.failures.len() + 1, self.tries, self.log())
        }
    }
}

/// The check of one port: Info when any try answered, otherwise `down` severity with the address and every try.
pub fn port_check(name: impl Into<String>, probe: &Probe<()>, why: &str, down: Severity) -> Check {
    let ok = probe.ok();
    Check {
        name: name.into(),
        passed: ok,
        details: probe.detail(),
        duration_ms: probe.elapsed_ms,
        error: if ok { None } else { Some(why.to_string()) },
        severity: if ok { Severity::Info } else { down },
    }
}

/// The same rule inside an SSH batch: `probe ADDRESS OK_REGEX KEEP_REGEX DIAL_FUNCTION`. Prints the answer's lines that
/// match KEEP_REGEX; a probe that needed more than one try, or never got an answer, adds one `PROBE …` line. No line it
/// writes holds "===", the batch's section marker. PROBE_BACKOFF (seconds) is multiplied by the try number.
pub const PROBE_SH: &str = r#"probe() {
  plog=""
  for n in 1 2 3; do
    full=$("$4" 2>&1); rc=$?
    if printf "%s\n" "$full" | grep -qE "$2"; then
      printf "%s\n" "$full" | grep -E "$3" | head -3
      if [ "$n" -gt 1 ]; then printf "PROBE %s answered on try %s/3 after:%s\n" "$1" "$n" "$plog"; fi
      return 0
    fi
    why=$(printf "%s" "$full" | tail -n 1 | tr -d "=\r" | cut -c1-80)
    plog="$plog try $n/3: exit $rc ${why:-no output};"
    if [ "$n" -lt 3 ]; then sleep $((n * ${PROBE_BACKOFF:-5})); fi
  done
  printf "PROBE %s down on every try:%s\n" "$1" "$plog"
  return 1
}
"#;

/// Whether a batch section holds an answer: a line of the answer itself (never the PROBE log) contains `needle`.
pub fn answered(section: &str, needle: &str) -> bool {
    section.lines().any(|l| !l.starts_with("PROBE ") && l.contains(needle))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const NOW: [Duration; 2] = [Duration::ZERO, Duration::ZERO];

    async fn second_try() -> Probe<()> {
        let n = AtomicUsize::new(0);
        retry("10.0.0.6:2993", &NOW, || {
            let k = n.fetch_add(1, Ordering::SeqCst);
            async move { if k == 0 { Err("no answer within 3s".to_string()) } else { Ok(()) } }
        })
        .await
    }

    #[tokio::test]
    async fn a_port_that_answers_on_the_second_try_passes() {
        let c = port_check("p", &second_try().await, "unreachable", Severity::Critical);
        assert!(c.passed, "{}", c.details);
        assert_eq!(c.severity, Severity::Info);
        assert!(c.details.contains("OPEN on try 2/3"), "{}", c.details);
    }

    #[tokio::test]
    async fn a_port_down_on_every_try_stays_critical_and_names_address_and_tries() {
        // bound then dropped: nothing listens there
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let c = port_check("p", &tcp_probe_with("127.0.0.1", port, &NOW).await, "unreachable", Severity::Critical);
        assert!(!c.passed);
        assert_eq!(c.severity, Severity::Critical);
        assert!(c.details.contains(&format!("127.0.0.1:{}", port)), "{}", c.details);
        for n in ["try 1/3", "try 2/3", "try 3/3"] {
            assert!(c.details.contains(n), "{}", c.details);
        }
    }

    #[tokio::test]
    async fn a_listening_port_passes_with_the_plain_detail() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let p = tcp_probe_with("127.0.0.1", port, &NOW).await;
        assert_eq!(p.detail(), format!("tcp 127.0.0.1:{} OPEN", port));
    }

    /// The shell probe against a dial function that answers from its `answer_from`th call on.
    fn shell(answer_from: u32) -> String {
        let count = std::env::temp_dir().join(format!("probe-sh-{}-{}", std::process::id(), answer_from));
        let _ = std::fs::remove_file(&count);
        let script = format!(
            "{PROBE_SH}PROBE_BACKOFF=0\ndial() {{ echo x >> '{f}'; if [ $(wc -l < '{f}') -ge {answer_from} ]; then printf '* OK [CAPABILITY IMAP4rev2] ready\\r\\n'; else echo 'connect:errno=111'; return 1; fi; }}\nprobe 10.0.0.6:2993 '^\\* OK' '^\\*' dial\n",
            f = count.display()
        );
        let out = std::process::Command::new("bash").arg("-c").arg(script).output().unwrap();
        let _ = std::fs::remove_file(&count);
        String::from_utf8_lossy(&out.stdout).to_string()
    }

    #[test]
    fn the_batch_probe_passes_an_answer_on_the_second_try() {
        let out = shell(2);
        assert!(answered(&out, "* OK"), "{out}");
        assert!(out.contains("answered on try 2/3"), "{out}");
    }

    #[test]
    fn the_batch_probe_down_on_every_try_is_not_an_answer_and_names_address_and_tries() {
        let out = shell(9);
        assert!(!answered(&out, "* OK"), "{out}");
        assert!(out.contains("PROBE 10.0.0.6:2993 down on every try"), "{out}");
        for n in ["try 1/3", "try 2/3", "try 3/3"] {
            assert!(out.contains(n), "{out}");
        }
        assert!(!out.contains("==="), "{out}");
    }
}
