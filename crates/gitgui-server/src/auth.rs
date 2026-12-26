//! T3 70cd258d consumes a pairing grant before checking the requested scopes.
//! GitGui preserves the grant on scope errors in both storage modes so the
//! client can correct the request before the grant expires.
#[path = "auth_repository.rs"]
mod auth_repository;

pub(crate) use auth_repository::required as authentication_required;
use gitgui_protocol::{
    ADMIN_SCOPES, AuthSession, CLIENT_SCOPES, PairingCredentialResponse, TokenExchangeResponse,
    WebSocketTicketResponse,
};
use rand::RngCore;
use std::{
    collections::HashMap,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::Mutex;

const SESSION_TTL: Duration = Duration::from_secs(30 * 24 * 60 * 60);
const PAIRING_TTL: Duration = Duration::from_secs(10 * 60);
const WEBSOCKET_TICKET_TTL: Duration = Duration::from_secs(5 * 60);

struct CredentialGrant {
    scopes: Vec<String>,
    expires_at: SystemTime,
}

#[derive(Clone, Debug)]
struct SessionRecord {
    id: String,
    scopes: Vec<String>,
    expires_at: SystemTime,
}

struct TicketRecord {
    session_token: String,
    expires_at: SystemTime,
}

#[derive(Debug)]
pub(crate) enum AuthError {
    Unauthorized,
    Forbidden,
    InvalidScope,
    Storage,
    IdentityMismatch,
}

pub(crate) struct AuthStore {
    environment_id: String,
    repository: Option<auth_repository::AuthRepository>,
    bootstrap_credential: Option<String>,
    pairing_credentials: Mutex<HashMap<String, CredentialGrant>>,
    sessions: Mutex<HashMap<String, SessionRecord>>,
    websocket_tickets: Mutex<HashMap<String, TicketRecord>>,
}

/// SSH discovery and owner pairing must never initialize a missing identity.
#[cfg(any(target_os = "linux", test))]
pub(crate) fn read_existing_identity(
    data_dir: &std::path::Path,
) -> std::io::Result<Option<String>> {
    use serde::de::Error as _;
    use std::io::{self, Read};

    const LIMIT: u64 = 4096;
    let file = match std::fs::File::open(data_dir.join(crate::SERVER_ID_FILE)) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    if file.metadata()?.len() > LIMIT {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "oversized environment identity",
        ));
    }
    let value: crate::PersistedServerIdentity = serde_json::from_reader(file.take(LIMIT))?;
    if value.schema_version != crate::PERSISTENCE_SCHEMA_VERSION
        || !crate::is_valid_environment_id(&value.server_id)
    {
        return Err(serde_json::Error::custom("invalid environment identity").into());
    }
    Ok(Some(value.server_id))
}

impl AuthStore {
    pub(crate) fn new(environment_id: String, bootstrap_credential: Option<String>) -> Self {
        Self {
            environment_id,
            repository: None,
            bootstrap_credential: bootstrap_credential.filter(|value| !value.is_empty()),
            pairing_credentials: Mutex::new(HashMap::new()),
            sessions: Mutex::new(HashMap::new()),
            websocket_tickets: Mutex::new(HashMap::new()),
        }
    }

    /// Persistent managed store. Call from a blocking worker during startup.
    pub(crate) fn open(
        environment_id: String,
        bootstrap_credential: Option<String>,
        data_dir: &std::path::Path,
    ) -> Result<Self, AuthError> {
        let repository = auth_repository::AuthRepository::open(data_dir, &environment_id)?;
        let mut store = Self::new(environment_id, bootstrap_credential);
        store.repository = Some(repository);
        Ok(store)
    }

