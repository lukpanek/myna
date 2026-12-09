//! Synapse admin API: the service creates and removes its own accounts, so neither the owner nor
//! Myna needs admin rights. Needs the access token of a Synapse admin.

use anyhow::{Context, bail};
use serde_json::json;

pub struct SynapseAdmin {
    http: reqwest::Client,
    base: String,
    token: String,
}

fn encode(user_id: &str) -> String {
    user_id.replace('@', "%40").replace(':', "%3A")
}

impl SynapseAdmin {
    pub fn new(homeserver: &str, token_env: &str) -> anyhow::Result<Self> {
        let token = std::env::var(token_env)
            .ok()
            .filter(|t| !t.trim().is_empty())
            .with_context(|| format!("set {token_env} to the access token of a Synapse admin"))?;
        Ok(Self { http: reqwest::Client::new(), base: homeserver.trim_end_matches('/').to_owned(), token })
    }

    /// Creates the account, or resets its password when it already exists (state lost or
    /// recreated). Bot accounts don't count as monthly active users.
    pub async fn upsert_bot(&self, user_id: &str, password: &str, display_name: &str) -> anyhow::Result<()> {
        let response = self
            .http
            .put(format!("{}/_synapse/admin/v2/users/{}", self.base, encode(user_id)))
            .bearer_auth(&self.token)
            .json(&json!({
                "password": password,
                "displayname": display_name,
                "user_type": "bot",
                "admin": false,
                "deactivated": false,
            }))
            .send()
            .await?;
        if !response.status().is_success() {
            let status = response.status();
            bail!("Synapse admin API {status}: {}", response.text().await.unwrap_or_default());
        }
        Ok(())
    }

    /// Whether the user id is taken, deactivated accounts included.
    pub async fn exists(&self, user_id: &str) -> anyhow::Result<bool> {
        let response = self
            .http
            .get(format!("{}/_synapse/admin/v2/users/{}", self.base, encode(user_id)))
            .bearer_auth(&self.token)
            .send()
            .await?;
        match response.status().as_u16() {
            200 => Ok(true),
            404 => Ok(false),
            status => bail!("Synapse admin API {status}: {}", response.text().await.unwrap_or_default()),
        }
    }

    /// Deactivates the account and erases its messages for new readers (GDPR erase).
    pub async fn deactivate(&self, user_id: &str) -> anyhow::Result<()> {
        let response = self
            .http
            .post(format!("{}/_synapse/admin/v1/deactivate/{}", self.base, encode(user_id)))
            .bearer_auth(&self.token)
            .json(&json!({ "erase": true }))
            .send()
            .await?;
        if !response.status().is_success() {
            let status = response.status();
            bail!("Synapse admin API {status}: {}", response.text().await.unwrap_or_default());
        }
        Ok(())
    }
}
