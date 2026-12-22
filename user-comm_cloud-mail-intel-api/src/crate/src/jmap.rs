//! The JMAP calls the change feed needs: the session (account id), the current
//! `Email` state, and `Email/changes`. Same account and transport as the
//! Stalwart jmap-sorter (basic auth, self-signed certificate on the mesh).

use anyhow::{anyhow, bail, Context, Result};
use base64::Engine;
use serde_json::{json, Value};
use std::time::Duration;

pub struct Jmap {
    http: reqwest::Client,
    base: String,
    auth: String,
    account_id: tokio::sync::RwLock<Option<String>>,
}

/// One `Email/changes` page.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Changes {
    pub created: Vec<String>,
    pub updated: Vec<String>,
    pub destroyed: Vec<String>,
    pub new_state: String,
    pub has_more: bool,
}

/// Why a change feed could not continue from its token.
#[derive(Debug, PartialEq)]
pub enum ChangesError {
    /// RFC 8620 5.2: the server cannot compute changes from that state any more.
    CannotCalculate,
    Other(String),
}

impl Jmap {
    pub fn new(base: &str, user: &str, password: &str) -> Result<Self> {
        let http = reqwest::Client::builder()
            // Stalwart's JMAP listener presents a self-signed certificate; the
            // connection stays on the WireGuard mesh (the sorter's reason).
            .danger_accept_invalid_certs(true)
            .timeout(Duration::from_secs(60))
            .connect_timeout(Duration::from_secs(10))
            .build()
            .context("building the JMAP HTTP client")?;
        let creds = base64::engine::general_purpose::STANDARD.encode(format!("{user}:{password}"));
        Ok(Self {
            http,
            base: base.trim_end_matches('/').to_string(),
            auth: format!("Basic {creds}"),
            account_id: tokio::sync::RwLock::new(None),
        })
    }

    async fn account(&self) -> Result<String> {
        if let Some(id) = self.account_id.read().await.clone() {
            return Ok(id);
        }
        let resp = self
            .http
            .get(format!("{}/jmap/session", self.base))
            .header("Authorization", &self.auth)
            .send()
            .await
            .context("JMAP session request")?;
        let status = resp.status();
        if !status.is_success() {
            bail!("JMAP session returned {status}");
        }
        let session: Value = resp.json().await.context("decoding the JMAP session")?;
        let id = session
            .get("primaryAccounts")
            .and_then(|a| a.get("urn:ietf:params:jmap:mail"))
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("session has no primaryAccounts[urn:ietf:params:jmap:mail]"))?
            .to_string();
        *self.account_id.write().await = Some(id.clone());
        Ok(id)
    }

    /// One method call; a JMAP `error` response comes back as `Err(args)`.
    async fn call(&self, name: &str, mut args: Value) -> Result<std::result::Result<Value, Value>> {
        let account = self.account().await?;
        args["accountId"] = json!(account);
        let body = json!({
            "using": ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
            "methodCalls": [[name, args, "0"]],
        });
        let resp = self
            .http
            .post(format!("{}/jmap/", self.base))
            .header("Authorization", &self.auth)
            .json(&body)
            .send()
            .await
            .with_context(|| format!("JMAP {name} request"))?;
        let status = resp.status();
        if !status.is_success() {
            bail!("JMAP {name} returned {status}");
        }
        let v: Value = resp.json().await.with_context(|| format!("decoding JMAP {name}"))?;
        let first = v
            .get("methodResponses")
            .and_then(Value::as_array)
            .and_then(|a| a.first())
            .and_then(Value::as_array)
            .ok_or_else(|| anyhow!("{name}: no methodResponses"))?;
        let kind = first.first().and_then(Value::as_str).unwrap_or("");
        let out = first.get(1).cloned().unwrap_or(Value::Null);
        Ok(if kind == "error" { Err(out) } else { Ok(out) })
    }

    /// The account's current `Email` state (an `Email/get` of no ids).
    pub async fn email_state(&self) -> Result<String> {
        match self.call("Email/get", json!({ "ids": [] })).await? {
            Ok(v) => v
                .get("state")
                .and_then(Value::as_str)
                .map(str::to_string)
                .ok_or_else(|| anyhow!("Email/get answered without a state")),
            Err(e) => bail!("Email/get failed: {e}"),
        }
    }

    /// One page of `Email/changes` since `since`.
    pub async fn email_changes(&self, since: &str, max: usize) -> Result<std::result::Result<Changes, ChangesError>> {
        let res = self.call("Email/changes", json!({ "sinceState": since, "maxChanges": max })).await?;
        let v = match res {
            Ok(v) => v,
            Err(e) => {
                let kind = e.get("type").and_then(Value::as_str).unwrap_or("");
                return Ok(Err(if kind == "cannotCalculateChanges" {
                    ChangesError::CannotCalculate
                } else {
                    ChangesError::Other(e.to_string())
                }));
            }
        };
        let ids = |k: &str| -> Vec<String> {
            v.get(k)
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
                .unwrap_or_default()
        };
        Ok(Ok(Changes {
            created: ids("created"),
            updated: ids("updated"),
            destroyed: ids("destroyed"),
            new_state: v.get("newState").and_then(Value::as_str).unwrap_or(since).to_string(),
            has_more: v.get("hasMoreChanges").and_then(Value::as_bool).unwrap_or(false),
        }))
    }
}
