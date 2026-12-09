//! Matrix clients of the service's accounts: login or session restore, encrypted stores,
//! cross-signing (so Myna shows the agents as verified-by-themselves devices, not unknown ones).

use anyhow::Context;
use matrix_sdk::authentication::SessionTokens;
use matrix_sdk::authentication::matrix::MatrixSession;
use matrix_sdk::config::SyncSettings;
use matrix_sdk::ruma::api::client::uiaa;
use matrix_sdk::{Client, SessionMeta};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::config::MatrixConfig;
use crate::store::{Account, Store, random_secret};

pub const DEVICE_NAME: &str = "Myna Agent";

fn store_dir(data_dir: &Path, user_id: &str) -> PathBuf {
    let localpart = user_id.trim_start_matches('@').split(':').next().unwrap_or(user_id);
    data_dir.join("matrix").join(localpart)
}

/// A logged-in client with E2EE set up. The account must already be in the store.
pub async fn connect(cfg: &MatrixConfig, data_dir: &Path, store: &Store, user_id: &str) -> anyhow::Result<Client> {
    let account = store.get(user_id).await.context("account missing from state.json")?;
    let dir = store_dir(data_dir, user_id);
    let build = || async {
        Client::builder()
            .homeserver_url(&cfg.homeserver)
            .sqlite_store(&dir, Some(&account.store_passphrase))
            .build()
            .await
    };

    if let (Some(token), Some(device)) = (&account.access_token, &account.device_id) {
        let client = build().await?;
        let session = MatrixSession {
            meta: SessionMeta { user_id: user_id.try_into()?, device_id: device.as_str().into() },
            tokens: SessionTokens { access_token: token.clone(), refresh_token: None },
        };
        client.restore_session(session).await?;
        if client.whoami().await.is_ok() {
            return Ok(client);
        }
        tracing::warn!(user_id, "stored session no longer works, logging in again");
    }

    // A new device needs a fresh crypto store.
    let _ = std::fs::remove_dir_all(&dir);
    let client = build().await?;
    let response = client
        .matrix_auth()
        .login_username(user_id, &account.password)
        .initial_device_display_name(DEVICE_NAME)
        .send()
        .await
        .with_context(|| format!("login as {user_id}"))?;
    store
        .update(user_id, |a| {
            a.access_token = Some(response.access_token.clone());
            a.device_id = Some(response.device_id.to_string());
        })
        .await?;
    // Keys are uploaded on the first sync; cross-signing needs them.
    client.sync_once(SyncSettings::default().timeout(Duration::from_secs(1))).await?;
    bootstrap_cross_signing(&client, user_id, &account.password).await;
    Ok(client)
}

async fn bootstrap_cross_signing(client: &Client, user_id: &str, password: &str) {
    let encryption = client.encryption();
    let Err(error) = encryption.bootstrap_cross_signing_if_needed(None).await else { return };
    let Some(uiaa) = error.as_uiaa_response() else {
        tracing::warn!(%error, user_id, "cross-signing setup failed");
        return;
    };
    let mut auth = uiaa::Password::new(
        uiaa::UserIdentifier::Matrix(uiaa::MatrixUserIdentifier::new(user_id.to_owned())),
        password.to_owned(),
    );
    auth.session = uiaa.session.clone();
    if let Err(error) = encryption.bootstrap_cross_signing(Some(uiaa::AuthData::Password(auth))).await {
        tracing::warn!(%error, user_id, "cross-signing setup failed");
    }
}

/// How the service signs in to the owner's account (once; only the session is kept).
pub enum OwnerLogin {
    /// From `POST /login/get_token`, made by Myna.
    Token(String),
    Password(String),
}

pub const OWNER_DEVICE_NAME: &str = "Myna Agent (chaty)";

fn owner_store_dir(data_dir: &Path, user_id: &str) -> PathBuf {
    let localpart = user_id.trim_start_matches('@').split(':').next().unwrap_or(user_id);
    data_dir.join("matrix").join(format!("owner-{localpart}"))
}

