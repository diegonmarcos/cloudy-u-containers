//! #2524 The monthly-cap alert: once the month's ledgered spend reaches the declared share of the global monthly cap,
//! the fleet bot (c3-bot, through the relay's POST /send) says so, once per month and cap. No cap (0) = no alert.

use crate::state::AppState;
use crate::util::{month_start, now_unix};
use serde_json::{json, Value};
use std::sync::Arc;

fn key(cap: f64) -> String {
    format!("cap_alert:{}:{cap}", month_start(now_unix()))
}

/// What GET /v1/activity says about the alert.
pub fn report(st: &AppState) -> Value {
    match &st.cfg.alert {
        None => Value::Null,
        Some(a) => {
            let sent = st.budgets.global().monthly_usd.and_then(|c| st.ledger.meta(&key(c))).and_then(|v| v.parse::<u64>().ok());
            json!({ "at_pct": a.at_pct, "configured": st.alert_token.is_some(), "sent_at": sent })
        }
    }
}

/// Called after a paid call is ledgered. The month is claimed before sending, and released when the relay refuses, so
/// the next paid call tries again and two concurrent calls send one message.
pub fn check(st: &Arc<AppState>) {
    let Some(a) = st.cfg.alert.clone() else { return };
    let Some(cap) = st.budgets.global().monthly_usd.filter(|c| *c > 0.0) else { return };
    let spent = st.ledger.spent("global", month_start(now_unix()));
    if !spent.is_finite() || spent + 1e-12 < cap * a.at_pct / 100.0 {
        return;
    }
    if st.alert_token.is_none() {
        st.log.event("cap_alert_not_configured", json!({ "spent_month_usd": spent, "cap_usd": cap }));
        return;
    }
    let k = key(cap);
    if !st.ledger.claim(&k, &now_unix().to_string()) {
        return;
    }
    let st = st.clone();
    tokio::spawn(async move {
        let text = format!("[warn] Cloudy AI Router: ${spent:.2} of the ${cap:.2} monthly cap is spent ({:.0}%).", 100.0 * spent / cap);
        let token = st.alert_token.as_ref().map(|t| t.to_string()).unwrap_or_default();
        // never follow a redirect with the relay bearer
        let http = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).timeout(std::time::Duration::from_secs(10)).build();
        let ok = match http {
            Ok(h) => h.post(&a.relay_url).bearer_auth(token).json(&json!({ "text": text })).send().await.map(|r| r.status().is_success()).unwrap_or(false),
            Err(_) => false,
        };
        if !ok {
            st.ledger.release(&k);
        }
        st.log.event("cap_alert", json!({ "sent": ok, "spent_month_usd": spent, "cap_usd": cap }));
    });
}