    /// The OS-owner helper must read an existing server identity, never create one.
    #[cfg(any(target_os = "linux", test))]
    pub(crate) async fn issue_owner_pairing(
        data_dir: &std::path::Path,
        expected_environment_id: &str,
    ) -> Result<PairingCredentialResponse, AuthError> {
        let path = data_dir.to_owned();
        let expected = expected_environment_id.to_owned();
        tokio::task::spawn_blocking(move || {
            // Both syntax and schema errors map to io::ErrorKind::InvalidData.
            let identity = read_existing_identity(&path)
                .map_err(|error| match error.downcast::<serde_json::Error>() {
                    Ok(json) if json.is_data() => AuthError::IdentityMismatch,
                    _ => AuthError::Storage,
                })?
                .ok_or(AuthError::Storage)?;
            if identity != expected {
                return Err(AuthError::IdentityMismatch);
            }
            let repo = auth_repository::AuthRepository::open(&path, &expected)?;
            let scopes = [
                gitgui_protocol::SCOPE_REPOSITORY_READ,
                gitgui_protocol::SCOPE_REPOSITORY_OPERATE,
                gitgui_protocol::SCOPE_REPOSITORY_MANAGE,
            ]
            .iter()
            .map(|s| (*s).to_string())
            .collect::<Vec<_>>();
            let credential = random_token("ggp");
            repo.issue(&credential, &scopes, SystemTime::now() + PAIRING_TTL)?;
            Ok(PairingCredentialResponse {
                credential,
                expires_in: PAIRING_TTL.as_secs(),
                scopes,
            })
        })
        .await
        .map_err(|_| AuthError::Storage)?
    }

    pub(crate) fn required(&self) -> bool {
        self.repository.is_some() || self.bootstrap_credential.is_some()
    }

    pub(crate) async fn exchange(
        &self,
        subject_token: &str,
        requested_scope: Option<&str>,
    ) -> Result<TokenExchangeResponse, AuthError> {
        let admin = self
            .bootstrap_credential
            .as_deref()
            .is_some_and(|expected| {
                constant_time_equal(expected.as_bytes(), subject_token.as_bytes())
            })
            .then(|| {
                ADMIN_SCOPES
                    .iter()
                    .map(|scope| (*scope).to_string())
                    .collect()
            });
        if let Some(repo) = self.repository.clone() {
            let subject = subject_token.to_string();
            let requested = requested_scope.map(str::to_owned);
            let token = random_token("ggs");
            let session = SessionRecord {
                id: random_token("session"),
                scopes: Vec::new(),
                expires_at: SystemTime::now() + SESSION_TTL,
            };
            let issued = token.clone();
            let scopes = tokio::task::spawn_blocking(move || {
                repo.exchange(
                    Some(&subject),
                    admin,
                    requested.as_deref(),
                    &issued,
                    &session,
                )
            })
            .await
            .map_err(|_| AuthError::Storage)??;
            return Ok(exchange_response(token, &scopes));
        }
        let scopes = if let Some(granted) = admin {
            requested_scopes(requested_scope, &granted)?
        } else {
            let mut credentials = self.pairing_credentials.lock().await;
            remove_expired(&mut credentials, |grant| grant.expires_at);
            let grant = credentials
                .get(subject_token)
                .filter(|grant| grant.expires_at > SystemTime::now())
                .ok_or(AuthError::Unauthorized)?;
            let scopes = requested_scopes(requested_scope, &grant.scopes)?;
            credentials.remove(subject_token);
            scopes
        };

        let token = random_token("ggs");
        let session = SessionRecord {
            id: random_token("session"),
            scopes: scopes.clone(),
            expires_at: SystemTime::now() + SESSION_TTL,
        };
        let mut sessions = self.sessions.lock().await;
        remove_expired(&mut sessions, |record| record.expires_at);
        sessions.insert(token.clone(), session);
        Ok(exchange_response(token, &scopes))
    }

    pub(crate) async fn session(&self, token: &str) -> Result<AuthSession, AuthError> {
        if !self.required() && token.is_empty() {
            return Ok(AuthSession {
                session_id: "development-session".to_string(),
                environment_id: self.environment_id.clone(),
                scopes: ADMIN_SCOPES
                    .iter()
                    .map(|scope| (*scope).to_string())
                    .collect(),
                expires_at_unix_ms: u64::MAX,
            });
        }

        let session = if let Some(repo) = self.repository.clone() {
            let token = token.to_string();
            tokio::task::spawn_blocking(move || repo.session(&token))
                .await
                .map_err(|_| AuthError::Storage)??
        } else {
            let mut sessions = self.sessions.lock().await;
            remove_expired(&mut sessions, |session| session.expires_at);
            sessions
                .get(token)
                .cloned()
                .ok_or(AuthError::Unauthorized)?
        };
        Ok(AuthSession {
            session_id: session.id,
            environment_id: self.environment_id.clone(),
            scopes: session.scopes,
            expires_at_unix_ms: unix_millis(session.expires_at),
        })
    }