fn owner_builder(cfg: &MatrixConfig, dir: &Path, passphrase: &str) -> matrix_sdk::ClientBuilder {
    use matrix_sdk::encryption::{BackupDownloadStrategy, EncryptionSettings};
    Client::builder()
        .homeserver_url(&cfg.homeserver)
        .sqlite_store(dir, Some(passphrase))
        // Never touch the owner's cross-signing; old room keys come from their key backup when a
        // message cannot be decrypted.
        .with_encryption_settings(EncryptionSettings {
            auto_enable_cross_signing: false,
            backup_download_strategy: BackupDownloadStrategy::AfterDecryptionFailure,
            auto_enable_backups: false,
        })
}

/// Logs in to the owner's account as a new device and imports the secrets Myna exported (cross-
/// signing keys + key backup key), so the device is verified and can read old messages.
pub async fn login_owner(
    cfg: &MatrixConfig,
    data_dir: &Path,
    store: &Store,
    login: OwnerLogin,
    secrets: Option<matrix_sdk_base::crypto::types::SecretsBundle>,
) -> anyhow::Result<Client> {
    let owner = cfg.owner.as_str();
    let dir = owner_store_dir(data_dir, owner);
    let _ = std::fs::remove_dir_all(&dir);
    let passphrase = random_secret(40);
    let client = owner_builder(cfg, &dir, &passphrase).build().await?;
    let auth = client.matrix_auth();
    let response = match &login {
        OwnerLogin::Token(token) => auth.login_token(token).initial_device_display_name(OWNER_DEVICE_NAME).send().await,
        OwnerLogin::Password(password) => {
            auth.login_username(owner, password).initial_device_display_name(OWNER_DEVICE_NAME).send().await
        }
    }
    .context("login to the owner's account")?;
    anyhow::ensure!(response.user_id.as_str() == owner, "logged in as {}, not the owner", response.user_id);
    if let Some(secrets) = &secrets
        && let Err(error) = client.encryption().import_secrets_bundle(secrets).await {
            tracing::warn!(%error, "cannot import the owner's secrets; old messages stay unreadable");
        }
    store
        .put(
            owner,
            Account {
                password: String::new(),
                store_passphrase: passphrase,
                device_id: Some(response.device_id.to_string()),
                access_token: Some(response.access_token.clone()),
                room_id: None,
            },
        )
        .await?;
    Ok(client)
}

/// The owner's chat session from earlier, if it still works.
pub async fn restore_owner(cfg: &MatrixConfig, data_dir: &Path, store: &Store) -> anyhow::Result<Option<Client>> {
    let owner = cfg.owner.as_str();
    let Some(account) = store.get(owner).await else { return Ok(None) };
    let (Some(token), Some(device)) = (&account.access_token, &account.device_id) else { return Ok(None) };
    let client = owner_builder(cfg, &owner_store_dir(data_dir, owner), &account.store_passphrase).build().await?;
    let session = MatrixSession {
        meta: SessionMeta { user_id: owner.try_into()?, device_id: device.as_str().into() },
        tokens: SessionTokens { access_token: token.clone(), refresh_token: None },
    };
    client.restore_session(session).await?;
    if client.whoami().await.is_err() {
        tracing::warn!("the owner's chat session was signed out; connect the chats again in Myna");
        forget_owner(data_dir, store, owner).await;
        return Ok(None);
    }
    Ok(Some(client))
}

pub async fn forget_owner(data_dir: &Path, store: &Store, owner: &str) {
    let _ = store.remove(owner).await;
    let _ = std::fs::remove_dir_all(owner_store_dir(data_dir, owner));
}

/// Removes the local stores of an account (after it was deleted).
pub fn forget(data_dir: &Path, user_id: &str) {
    let _ = std::fs::remove_dir_all(store_dir(data_dir, user_id));
}

/// Content of a state event as JSON, `{}` when missing.
pub async fn state_json(room: &matrix_sdk::Room, event_type: &str, state_key: &str) -> Value {
    let Ok(Some(raw)) = room.get_state_event(event_type.into(), state_key).await else {
        return Value::Object(Default::default());
    };
    let json = match raw {
        matrix_sdk::deserialized_responses::RawAnySyncOrStrippedState::Sync(raw) => raw.json().get().to_owned(),
        matrix_sdk::deserialized_responses::RawAnySyncOrStrippedState::Stripped(raw) => raw.json().get().to_owned(),
    };
    serde_json::from_str::<Value>(&json)
        .ok()
        .and_then(|v| v.get("content").cloned())
        .unwrap_or(Value::Object(Default::default()))
}
