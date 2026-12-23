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

    /// #2214 M4 every mailbox (id, name, parent): the sender groups and their tags.
    pub async fn mailboxes(&self) -> Result<Vec<MailboxRow>> {
        match self.call("Mailbox/get", json!({ "ids": null, "properties": ["name", "parentId"] })).await? {
            Ok(v) => Ok(serde_json::from_value(v.get("list").cloned().unwrap_or(Value::Null)).unwrap_or_default()),
            Err(e) => bail!("Mailbox/get failed: {e}"),
        }
    }

    /// #2214 M4 ids matching `filter`, newest first, at most `limit`, paging until done.
    pub async fn email_query(&self, filter: Value, limit: usize) -> Result<Vec<String>> {
        let mut out: Vec<String> = Vec::new();
        while out.len() < limit {
            let want = (limit - out.len()).min(QUERY_PAGE);
            let args = json!({
                "filter": filter,
                "sort": [{ "property": "receivedAt", "isAscending": false }],
                "position": out.len(),
                "limit": want,
            });
            let v = match self.call("Email/query", args).await? {
                Ok(v) => v,
                Err(e) => bail!("Email/query failed: {e}"),
            };
            let page: Vec<String> = v
                .get("ids")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
                .unwrap_or_default();
            if page.is_empty() {
                break;
            }
            out.extend(page);
        }
        out.truncate(limit);
        Ok(out)
    }

    /// #2214 M4 `Email/get` of `ids` with `properties`, raw. Read only. The one write of this client is
    /// [`Jmap::email_set_keywords`] (M4b), and it can only touch `$c3` keywords.
    pub async fn email_get(&self, ids: &[String], properties: &[&str]) -> Result<Vec<Value>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        match self.call("Email/get", json!({ "ids": ids, "properties": properties })).await? {
            Ok(v) => Ok(v.get("list").and_then(Value::as_array).cloned().unwrap_or_default()),
            Err(e) => bail!("Email/get failed: {e}"),
        }
    }
}

impl Jmap {
    /// #2214 M6 the text body of `ids` (subject, from, date, mailboxes and the decoded text parts),
    /// bounded per part. READ ONLY.
    pub async fn email_get_text(&self, ids: &[String], max_bytes: usize) -> Result<Vec<Value>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let args = json!({
            "ids": ids,
            "properties": ["subject", "from", "receivedAt", "mailboxIds", "textBody", "bodyValues"],
            "fetchTextBodyValues": true,
            "maxBodyValueBytes": max_bytes,
        });
        match self.call("Email/get", args).await? {
            Ok(v) => Ok(v.get("list").and_then(Value::as_array).cloned().unwrap_or_default()),
            Err(e) => bail!("Email/get failed: {e}"),
        }
    }
}

/// #2214 M4b what one keyword `Email/set` did.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SetOutcome {
    pub updated: Vec<String>,
    /// id -> the server's SetError type
    pub not_updated: std::collections::BTreeMap<String, String>,
}

impl Jmap {
    /// #2214 M4b the ONLY mailbox write of this service: `Email/set` update patches that set (true) or
    /// remove (null) keywords of the `$c3` scheme. Every patch is checked before any request
    /// ([`crate::keywords::is_c3_keyword_patch`]): a patch naming `mailboxIds`, any other keyword or any
    /// other property is refused whole and nothing is sent, so this client can never file, move or
    /// destroy mail (the jmap-sorter stays the one writer of membership). No `create`, no `destroy`.
    pub async fn email_set_keywords(&self, patches: &std::collections::BTreeMap<String, serde_json::Map<String, Value>>) -> Result<SetOutcome> {
        if patches.is_empty() {
            return Ok(SetOutcome::default());
        }
        if let Some((id, _)) = patches.iter().find(|(_, p)| !crate::keywords::is_c3_keyword_patch(p)) {
            bail!("refused: the patch for {id} is not a $c3 keyword-only patch (nothing was sent)");
        }
        let update: serde_json::Map<String, Value> = patches.iter().map(|(id, p)| (id.clone(), Value::Object(p.clone()))).collect();
        let v = match self.call("Email/set", json!({ "update": update })).await? {
            Ok(v) => v,
            Err(e) => bail!("Email/set failed: {e}"),
        };
        let mut out = SetOutcome::default();
        if let Some(u) = v.get("updated").and_then(Value::as_object) {
            out.updated = u.keys().cloned().collect();
        }
        if let Some(n) = v.get("notUpdated").and_then(Value::as_object) {
            for (id, e) in n {
                out.not_updated.insert(id.clone(), e.get("type").and_then(Value::as_str).unwrap_or("unknown").to_string());
            }
        }
        Ok(out)
    }
}

impl Jmap {
    /// #2214 M7 one `Email/query` page at `position`, by `receivedAt` (oldest first when
    /// `ascending`): the graph backfill's cursor. Read only.
    pub async fn email_query_page(&self, filter: Value, position: usize, limit: usize, ascending: bool) -> Result<Vec<String>> {
        let args = json!({
            "filter": filter,
            "sort": [{ "property": "receivedAt", "isAscending": ascending }],
            "position": position,
            "limit": limit.min(QUERY_PAGE),
        });
        let v = match self.call("Email/query", args).await? {
            Ok(v) => v,
            Err(e) => bail!("Email/query failed: {e}"),
        };
        Ok(v.get("ids")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
            .unwrap_or_default())
    }
}

/// `Email/query` page size (a server may cap it lower; paging carries on).
pub const QUERY_PAGE: usize = 500;

/// #2214 M4 one mailbox of `Mailbox/get`.
#[derive(Debug, Clone, Default, PartialEq, serde::Deserialize)]
pub struct MailboxRow {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(rename = "parentId", default)]
    pub parent_id: Option<String>,
}