    pub(crate) async fn require_scopes(
        &self,
        token: &str,
        required: &[&str],
    ) -> Result<AuthSession, AuthError> {
        let session = self.session(token).await?;
        if required
            .iter()
            .all(|scope| session.scopes.iter().any(|granted| granted == scope))
        {
            Ok(session)
        } else {
            Err(AuthError::Forbidden)
        }
    }

    #[cfg(test)]
    async fn revoke(
        &self,
        kind: auth_repository::CredentialKind,
        token: &str,
    ) -> Result<bool, AuthError> {
        let repo = self
            .repository
            .clone()
            .expect("revocation requires a durable store");
        let token = token.to_string();
        tokio::task::spawn_blocking(move || repo.revoke(kind, &token))
            .await
            .map_err(|_| AuthError::Storage)?
    }

    pub(crate) async fn issue_websocket_ticket(
        &self,
        session_token: &str,
    ) -> Result<WebSocketTicketResponse, AuthError> {
        self.session(session_token).await?;
        let ticket = random_token("ggw");
        let mut tickets = self.websocket_tickets.lock().await;
        remove_expired(&mut tickets, |record| record.expires_at);
        tickets.insert(
            ticket.clone(),
            TicketRecord {
                session_token: session_token.to_string(),
                expires_at: SystemTime::now() + WEBSOCKET_TICKET_TTL,
            },
        );
        Ok(WebSocketTicketResponse {
            ticket,
            expires_in: WEBSOCKET_TICKET_TTL.as_secs(),
        })
    }

    pub(crate) async fn consume_websocket_ticket(
        &self,
        ticket: Option<&str>,
    ) -> Result<AuthSession, AuthError> {
        if !self.required() && ticket.is_none() {
            return self.session("").await;
        }
        let ticket = ticket.ok_or(AuthError::Unauthorized)?;
        let record = {
            let mut tickets = self.websocket_tickets.lock().await;
            remove_expired(&mut tickets, |record| record.expires_at);
            tickets.remove(ticket).ok_or(AuthError::Unauthorized)?
        };
        if record.expires_at <= SystemTime::now() {
            return Err(AuthError::Unauthorized);
        }
        self.session(&record.session_token).await
    }

    pub(crate) async fn issue_pairing_credential(
        &self,
        session_token: &str,
    ) -> Result<PairingCredentialResponse, AuthError> {
        self.require_scopes(session_token, &[gitgui_protocol::SCOPE_ACCESS_WRITE])
            .await?;
        let credential = random_token("ggp");
        let scopes = CLIENT_SCOPES
            .iter()
            .map(|scope| (*scope).to_string())
            .collect::<Vec<_>>();
        if let Some(repo) = self.repository.clone() {
            let issued = credential.clone();
            let grant_scopes = scopes.clone();
            tokio::task::spawn_blocking(move || {
                repo.issue(&issued, &grant_scopes, SystemTime::now() + PAIRING_TTL)
            })
            .await
            .map_err(|_| AuthError::Storage)??;
        } else {
            let mut credentials = self.pairing_credentials.lock().await;
            remove_expired(&mut credentials, |grant| grant.expires_at);
            credentials.insert(
                credential.clone(),
                CredentialGrant {
                    scopes: scopes.clone(),
                    expires_at: SystemTime::now() + PAIRING_TTL,
                },
            );
        }
        Ok(PairingCredentialResponse {
            credential,
            expires_in: PAIRING_TTL.as_secs(),
            scopes,
        })
    }
}

fn exchange_response(token: String, scopes: &[String]) -> TokenExchangeResponse {
    TokenExchangeResponse {
        access_token: token,
        issued_token_type: "urn:ietf:params:oauth:token-type:access_token".to_string(),
        token_type: "Bearer".to_string(),
        expires_in: SESSION_TTL.as_secs(),
        scope: scopes.join(" "),
    }
}

fn requested_scopes(requested: Option<&str>, granted: &[String]) -> Result<Vec<String>, AuthError> {
    let mut scopes = Vec::new();
    for scope in requested.unwrap_or_default().split_ascii_whitespace() {
        if !granted.iter().any(|granted| granted == scope) {
            return Err(AuthError::InvalidScope);
        }
        if !scopes.iter().any(|known| known == scope) {
            scopes.push(scope.to_string());
        }
    }
    if scopes.is_empty() {
        return Ok(granted.to_vec());
    }
    Ok(scopes)
}

