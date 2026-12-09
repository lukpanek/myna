//! `data/state.json`: the accounts the service owns (manager + agents) with their credentials.
//! Written atomically with mode 0600; it holds passwords and access tokens.

use rand::Rng;
use rand::distr::Alphanumeric;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::Mutex;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Account {
    /// Random, set through the Synapse admin API; used for login and cross-signing.
    pub password: String,
    /// Encrypts the account's sqlite stores (state + crypto).
    pub store_passphrase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access_token: Option<String>,
    /// Agents: their DM with the owner.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room_id: Option<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct State {
    /// User id → account.
    accounts: BTreeMap<String, Account>,
}

#[derive(Clone)]
pub struct Store {
    path: PathBuf,
    state: Arc<Mutex<State>>,
}

pub fn random_secret(len: usize) -> String {
    rand::rng().sample_iter(&Alphanumeric).take(len).map(char::from).collect()
}

impl Store {
    pub fn open(data_dir: &Path) -> anyhow::Result<Self> {
        std::fs::create_dir_all(data_dir)?;
        let path = data_dir.join("state.json");
        let state = match std::fs::read_to_string(&path) {
            Ok(text) => serde_json::from_str(&text)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => State::default(),
            Err(e) => return Err(e.into()),
        };
        Ok(Self { path, state: Arc::new(Mutex::new(state)) })
    }

    pub async fn get(&self, user_id: &str) -> Option<Account> {
        self.state.lock().await.accounts.get(user_id).cloned()
    }

    pub async fn contains(&self, user_id: &str) -> bool {
        self.state.lock().await.accounts.contains_key(user_id)
    }

    /// Agent user ids (everything except the manager).
    /// Every account except the given ones (the manager, the owner's chat session).
    pub async fn agents(&self, except: &[&str]) -> Vec<String> {
        self.state.lock().await.accounts.keys().filter(|id| !except.contains(&id.as_str())).cloned().collect()
    }

    pub async fn put(&self, user_id: &str, account: Account) -> anyhow::Result<()> {
        let mut state = self.state.lock().await;
        state.accounts.insert(user_id.to_owned(), account);
        self.save(&state)
    }

    pub async fn update(&self, user_id: &str, f: impl FnOnce(&mut Account)) -> anyhow::Result<()> {
        let mut state = self.state.lock().await;
        if let Some(account) = state.accounts.get_mut(user_id) {
            f(account);
        }
        self.save(&state)
    }

    pub async fn remove(&self, user_id: &str) -> anyhow::Result<()> {
        let mut state = self.state.lock().await;
        state.accounts.remove(user_id);
        self.save(&state)
    }

    fn save(&self, state: &State) -> anyhow::Result<()> {
        let tmp = self.path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(state)?)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
        }
        std::fs::rename(&tmp, &self.path)?;
        Ok(())
    }
}