fn remove_expired<T>(values: &mut HashMap<String, T>, expires_at: impl Fn(&T) -> SystemTime) {
    let now = SystemTime::now();
    values.retain(|_, value| expires_at(value) > now);
}

pub(crate) fn unix_millis(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

fn random_token(prefix: &str) -> String {
    let mut bytes = [0_u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    let mut token = String::with_capacity(prefix.len() + 1 + bytes.len() * 2);
    token.push_str(prefix);
    token.push('_');
    for byte in bytes {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        token.push(HEX[(byte >> 4) as usize] as char);
        token.push(HEX[(byte & 15) as usize] as char);
    }
    token
}

fn constant_time_equal(expected: &[u8], supplied: &[u8]) -> bool {
    let mut difference = expected.len() ^ supplied.len();
    let length = expected.len().max(supplied.len());
    for index in 0..length {
        difference |= usize::from(
            expected.get(index).copied().unwrap_or(0) ^ supplied.get(index).copied().unwrap_or(0),
        );
    }
    difference == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn rejected_scope_preserves_the_grant_until_one_successful_exchange() {
        let store = AuthStore::new("dev".into(), Some("bootstrap".into()));
        let admin = store.exchange("bootstrap", Some(" \t ")).await.unwrap();
        assert_eq!(admin.scope, ADMIN_SCOPES.join(" "));
        let grant = store
            .issue_pairing_credential(&admin.access_token)
            .await
            .unwrap();
        assert!(matches!(
            store
                .exchange(&grant.credential, Some("repository:read access:write"))
                .await,
            Err(AuthError::InvalidScope)
        ));
        let client = store
            .exchange(&grant.credential, Some("repository:read\t repository:read"))
            .await
            .unwrap();
        assert_eq!(client.scope, "repository:read");
        assert_eq!(
            store.session(&client.access_token).await.unwrap().scopes,
            ["repository:read"]
        );
        assert!(matches!(
            store
                .exchange(&grant.credential, Some("access:write"))
                .await,
            Err(AuthError::Unauthorized)
        ));
    }

    #[tokio::test]
    async fn issuance_prunes_abandoned_ephemeral_credentials_without_redemption() {
        let store = AuthStore::new("dev".into(), Some("bootstrap".into()));
        let admin = store
            .exchange("bootstrap", None)
            .await
            .unwrap()
            .access_token;
        store.issue_pairing_credential(&admin).await.unwrap();
        store.issue_websocket_ticket(&admin).await.unwrap();
        for grant in store.pairing_credentials.lock().await.values_mut() {
            grant.expires_at = UNIX_EPOCH;
        }
        for ticket in store.websocket_tickets.lock().await.values_mut() {
            ticket.expires_at = UNIX_EPOCH;
        }
        for session in store.sessions.lock().await.values_mut() {
            session.expires_at = UNIX_EPOCH;
        }

        let fresh = store
            .exchange("bootstrap", None)
            .await
            .unwrap()
            .access_token;
        assert_eq!(store.sessions.lock().await.len(), 1);
        let grant = store.issue_pairing_credential(&fresh).await.unwrap();
        let ticket = store.issue_websocket_ticket(&fresh).await.unwrap();
        store.issue_pairing_credential(&fresh).await.unwrap();
        store.issue_websocket_ticket(&fresh).await.unwrap();
        assert_eq!(store.pairing_credentials.lock().await.len(), 2);
        assert_eq!(store.websocket_tickets.lock().await.len(), 2);
        store.exchange(&grant.credential, None).await.unwrap();
        store
            .consume_websocket_ticket(Some(&ticket.ticket))
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn pairing_and_websocket_tickets_are_single_use() {
        let store = AuthStore::new("environment".to_string(), Some("bootstrap".to_string()));
        let admin = store.exchange("bootstrap", None).await.unwrap();
        assert_eq!(
            admin.scope.split_whitespace().collect::<Vec<_>>(),
            ADMIN_SCOPES
        );
        let pairing = store
            .issue_pairing_credential(&admin.access_token)
            .await
            .unwrap();
        let client = store.exchange(&pairing.credential, None).await.unwrap();
        assert_eq!(
            client.scope.split_whitespace().collect::<Vec<_>>(),
            CLIENT_SCOPES
        );
        assert!(matches!(
            store
                .require_scopes(
                    &client.access_token,
                    &[gitgui_protocol::SCOPE_REPOSITORY_MANAGE]
                )
                .await,
            Err(AuthError::Forbidden)
        ));
        assert!(store.exchange(&pairing.credential, None).await.is_err());

        let ticket = store
            .issue_websocket_ticket(&client.access_token)
            .await
            .unwrap();
        assert!(
            store
                .consume_websocket_ticket(Some(&ticket.ticket))
                .await
                .is_ok()
        );
        assert!(
            store
                .consume_websocket_ticket(Some(&ticket.ticket))
                .await
                .is_err()
        );
    }
}

#[cfg(test)]
mod durable_tests {
    use super::*;
    use auth_repository::CredentialKind;

    fn identity(dir: &std::path::Path, id: &str) {
        std::fs::write(
            dir.join(crate::SERVER_ID_FILE),
            serde_json::to_vec(&crate::PersistedServerIdentity {
                schema_version: crate::PERSISTENCE_SCHEMA_VERSION,
                server_id: id.into(),
            })
            .unwrap(),
        )
        .unwrap();
    }
    fn assert_not_stored(dir: &std::path::Path, credentials: &[&str]) {
        let bytes = std::fs::read(dir.join("auth.sqlite3")).unwrap();
        for credential in credentials {
            assert!(!bytes
                .windows(credential.len())
                .any(|w| w == credential.as_bytes()));
        }
    }
    fn open(dir: &std::path::Path) -> AuthStore {
        AuthStore::open("environment".into(), Some("bootstrap".into()), dir).unwrap()
    }
    #[tokio::test]
    async fn running_store_rejects_removed_or_changed_metadata() {
        for mutation in [
            "DELETE FROM auth_meta",
            "UPDATE auth_meta SET environment='other'",
            "UPDATE auth_meta SET secret=x'01'",
        ] {
            let dir = tempfile::tempdir().unwrap();
            let store = open(dir.path());
            let token = store
                .exchange("bootstrap", None)
                .await
                .unwrap()
                .access_token;
            let db = rusqlite::Connection::open(dir.path().join("auth.sqlite3")).unwrap();
            db.execute(mutation, []).unwrap();
            assert!(matches!(
                store.session(&token).await,
                Err(AuthError::Storage)
            ));
            assert!(matches!(
                store.exchange("bootstrap", None).await,
                Err(AuthError::Storage)
            ));
            assert!(matches!(
                store.revoke(CredentialKind::Session, &token).await,
                Err(AuthError::Storage)
            ));
            assert!(matches!(
                store.revoke(CredentialKind::Grant, "grant").await,
                Err(AuthError::Storage)
            ));
        }
    }

    #[tokio::test]
    async fn missing_database_keeps_durable_authentication_required() {
        let dir = tempfile::tempdir().unwrap();
        drop(open(dir.path()));
        std::fs::remove_file(dir.path().join("auth.sqlite3")).unwrap();
        assert!(authentication_required(dir.path()).unwrap());
        assert!(matches!(
            AuthStore::open("environment".into(), None, dir.path()),
            Err(AuthError::Storage)
        ));
    }
    #[tokio::test]
    async fn incomplete_existing_authentication_store_is_never_reinitialized() {
        for mutation in [
            "truncate-database",
            "drop-metadata",
            "delete-metadata",
            "drop-grants",
            "drop-sessions",
            "remove-policy",
        ] {
            let dir = tempfile::tempdir().unwrap();
            let store = open(dir.path());
            if mutation != "delete-metadata" {
                store.exchange("bootstrap", None).await.unwrap();
            }
            drop(store);
            match mutation {
                "truncate-database" => std::fs::write(dir.path().join("auth.sqlite3"), []).unwrap(),
                "drop-metadata" | "delete-metadata" | "drop-grants" | "drop-sessions" => {
                    let db = rusqlite::Connection::open(dir.path().join("auth.sqlite3")).unwrap();
                    let statement = match mutation {
                        "drop-metadata" => "DROP TABLE auth_meta",
                        "delete-metadata" => "DELETE FROM auth_meta",
                        "drop-grants" => "DROP TABLE grants",
                        _ => "DROP TABLE sessions",
                    };
                    db.execute(statement, []).unwrap();
                }
                _ => std::fs::remove_file(dir.path().join("auth-required.json")).unwrap(),
            }
            assert!(authentication_required(dir.path()).unwrap());
            assert!(
                matches!(
                    AuthStore::open("environment".into(), None, dir.path()),
                    Err(AuthError::Storage)
                ),
                "{mutation}"
            );
            assert_eq!(
                dir.path().join("auth-required.json").exists(),
                mutation != "remove-policy"
            );
        }
    }
    #[tokio::test]
    async fn owner_grant_cross_store_restart_and_revoke() {
        let dir = tempfile::tempdir().unwrap();
        identity(dir.path(), "environment");
        let running = open(dir.path());
        let admin = running.exchange("bootstrap", None).await.unwrap();
        assert_not_stored(dir.path(), &["bootstrap", &admin.access_token]);
        let grant = AuthStore::issue_owner_pairing(dir.path(), "environment")
            .await
            .unwrap();
        assert_eq!(
            grant.scopes,
            vec!["repository:read", "repository:operate", "repository:manage"]
        );
        assert_not_stored(dir.path(), &[&grant.credential]);
        let token = running
            .exchange(&grant.credential, None)
            .await
            .unwrap()
            .access_token;
        assert_not_stored(dir.path(), &[&token]);
        assert!(matches!(
            running.exchange(&grant.credential, None).await,
            Err(AuthError::Unauthorized)
        ));
        drop(running);
        let restarted = open(dir.path());
        assert!(restarted.session(&token).await.is_ok());
        assert!(restarted
            .revoke(CredentialKind::Session, &token)
            .await
            .unwrap());
        assert!(matches!(
            restarted.session(&token).await,
            Err(AuthError::Unauthorized)
        ));
        assert_not_stored(dir.path(), &["bootstrap", &grant.credential, &token]);
    }
    #[tokio::test]
    async fn competing_exchange_and_invalid_scope() {
        let dir = tempfile::tempdir().unwrap();
        identity(dir.path(), "environment");
        let a = open(dir.path());
        let b = open(dir.path());
        let grant = AuthStore::issue_owner_pairing(dir.path(), "environment")
            .await
            .unwrap();
        assert!(matches!(
            a.exchange(&grant.credential, Some("access:write")).await,
            Err(AuthError::InvalidScope)
        ));
        let (one, two) = tokio::join!(
            a.exchange(&grant.credential, None),
            b.exchange(&grant.credential, None)
        );
        assert!(matches!(
            (one, two),
            (Ok(_), Err(AuthError::Unauthorized)) | (Err(AuthError::Unauthorized), Ok(_))
        ));
    }
    #[tokio::test]
    async fn managed_empty_store_is_not_anonymous_and_identity_is_checked() {
        let dir = tempfile::tempdir().unwrap();
        let store = AuthStore::open("environment".into(), None, dir.path()).unwrap();
        assert!(store.required());
        assert!(store.session("").await.is_err());
        identity(dir.path(), "other");
        assert!(matches!(
            AuthStore::issue_owner_pairing(dir.path(), "environment").await,
            Err(AuthError::IdentityMismatch)
        ));
        assert!(!AuthStore::new("dev".into(), None).required());
    }

    #[tokio::test]
    async fn owner_pairing_requires_an_existing_bounded_server_identity() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(crate::SERVER_ID_FILE);
        let expected = "gitgui-42-123";
        assert!(read_existing_identity(dir.path()).unwrap().is_none());
        assert!(matches!(
            AuthStore::issue_owner_pairing(dir.path(), expected).await,
            Err(AuthError::Storage)
        ));
        assert!(!path.exists());
        for invalid in [
            r#"{"schemaVersion":1,"serverId":"gitgui-42-123"}"#,
            r#"{"schema_version":2,"server_id":"gitgui-42-123"}"#,
            r#"{"schema_version":1,"server_id":""}"#,
        ] {
            std::fs::write(&path, invalid).unwrap();
            assert!(read_existing_identity(dir.path()).is_err());
            assert!(matches!(
                AuthStore::issue_owner_pairing(dir.path(), expected).await,
                Err(AuthError::IdentityMismatch)
            ));
        }
        let mut oversized = br#"{"schema_version":1,"server_id":"gitgui-42-123"}"#.to_vec();
        oversized.resize(4097, b' ');
        for unreadable in [b"{bad}".to_vec(), oversized] {
            std::fs::write(&path, unreadable).unwrap();
            assert!(matches!(
                AuthStore::issue_owner_pairing(dir.path(), expected).await,
                Err(AuthError::Storage)
            ));
        }
        assert!(!authentication_required(dir.path()).unwrap());
        identity(dir.path(), expected);
        AuthStore::issue_owner_pairing(dir.path(), expected)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn successful_writes_prune_expired_rows_across_restarts() {
        let dir = tempfile::tempdir().unwrap();
        let store = open(dir.path());
        let admin = store.exchange("bootstrap", None).await.unwrap();
        store
            .issue_pairing_credential(&admin.access_token)
            .await
            .unwrap();
        drop(store);
        let db = rusqlite::Connection::open(dir.path().join("auth.sqlite3")).unwrap();
        db.execute_batch("UPDATE grants SET expires=0; UPDATE sessions SET expires=0;")
            .unwrap();
        let counts = || {
            db.query_row(
                "SELECT (SELECT count(*) FROM grants), (SELECT count(*) FROM sessions)",
                [],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
            )
            .unwrap()
        };
        let restarted = open(dir.path());
        assert!(matches!(
            restarted.exchange("unknown", None).await,
            Err(AuthError::Unauthorized)
        ));
        assert_eq!(counts(), (1, 1));
        let fresh = restarted.exchange("bootstrap", None).await.unwrap();
        assert_eq!(counts(), (0, 1));
        restarted
            .issue_pairing_credential(&fresh.access_token)
            .await
            .unwrap();
        db.execute("UPDATE grants SET expires=0", []).unwrap();
        let grant = restarted
            .issue_pairing_credential(&fresh.access_token)
            .await
            .unwrap();
        assert_eq!(counts(), (1, 1));
        restarted.exchange("bootstrap", None).await.unwrap();
        assert_eq!(counts(), (1, 2));
        restarted.exchange(&grant.credential, None).await.unwrap();
        assert_eq!(counts(), (0, 3));
        restarted.session(&fresh.access_token).await.unwrap();
    }

    #[tokio::test]
    async fn expiry_and_corruption_fail_closed() {
        let dir = tempfile::tempdir().unwrap();
        let store = open(dir.path());
        let repo = store.repository.as_ref().unwrap();
        repo.issue(
            "expired",
            &["repository:read".into()],
            SystemTime::now() - Duration::from_secs(1),
        )
        .unwrap();
        assert!(matches!(
            store.exchange("expired", None).await,
            Err(AuthError::Unauthorized)
        ));
        repo.issue(
            "revoked",
            &["repository:read".into()],
            SystemTime::now() + Duration::from_secs(60),
        )
        .unwrap();
        assert!(store
            .revoke(CredentialKind::Grant, "revoked")
            .await
            .unwrap());
        assert!(matches!(
            store.exchange("revoked", None).await,
            Err(AuthError::Unauthorized)
        ));
        let expired_session = SessionRecord {
            id: "expired".into(),
            scopes: vec![],
            expires_at: SystemTime::now() - Duration::from_secs(1),
        };
        repo.exchange(
            None,
            Some(vec![]),
            None,
            "expired-session",
            &expired_session,
        )
        .unwrap();
        assert!(matches!(
            store.session("expired-session").await,
            Err(AuthError::Unauthorized)
        ));
        let conn = rusqlite::Connection::open(dir.path().join("auth.sqlite3")).unwrap();
        conn.execute("UPDATE auth_meta SET secret=x'01'", [])
            .unwrap();
        drop(conn);
        drop(store);
        assert!(matches!(
            AuthStore::open("environment".into(), None, dir.path()),
            Err(AuthError::Storage)
        ));
        let corrupt = tempfile::tempdir().unwrap();
        drop(open(corrupt.path()));
        std::fs::write(corrupt.path().join("auth.sqlite3"), b"not a database").unwrap();
        assert!(matches!(
            AuthStore::open("environment".into(), None, corrupt.path()),
            Err(AuthError::Storage)
        ));
    }
}
