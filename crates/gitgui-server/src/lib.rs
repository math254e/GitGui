//! Standalone GitGui HTTP/WebSocket host.
//!
//! The server owns the repository catalog for the machine on which it runs.
//! Clients use server-issued IDs for repository-scoped reads. Summaries and
//! snapshots also include paths for display.

mod auth;
mod environment_label;
mod integration;
pub mod local_control;
mod repository_metadata;
mod rpc_queue;
#[cfg(test)]
mod rpc_tests;
pub mod ssh_host;
mod stash;
mod stash_preparation;
mod watching;

use auth::{AuthError, AuthStore};
use axum::{
    Form, Json, Router,
    extract::{Query, State, ws::Message, ws::WebSocket, ws::WebSocketUpgrade},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Redirect, Response},
    routing::{get, post},
};
use futures_util::{FutureExt, SinkExt, StreamExt};
use gitgui_core::git::{
    cache::{
        CommitFileDiffKey, CommitFileDiffLookup, CommitFilesKey, InFlightCommitFileDiff,
        SharedCommitFilesCache,
    },
    command::GitError,
    hunk_cache::SharedHunkReviewCache,
    operations::{
        commit as run_commit, create_branch as run_create_branch, create_tag as run_create_tag,
        delete_tag as run_delete_tag, fetch as run_fetch, init_repository as run_init_repository,
        list_local_branches, pull as run_pull, push as run_push, stage as run_stage,
        stash_pop as run_stash_pop, stash_push as run_stash_push,
        switch_branch as run_switch_branch, unstage as run_unstage,
    },
    repository::{
        ChangedFile as CoreChangedFile, CommitFile as CoreCommitFile,
        CommitFileDiff as CoreCommitFileDiff, CommitGraph as CoreCommitGraph,
        RepositoryGraph as CoreRepositoryGraph, RepositorySnapshot as CoreRepositorySnapshot,
        RepositoryStatus as CoreRepositoryStatus,
        load_commit_file_diff as load_core_commit_file_diff,
        load_commit_files_from_root as load_core_commit_files,
        load_commit_working_tree_file_diff as load_core_commit_working_tree_file_diff,
        load_commit_working_tree_files as load_core_commit_working_tree_files,
        load_repository_for_display as load_core_repository,
        load_repository_graph as load_core_repository_graph, load_repository_status_from_root,
        load_working_tree_file_diff as load_core_working_tree_file_diff, resolve_repository,
    },
};
use gitgui_protocol::{
    AdvertisedEndpoint, AuthSession, CAPABILITY_GIT_AMEND, CAPABILITY_GIT_BRANCH_CREATE,
    CAPABILITY_GIT_BRANCH_DELETE, CAPABILITY_GIT_BRANCH_LIST, CAPABILITY_GIT_BRANCH_RENAME,
    CAPABILITY_GIT_BRANCH_SWITCH, CAPABILITY_GIT_COMMIT, CAPABILITY_GIT_COMMIT_FILE_DIFF,
    CAPABILITY_GIT_COMMIT_FILES, CAPABILITY_GIT_COMMIT_WORKING_TREE_FILE_DIFF,
    CAPABILITY_GIT_COMMIT_WORKING_TREE_FILES, CAPABILITY_GIT_DISCARD, CAPABILITY_GIT_FETCH,
    CAPABILITY_GIT_HUNKS, CAPABILITY_GIT_PREFETCH_COMMIT_DIFFS,
    CAPABILITY_GIT_PREFETCH_COMMIT_FILES, CAPABILITY_GIT_PULL, CAPABILITY_GIT_PUSH,
    CAPABILITY_GIT_STAGE, CAPABILITY_GIT_STASH_POP, CAPABILITY_GIT_STASH_PUSH,
    CAPABILITY_GIT_STATUS, CAPABILITY_GIT_TAG_CREATE, CAPABILITY_GIT_TAG_DELETE,
    CAPABILITY_GIT_UNSTAGE, CAPABILITY_GIT_WORKING_TREE_FILE_DIFF, CAPABILITY_REPOSITORIES_CREATE,
    CAPABILITY_REPOSITORIES_GET_GRAPH, CAPABILITY_REPOSITORIES_GET_SNAPSHOT,
    CAPABILITY_REPOSITORIES_LIST, CAPABILITY_REPOSITORIES_OPEN, CAPABILITY_REPOSITORIES_REFRESH,
    CAPABILITY_REPOSITORIES_REMOVE, CAPABILITY_SERVER_INFO, CAPABILITY_SERVER_STATUS,
    ChangedFile as ProtocolChangedFile, CommitFile as ProtocolCommitFile,
    CommitFileDiff as ProtocolCommitFileDiff, CommitFilesParams, CommitFilesResult,
    CommitGraph as ProtocolCommitGraph, CommitInfo as ProtocolCommitInfo,
    CommitRef as ProtocolCommitRef, CommitRefType as ProtocolCommitRefType,
    CommitWorkingTreeFileDiffParams, CommitWorkingTreeFilesParams, EnvironmentAuthPolicy,
    EnvironmentDescriptor, FileDiffResult, GitAmendParams, GitApplyHunksParams, GitBranch,
    GitBranchCreateParams, GitBranchCreateResult, GitBranchListParams, GitBranchListResult,
    GitBranchSwitchParams, GitBranchSwitchResult, GitCommitParams, GitCommitResult,
    GitDiscardParams, GitFetchResult, GitHunkPreviewParams, GitPathsParams, GitPullResult,
    GitPushResult, GitRepositoryParams, GitStageResult, GitStashPopParams, GitStashPopResult,
    GitStashPushParams, GitStashPushResult, GitStatusParams, GitStatusResult, GitTagCreateParams,
    GitTagCreateResult, GitTagDeleteParams, GitTagDeleteResult, GitUnstageResult,
    GraphCommit as ProtocolGraphCommit, GraphEdge as ProtocolGraphEdge,
    GraphEdgeType as ProtocolGraphEdgeType, MAX_GRAPH_TARGETS, MAX_PREFETCH_COMMIT_DIFF_TARGETS,
    MAX_PREFETCH_COMMIT_HASHES, METHOD_GIT_AMEND, METHOD_GIT_AMEND_INFO, METHOD_GIT_APPLY_HUNKS,
    METHOD_GIT_BRANCH_CREATE, METHOD_GIT_BRANCH_DELETE, METHOD_GIT_BRANCH_LIST,
    METHOD_GIT_BRANCH_RENAME, METHOD_GIT_BRANCH_RESTORE, METHOD_GIT_BRANCH_SWITCH, METHOD_GIT_COMMIT,
    METHOD_GIT_COMMIT_FILE_DIFF, METHOD_GIT_COMMIT_FILES, METHOD_GIT_DISCARD,
    METHOD_GIT_DISCARD_PREVIEW, METHOD_GIT_FETCH, METHOD_GIT_HUNK_PREVIEW,
    METHOD_GIT_PREFETCH_COMMIT_DIFFS, METHOD_GIT_PREFETCH_COMMIT_FILES, METHOD_GIT_PULL,
    METHOD_GIT_PUSH, METHOD_GIT_STAGE, METHOD_GIT_STASH_POP, METHOD_GIT_STASH_PUSH,
    METHOD_GIT_STATUS, METHOD_GIT_TAG_CREATE, METHOD_GIT_TAG_DELETE, METHOD_GIT_UNSTAGE,
    METHOD_GIT_WORKING_TREE_FILE_DIFF, METHOD_GIT_WORKTREE_REMOVE, METHOD_REPOSITORIES_CREATE,
    METHOD_REPOSITORIES_GET_GRAPH, METHOD_REPOSITORIES_GET_SNAPSHOT, METHOD_REPOSITORIES_LIST,
    METHOD_REPOSITORIES_OPEN, METHOD_REPOSITORIES_REFRESH, METHOD_REPOSITORIES_REMOVE,
    METHOD_SERVER_GET_INFO, METHOD_SERVER_GET_STATUS, PROTOCOL_VERSION, PrefetchCommitDiffsParams,
    PrefetchCommitDiffsResult, PrefetchCommitFilesParams, PrefetchCommitFilesResult, ProtocolError,
    ProtocolErrorMessage, RepositoriesCreateParams, RepositoriesCreateResult,
    RepositoriesListResult, RepositoriesOpenParams, RepositoriesOpenResult,
    RepositoriesRefreshParams, RepositoriesRefreshResult, RepositoriesRemoveParams,
    RepositoriesRemoveResult, RepositoryGraphParams, RepositoryGraphResult,
    RepositoryInfo as ProtocolRepositoryInfo, RepositoryRefreshItem, RepositorySnapshot,
    RepositorySnapshotParams, RepositorySnapshotResult,
    RepositoryStatus as ProtocolRepositoryStatus, RepositorySummary, RequestEnvelope,
    ResponseEnvelope, SCOPE_REPOSITORY_MANAGE, SCOPE_REPOSITORY_OPERATE, SCOPE_REPOSITORY_READ,
    ServerInfo, ServerLifecycle, ServerReadiness, ServerStatus, StashInfo as ProtocolStashInfo,
    WelcomeMessage, WorktreeInfo as ProtocolWorktreeInfo, error_codes,
};
use gitgui_protocol::{
    CAPABILITY_GIT_TAG_APPLY_FETCH, CAPABILITY_GIT_TAG_CHECKOUT, CAPABILITY_GIT_TAG_DETAILS,
    CAPABILITY_GIT_TAG_PUSH, GitTagApplyFetchParams, GitTagDetails, GitTagFetchConflict,
    GitTagMutationResult, GitTagTargetParams, METHOD_GIT_TAG_APPLY_FETCH, METHOD_GIT_TAG_CHECKOUT,
    METHOD_GIT_TAG_DETAILS, METHOD_GIT_TAG_PUSH,
};
use gitgui_protocol::{
    METHOD_GIT_STASH_APPLY, METHOD_GIT_STASH_BRANCH, METHOD_GIT_STASH_DROP,
    METHOD_GIT_STASH_FILE_DIFF, METHOD_GIT_STASH_FILES, METHOD_GIT_STASH_POP_TARGET,
    METHOD_GIT_STASH_PUSH_SELECTED,
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    env,
    error::Error,
    fmt::{self, Display, Formatter},
    fs::{self, OpenOptions},
    future::Future,
    io::{self, Write},
    net::{IpAddr, SocketAddr},
    path::{Component, Path, PathBuf},
    sync::Arc,
    time::{Duration, SystemTime},
};
use tokio::{
    net::TcpListener,
    sync::{Mutex, RwLock, broadcast, oneshot},
    task::{JoinHandle, JoinSet, spawn_blocking},
};
use tower_http::{
    cors::{AllowOrigin, CorsLayer},
    services::{ServeDir, ServeFile},
};
use tracing::{info, warn};

/// Environment variable for the bind IP address.
pub const BIND_ENV: &str = "GITGUI_SERVER_BIND";
/// Environment variable for the bind port.
pub const PORT_ENV: &str = "GITGUI_SERVER_PORT";
/// Environment variable for the optional persistent server data directory.
pub const DATA_DIR_ENV: &str = "GITGUI_SERVER_DATA_DIR";
/// Environment variable containing the local bootstrap/session token.
pub const BOOTSTRAP_TOKEN_ENV: &str = "GITGUI_SERVER_BOOTSTRAP_TOKEN";
/// When set to `1`, the binary reads the bootstrap credential from one line on stdin.
pub const BOOTSTRAP_STDIN_ENV: &str = "GITGUI_SERVER_BOOTSTRAP_STDIN";
/// Environment variable replacing the default exact browser-origin allowlist.
pub const ALLOWED_ORIGINS_ENV: &str = "GITGUI_SERVER_ALLOWED_ORIGINS";
/// Environment variable containing additional exact browser origins.
pub const ADDITIONAL_ORIGINS_ENV: &str = "GITGUI_SERVER_ADDITIONAL_ORIGINS";
/// Environment variable pointing at the Vite development client.
pub const DEV_URL_ENV: &str = "GITGUI_SERVER_DEV_URL";
/// Environment variable pointing at the compiled SvelteKit web application.
pub const WEB_DIR_ENV: &str = "GITGUI_SERVER_WEB_DIR";

/// Query parameter used for short-lived single-use WebSocket tickets.
pub const WEBSOCKET_TICKET_QUERY_KEY: &str = "wsTicket";
/// Exact browser origins accepted by Electron and local web development.
pub const DEFAULT_ALLOWED_ORIGINS: &[&str] = &[
    "http://localhost:1420",
    "http://127.0.0.1:1420",
    "gitgui://app",
];

/// Default bind IP.
pub const DEFAULT_BIND_IP: &str = "127.0.0.1";
/// Port `0` asks the operating system for an available ephemeral port.
pub const DEFAULT_PORT: u16 = 0;
/// Persistent-file schema version owned by this server implementation.
pub const PERSISTENCE_SCHEMA_VERSION: u32 = 1;
const SERVER_ID_FILE: &str = "server.json";
const REPOSITORY_CATALOG_FILE: &str = "repositories.json";
/// Hints can contain many targets; only this bounded prefix is warmed.
const PREFETCH_BATCH_SIZE: usize = 1;

/// Prefix for the machine-readable line emitted by the standalone binary
/// after its listener binds.
pub const SERVER_READY_LINE_PREFIX: &str = "GITGUI_SERVER_READY=";

/// Server configuration used by both the binary and Electron management.
#[derive(Clone)]
pub struct ServerConfig {
    /// Requested bind address. Port `0` is allowed and becomes an ephemeral port.
    pub bind_addr: SocketAddr,
    /// Process identity advertised to clients. A configured data directory
    /// replaces this with the persisted host identity during startup.
    pub server_id: String,
    /// Package version advertised to clients.
    pub server_version: String,
    /// Requested capabilities. Startup filters these to implemented methods.
    pub capabilities: Vec<String>,
    /// Repository paths explicitly configured for this host.
    pub repository_paths: Vec<String>,
    /// Optional persistent server data directory.
    pub data_dir: Option<PathBuf>,
    /// Optional bootstrap/session token required before a WebSocket upgrade.
    pub bootstrap_token: Option<String>,
    /// Exact browser origins accepted before a WebSocket upgrade.
    pub allowed_origins: Vec<String>,
    /// Optional directory containing the compiled SvelteKit app.
    pub web_dir: Option<PathBuf>,
    /// Optional Vite development client URL used by the local browser entrypoint.
    pub dev_url: Option<String>,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            bind_addr: SocketAddr::new(
                DEFAULT_BIND_IP
                    .parse()
                    .expect("the default bind IP is a valid IPv4 address"),
                DEFAULT_PORT,
            ),
            server_id: generate_environment_id(),
            server_version: env!("CARGO_PKG_VERSION").to_string(),
            capabilities: implemented_capabilities(),
            repository_paths: Vec::new(),
            data_dir: None,
            bootstrap_token: None,
            allowed_origins: DEFAULT_ALLOWED_ORIGINS
                .iter()
                .map(|origin| (*origin).to_string())
                .collect(),
            web_dir: None,
            dev_url: None,
        }
    }
}

impl fmt::Debug for ServerConfig {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ServerConfig")
            .field("bind_addr", &self.bind_addr)
            .field("server_id", &self.server_id)
            .field("server_version", &self.server_version)
            .field("capabilities", &self.capabilities)
            .field("repository_paths", &self.repository_paths)
            .field("data_dir", &self.data_dir)
            .field(
                "bootstrap_token",
                &self.bootstrap_token.as_ref().map(|_| "[configured]"),
            )
            .field("allowed_origins", &self.allowed_origins)
            .field("web_dir", &self.web_dir)
            .field("dev_url", &self.dev_url)
            .finish()
    }
}

impl ServerConfig {
    /// Parses CLI flags and environment variables without requiring a CLI crate.
    /// CLI values override environment values.
    pub fn from_env_and_args<I, S>(args: I) -> Result<Self, ConfigError>
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        let mut config = Self::default();
        // A CLI-started server is a durable environment by default. Library
        // callers retain the explicit `None` default so tests and embedders do
        // not unexpectedly write into the user's profile.
        config.data_dir = default_server_data_dir();
        if let Ok(bind) = env::var(BIND_ENV) {
            config.bind_addr.set_ip(parse_ip(&bind)?);
        }
        if let Ok(port) = env::var(PORT_ENV) {
            config.bind_addr.set_port(parse_port(&port)?);
        }
        if let Ok(data_dir) = env::var(DATA_DIR_ENV) {
            config.data_dir = Some(parse_data_dir(&data_dir)?);
        }
        if let Ok(token) = env::var(BOOTSTRAP_TOKEN_ENV) {
            if !token.is_empty() {
                config.bootstrap_token = Some(token);
            }
        }
        if let Ok(origins) = env::var(ALLOWED_ORIGINS_ENV) {
            config.allowed_origins = parse_origin_list(&origins)?;
        }
        if let Ok(origins) = env::var(ADDITIONAL_ORIGINS_ENV) {
            append_origin_list(&mut config.allowed_origins, &origins)?;
        }
        if let Ok(dev_url) = env::var(DEV_URL_ENV) {
            config.dev_url = Some(parse_dev_url(&dev_url)?);
        }
        if let Ok(web_dir) = env::var(WEB_DIR_ENV) {
            config.web_dir = Some(parse_web_dir(&web_dir)?);
        }

        let mut args = args.into_iter().map(Into::into).skip(1);
        while let Some(argument) = args.next() {
            let mut value = || {
                args.next().ok_or_else(|| ConfigError::MissingValue {
                    flag: argument.clone(),
                })
            };
            match argument.as_str() {
                "--bind" | "--bind-addr" => config.bind_addr.set_ip(parse_ip(&value()?)?),
                "--port" => config.bind_addr.set_port(parse_port(&value()?)?),
                "--data-dir" => config.data_dir = Some(parse_data_dir(&value()?)?),
                "--ephemeral" => config.data_dir = None,
                "--repository" | "--repo" => config.repository_paths.push(value()?),
                "--web-dir" => config.web_dir = Some(parse_web_dir(&value()?)?),
                "--help" | "-h" => return Err(ConfigError::HelpRequested),
                "--version" | "-V" => return Err(ConfigError::VersionRequested),
                unknown => return Err(ConfigError::UnknownArgument(unknown.to_string())),
            }
        }

        Ok(config)
    }
}

/// Configuration parsing failures surfaced by the standalone binary.
#[derive(Debug)]
pub enum ConfigError {
    MissingValue { flag: String },
    InvalidBind { value: String },
    InvalidPort { value: String },
    InvalidDataDir { value: String },
    InvalidOrigin { value: String },
    InvalidWebDir { value: String },
    InvalidDevUrl { value: String },
    UnknownArgument(String),
    HelpRequested,
    VersionRequested,
}

impl Display for ConfigError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingValue { flag } => write!(formatter, "missing value for {flag}"),
            Self::InvalidBind { value } => write!(formatter, "invalid bind IP address: {value}"),
            Self::InvalidPort { value } => write!(formatter, "invalid port: {value}"),
            Self::InvalidDataDir { value } => write!(formatter, "invalid data directory: {value}"),
            Self::InvalidOrigin { value } => write!(formatter, "invalid allowed origin: {value}"),
            Self::InvalidWebDir { value } => write!(formatter, "invalid web directory: {value}"),
            Self::InvalidDevUrl { value } => write!(formatter, "invalid development URL: {value}"),
            Self::UnknownArgument(argument) => write!(formatter, "unknown argument: {argument}"),
            Self::HelpRequested => formatter.write_str("help requested"),
            Self::VersionRequested => formatter.write_str("version requested"),
        }
    }
}

impl Error for ConfigError {}

/// Errors returned while starting or managing the server.
#[derive(Debug)]
pub enum ServerError {
    Configuration(String),
    Io(std::io::Error),
    Join(tokio::task::JoinError),
}

impl From<std::io::Error> for ServerError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error)
    }
}

impl Display for ServerError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> fmt::Result {
        match self {
            Self::Configuration(message) => {
                write!(formatter, "server configuration error: {message}")
            }
            Self::Io(error) => write!(formatter, "server I/O error: {error}"),
            Self::Join(error) => write!(formatter, "server task error: {error}"),
        }
    }
}

impl Error for ServerError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Configuration(_) => None,
            Self::Io(error) => Some(error),
            Self::Join(error) => Some(error),
        }
    }
}

/// A running server started through [`start`].
pub struct ServerHandle {
    local_addr: SocketAddr,
    shutdown: oneshot::Sender<()>,
    task: JoinHandle<Result<(), std::io::Error>>,
    #[cfg(test)]
    state: Arc<ServerState>,
}

impl ServerHandle {
    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    pub async fn shutdown(self) -> Result<(), ServerError> {
        let _ = self.shutdown.send(());
        self.task
            .await
            .map_err(ServerError::Join)?
            .map_err(ServerError::Io)
    }
}

/// Starts a server in a background Tokio task and returns its actual bound address.
pub async fn start(config: ServerConfig) -> Result<ServerHandle, ServerError> {
    let (shutdown, shutdown_rx) = oneshot::channel();
    let (local_addr, state, serve) = bind_server(config, None, None, async move {
        // Dropping the handle also requests a graceful shutdown.
        let _ = shutdown_rx.await;
    })
    .await?;
    let task = tokio::spawn(serve);
    log_bind_address(local_addr, &state.auth);
    Ok(ServerHandle {
        local_addr,
        shutdown,
        task,
        #[cfg(test)]
        state,
    })
}

/// Runs a foreground server until Ctrl-C or a termination signal is received.
pub async fn run(config: ServerConfig) -> Result<(), ServerError> {
    run_internal(config, None, None).await
}

/// Desktop-owned inherited pipe only; never exposed through HTTP or Git RPC.
pub async fn run_with_control(
    config: ServerConfig,
    control: tokio::sync::mpsc::Receiver<local_control::Input>,
) -> Result<(), ServerError> {
    run_internal(config, Some(control), None).await
}

async fn run_internal(
    config: ServerConfig,
    control: Option<tokio::sync::mpsc::Receiver<local_control::Input>>,
    managed_instance: Option<String>,
) -> Result<(), ServerError> {
    let (local_addr, state, serve) =
        bind_server(config, control, managed_instance, shutdown_signal()).await?;
    log_bind_address(local_addr, &state.auth);
    emit_ready_line(local_addr);
    serve.await.map_err(ServerError::Io)
}

async fn bind_server(
    mut config: ServerConfig,
    control: Option<tokio::sync::mpsc::Receiver<local_control::Input>>,
    managed_instance: Option<String>,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> Result<
    (
        SocketAddr,
        Arc<ServerState>,
        impl Future<Output = io::Result<()>>,
    ),
    ServerError,
> {
    validate_bind_security(&config).map_err(ServerError::Configuration)?;
    #[cfg(target_os = "linux")]
    let host = ssh_host::HostGuard::begin(&config, managed_instance.as_deref())?.map(Arc::new);
    let startup = prepare_startup(&config)
        .await
        .map_err(ServerError::Configuration)?;
    config.server_id = startup.server_id;
    let web_dir = resolve_web_dir(&config).map_err(ServerError::Configuration)?;

    let listener = TcpListener::bind(config.bind_addr).await?;
    let local_addr = listener.local_addr()?;
    let state = initialize_state(
        &config,
        local_addr,
        startup.repositories,
        managed_instance.is_some(),
    )
    .await?;
    #[cfg(target_os = "linux")]
    if let Some(host) = &host {
        host.ready(&state)?;
    }
    let watcher = tokio::spawn(watching::run(Arc::downgrade(&state)));
    let stash_worker = tokio::spawn(stash_preparation::run(Arc::downgrade(&state)));
    let router = router(state.clone(), web_dir);

    let shutdown_state = state.clone();
    #[cfg(target_os = "linux")]
    let shutdown_host = host.clone();
    let server = axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            let state = shutdown_state;
            tokio::select! {
                _ = shutdown => {},
                _ = async {
                    #[cfg(target_os = "linux")]
                    if let Some(host) = &shutdown_host { host.run(&state).await; return; }
                    std::future::pending::<()>().await;
                } => {},
                _ = async {
                    match control {
                        Some(input) => local_control::run(&state, input, std::io::stdout(), Duration::from_secs(30)).await,
                        None => std::future::pending().await,
                    }
                } => {},
            }
            // Axum may wake the server before dropping its signal task.
            #[cfg(target_os = "linux")]
            drop(shutdown_host);
            state.set_lifecycle(ServerLifecycle::Stopping).await;
        });
    let handle_state = state.clone();
    let serve = async move {
        let result = server.await;
        finish_shutdown(&state, watcher, stash_worker).await;
        #[cfg(target_os = "linux")]
        drop(host);
        result
    };
    Ok((local_addr, handle_state, serve))
}

async fn initialize_state(
    config: &ServerConfig,
    local_addr: SocketAddr,
    repositories: Vec<ConfiguredRepository>,
    managed_auth: bool,
) -> Result<Arc<ServerState>, ServerError> {
    let mut state = ServerState::new(config, local_addr, repositories);
    if let Some(data_dir) = config.data_dir.clone() {
        let required = managed_auth
            || config.bootstrap_token.is_some()
            || auth::authentication_required(&data_dir).map_err(|_| {
                ServerError::Configuration(
                    "Could not read persistent environment authentication policy".into(),
                )
            })?;
        if !required {
            return Ok(Arc::new(state));
        }
        let environment_id = config.server_id.clone();
        let bootstrap = config.bootstrap_token.clone();
        state.auth = spawn_blocking(move || AuthStore::open(environment_id, bootstrap, &data_dir))
            .await
            .map_err(ServerError::Join)?
            .map_err(|_| {
                ServerError::Configuration(
                    "Could not open persistent environment authentication".into(),
                )
            })?;
    }
    Ok(Arc::new(state))
}

// Do not abort tasks awaiting spawn_blocking: that only loses ownership of the
// Git process. Workers exit cooperatively and detached dispatches retain permits.
async fn finish_shutdown(
    state: &ServerState,
    watcher: JoinHandle<()>,
    stash_worker: JoinHandle<()>,
) {
    state.set_lifecycle(ServerLifecycle::Stopping).await;
    let _ = tokio::join!(watcher, stash_worker);
    state.work.drained().await;
    state.sockets.drained().await;
    state.set_lifecycle(ServerLifecycle::Stopped).await;
}

fn router(state: Arc<ServerState>, web_dir: Option<PathBuf>) -> Router {
    let dev_url = state.dev_url.clone();
    let server_address = state.info.bind_address.clone();
    let cors = cors_layer(&state.allowed_origins);
    let router = Router::new()
        .route(
            "/.well-known/gitgui/environment",
            get(environment_descriptor),
        )
        .route("/health", get(health))
        .route("/ready", get(ready))
        .route("/info", get(info))
        .route("/oauth/token", post(exchange_token))
        .route("/api/auth/session", get(auth_session))
        .route("/api/auth/websocket-ticket", post(issue_websocket_ticket))
        .route("/api/auth/pairing", post(issue_pairing_credential))
        .route("/ws", get(websocket))
        .layer(cors)
        .with_state(state);

    if let Some(dev_url) = dev_url {
        let redirect_url = build_dev_redirect_url(&dev_url, &server_address);
        return router.route(
            "/",
            get(move || async move { Redirect::temporary(&redirect_url) }),
        );
    }

    let Some(web_dir) = web_dir else {
        return router;
    };

    let index_file = web_dir.join("index.html");
    info!(web_dir = %web_dir.display(), "GitGui web application enabled");
    router.fallback_service(
        ServeDir::new(web_dir)
            .append_index_html_on_directories(true)
            .fallback(ServeFile::new(index_file)),
    )
}

fn build_dev_redirect_url(dev_url: &str, server_address: &str) -> String {
    let separator = if dev_url.ends_with('?') || dev_url.ends_with('&') {
        ""
    } else if dev_url.contains('?') {
        "&"
    } else {
        "?"
    };
    format!("{dev_url}{separator}server=http://{server_address}")
}

fn cors_layer(allowed_origins: &[String]) -> CorsLayer {
    let origins = allowed_origins
        .iter()
        .filter_map(|origin| HeaderValue::from_str(origin).ok())
        .collect::<Vec<_>>();
    CorsLayer::new()
        .allow_origin(AllowOrigin::list(origins))
        .allow_methods([Method::GET, Method::POST])
        // Effect's HTTP client propagates both trace formats by default, as in
        // T3 Code. Renderers preflight even descriptor requests with these headers.
        .allow_headers([
            header::AUTHORIZATION,
            header::CONTENT_TYPE,
            header::HeaderName::from_static("b3"),
            header::HeaderName::from_static("traceparent"),
        ])
}

fn bearer_token(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    value
        .strip_prefix("Bearer ")
        .filter(|token| !token.is_empty())
}

fn auth_error_response(error: AuthError) -> Response {
    let (status, code, message) = match error {
        AuthError::Unauthorized => (
            StatusCode::UNAUTHORIZED,
            error_codes::UNAUTHORIZED,
            "A valid GitGui session is required",
        ),
        AuthError::Forbidden => (
            StatusCode::FORBIDDEN,
            error_codes::FORBIDDEN,
            "The current GitGui session lacks the required scope",
        ),
        AuthError::InvalidScope => (
            StatusCode::BAD_REQUEST,
            "invalid_scope",
            "The requested scope is not granted by this credential",
        ),
        AuthError::Storage => (
            StatusCode::SERVICE_UNAVAILABLE,
            "auth_storage_unavailable",
            "Environment authentication storage is unavailable",
        ),
        AuthError::IdentityMismatch => (
            StatusCode::CONFLICT,
            "environment_identity_mismatch",
            "Authentication storage belongs to another environment",
        ),
    };
    (status, Json(json!({ "error": code, "message": message }))).into_response()
}

#[derive(Serialize)]
struct HealthResponse {
    status: &'static str,
}

async fn health() -> Json<HealthResponse> {
    Json(HealthResponse { status: "ok" })
}

async fn ready(State(state): State<Arc<ServerState>>) -> Json<ServerReadiness> {
    Json(state.readiness().await)
}

async fn info(State(state): State<Arc<ServerState>>) -> Json<ServerInfo> {
    Json(state.info.clone())
}

async fn environment_descriptor(
    State(state): State<Arc<ServerState>>,
) -> Json<EnvironmentDescriptor> {
    Json(state.descriptor())
}

#[derive(Debug, Deserialize)]
struct TokenExchangeRequest {
    subject_token: String,
    #[serde(default)]
    scope: Option<String>,
}

fn auth_response<T: Serialize>(result: Result<T, AuthError>) -> Response {
    match result {
        Ok(response) => Json(response).into_response(),
        Err(error) => auth_error_response(error),
    }
}

async fn exchange_token(
    State(state): State<Arc<ServerState>>,
    Form(request): Form<TokenExchangeRequest>,
) -> Response {
    auth_response(
        state
            .auth
            .exchange(&request.subject_token, request.scope.as_deref())
            .await,
    )
}

async fn auth_session(State(state): State<Arc<ServerState>>, headers: HeaderMap) -> Response {
    let token = bearer_token(&headers).unwrap_or_default();
    auth_response(state.auth.session(token).await)
}

async fn issue_websocket_ticket(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
) -> Response {
    let token = bearer_token(&headers).unwrap_or_default();
    auth_response(state.auth.issue_websocket_ticket(token).await)
}

async fn issue_pairing_credential(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
) -> Response {
    let token = bearer_token(&headers).unwrap_or_default();
    auth_response(state.auth.issue_pairing_credential(token).await)
}

async fn websocket(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    Query(query): Query<WebSocketQuery>,
    upgrade: WebSocketUpgrade,
) -> Response {
    if *state.stopping.borrow() {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    if let Some(origin) = headers.get(axum::http::header::ORIGIN) {
        let Ok(origin) = origin.to_str() else {
            return StatusCode::FORBIDDEN.into_response();
        };
        let host_matches_origin = headers
            .get(axum::http::header::HOST)
            .and_then(|host| host.to_str().ok())
            .is_some_and(|host| origin == format!("http://{host}"));
        if !host_matches_origin
            && !state
                .allowed_origins
                .iter()
                .any(|allowed| allowed == origin)
        {
            return StatusCode::FORBIDDEN.into_response();
        }
    }

    let session = match state
        .auth
        .consume_websocket_ticket(query.websocket_ticket.as_deref())
        .await
    {
        Ok(session) => session,
        Err(error) => return auth_error_response(error),
    };

    upgrade
        .on_upgrade(move |socket| handle_socket(socket, state, session))
        .into_response()
}

#[derive(Debug, Default, Deserialize)]
struct WebSocketQuery {
    #[serde(rename = "wsTicket")]
    websocket_ticket: Option<String>,
}

async fn handle_socket(mut socket: WebSocket, state: Arc<ServerState>, session: AuthSession) {
    let Some(_socket_work) = state.sockets.enter() else {
        return;
    };
    let mut stopping = state.stopping.subscribe();
    if *stopping.borrow() {
        return;
    }
    let mut queue = rpc_queue::RequestQueue::default();
    let mut tasks = JoinSet::new();
    let mut events = watching::can_read(&session).then(|| state.repository_events.subscribe());
    // Cancellation here releases transport even if a peer stops reading. The
    // JoinSet lives outside this future, so started Git dispatches still detach.
    let transport = async {
        let welcome = WelcomeMessage::for_environment(
            state.info.environment_id.clone(),
            state.info.protocol_version,
            state.info.capabilities.clone(),
        );
        if send_json(&mut socket, &welcome).await.is_err() {
            return;
        }

        loop {
            while let Some(request) = queue.next() {
                let state = state.clone();
                let session = session.clone();
                tasks.spawn(async move {
                    let id = request.id.clone();
                    let method = request.method.clone();
                    let started = std::time::Instant::now();
                    let response = std::panic::AssertUnwindSafe(dispatch_authorized(
                        request, &state, &session,
                    ))
                    .catch_unwind()
                    .await
                    .unwrap_or_else(|_| internal_error(id.clone(), "RPC worker failed"));
                    let text = serde_json::to_string(&response);
                    if matches!(
                        method.as_str(),
                        "git.commit_file_diff"
                            | "git.working_tree_file_diff"
                            | "git.hunk_preview"
                            | "git.apply_hunks"
                            | "git.stage"
                            | "git.unstage"
                            | "repositories.refresh"
                    ) {
                        if let Ok(text) = &text {
                            tracing::info!(
                                target: "gitgui::rpc",
                                method,
                                dispatch_ms = started.elapsed().as_secs_f64() * 1000.0,
                                response_bytes = text.len().min(u32::MAX as usize),
                                "RPC dispatch completed"
                            );
                        }
                    }
                    (id, text)
                });
            }
            let frame = tokio::select! {
                result = tasks.join_next(), if !tasks.is_empty() => {
                    if let Some(Ok((id, text))) = result {
                        if queue.finish(&id) {
                            match text {
                                Ok(text) => { if send_text(&mut socket, text).await.is_err() { break; } }
                                Err(error) => {
                                    warn!(error = %error, "failed to serialize WebSocket response");
                                    break;
                                }
                            }
                        }
                    }
                    continue;
                }
                frame = socket.next() => match frame { Some(frame) => frame, None => break },
                event = async {
                    match events.as_mut() {
                        Some(events) => events.recv().await,
                        None => std::future::pending().await,
                    }
                } => {
                    match event {
                        Ok(event) => { if send_json(&mut socket, &event).await.is_err() { break; } }
                        // A slow client must rehydrate through its existing session
                        // supervisor rather than keep silently stale repository state.
                        Err(_) => { let _ = socket.close().await; break; }
                    }
                    continue;
                }
            };
            match frame {
                Ok(Message::Text(text)) => {
                    if process_text_frame(&mut socket, &mut queue, &session, text.as_str())
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                Ok(Message::Binary(bytes)) => {
                    let result = match std::str::from_utf8(&bytes) {
                        Ok(text) => {
                            process_text_frame(&mut socket, &mut queue, &session, text).await
                        }
                        Err(_) => {
                            let error = ProtocolErrorMessage::new(ProtocolError::new(
                                error_codes::INVALID_REQUEST,
                                "binary frames must contain UTF-8 JSON",
                            ));
                            send_json(&mut socket, &error).await
                        }
                    };
                    if result.is_err() {
                        break;
                    }
                }
                // Axum already queued the pong. Flush before any RPC/event write.
                Ok(Message::Ping(_)) if socket.flush().await.is_err() => break,
                Ok(Message::Ping(_) | Message::Pong(_)) => {}
                Ok(Message::Close(_)) => {
                    let _ = socket.close().await;
                    break;
                }
                Err(error) => {
                    warn!(error = %error, "WebSocket receive failed");
                    break;
                }
            }
        }
    };
    tokio::select! {
        biased;
        _ = stopping.changed() => {},
        _ = transport => {},
    }
    if *stopping.borrow() {
        let _ =
            tokio::time::timeout(Duration::from_secs(1), socket.send(Message::Close(None))).await;
    }
    // Drop queued requests, but let started dispatches finish with their locks
    // intact. Aborting a spawn_blocking await cannot stop the Git worker.
    tasks.detach_all();
}

async fn process_text_frame(
    socket: &mut WebSocket,
    queue: &mut rpc_queue::RequestQueue,
    session: &AuthSession,
    text: &str,
) -> Result<(), ()> {
    if let Ok(gitgui_protocol::CancelRequest::Cancel { id }) = serde_json::from_str(text) {
        if queue.cancel(&id) {
            let response = ResponseEnvelope::error(
                id,
                ProtocolError::new(
                    error_codes::REQUEST_CANCELLED,
                    "The read request was cancelled",
                ),
            );
            return send_json(socket, &response).await;
        }
        return Ok(());
    }
    let request = match parse_request(text) {
        Ok(request) => request,
        Err(error) => {
            return match request_id_from_text(text) {
                Some(id) => send_json(socket, &ResponseEnvelope::error(id, error)).await,
                None => send_json(socket, &ProtocolErrorMessage::new(error)).await,
            };
        }
    };
    // Check scope before admission: saturation or cancellation must not
    // turn a forbidden operation into a different outcome.
    if let Some(error) = authorization_error(&request.method, session) {
        return send_json(socket, &ResponseEnvelope::error(request.id, error)).await;
    }
    let id = request.id.clone();
    match queue.push(request) {
        Ok(()) => Ok(()),
        Err(code) => {
            let response = ResponseEnvelope::error(
                id,
                ProtocolError::new(code, "RPC admission limit or duplicate request ID"),
            );
            send_json(socket, &response).await
        }
    }
}

fn parse_request(text: &str) -> Result<RequestEnvelope, ProtocolError> {
    let request = serde_json::from_str::<RequestEnvelope>(text).map_err(|error| {
        ProtocolError::with_details(
            error_codes::INVALID_REQUEST,
            "WebSocket frame is not a valid request envelope",
            json!({ "reason": error.to_string() }),
        )
    })?;

    if !request.has_valid_id() {
        return Err(ProtocolError::new(
            error_codes::INVALID_REQUEST,
            "request id must be a non-empty string",
        ));
    }
    if request.method.trim().is_empty() {
        return Err(ProtocolError::new(
            error_codes::INVALID_REQUEST,
            "request method must be a non-empty string",
        ));
    }
    Ok(request)
}

fn request_id_from_text(text: &str) -> Option<String> {
    serde_json::from_str::<Value>(text)
        .ok()
        .and_then(|value| {
            value
                .get("id")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
        })
        .filter(|id| !id.trim().is_empty())
}

async fn dispatch_authorized(
    request: RequestEnvelope,
    state: &ServerState,
    session: &AuthSession,
) -> ResponseEnvelope {
    if let Some(error) = authorization_error(&request.method, session) {
        return ResponseEnvelope::error(request.id, error);
    }
    // Every repository-scoped request may start Git (even a read can refresh
    // caches/catalog state). Pause them all to hold a genuinely quiet barrier.
    let _work = if !matches!(
        request.method.as_str(),
        METHOD_SERVER_GET_INFO | METHOD_SERVER_GET_STATUS
    ) {
        match state.work.enter() {
            Some(work) => Some(work),
            None => {
                return ResponseEnvelope::error(
                    request.id,
                    ProtocolError::new(
                        error_codes::SERVER_BUSY,
                        "The server is preparing a desktop update",
                    ),
                );
            }
        }
    } else {
        None
    };
    dispatch(request, state).await
}

fn authorization_error(method: &str, session: &AuthSession) -> Option<ProtocolError> {
    let Some(required_scope) = required_scope_for_method(method) else {
        // An omitted scope must never make a newly dispatched method public.
        return Some(ProtocolError::with_details(
            error_codes::METHOD_NOT_FOUND,
            "Unknown GitGui method",
            json!({ "method": method }),
        ));
    };
    if !session.scopes.iter().any(|scope| scope == required_scope) {
        return Some(ProtocolError::with_details(
            error_codes::FORBIDDEN,
            "The current session does not permit this GitGui operation",
            json!({ "requiredScope": required_scope }),
        ));
    }
    None
}

fn required_scope_for_method(method: &str) -> Option<&'static str> {
    match method {
        METHOD_REPOSITORIES_OPEN | METHOD_REPOSITORIES_CREATE | METHOD_REPOSITORIES_REMOVE => {
            Some(SCOPE_REPOSITORY_MANAGE)
        }
        METHOD_GIT_STAGE
        | METHOD_GIT_UNSTAGE
        | METHOD_GIT_APPLY_HUNKS
        | gitgui_protocol::METHOD_GIT_CONFLICT_RESOLVE
        | METHOD_GIT_DISCARD
        | METHOD_GIT_AMEND
        | METHOD_GIT_COMMIT
        | METHOD_GIT_FETCH
        | METHOD_GIT_PULL
        | METHOD_GIT_PUSH
        | gitgui_protocol::METHOD_GIT_BRANCH_PULL
        | gitgui_protocol::METHOD_GIT_BRANCH_PUSH
        | gitgui_protocol::METHOD_GIT_INTEGRATION_START
        | gitgui_protocol::METHOD_GIT_INTEGRATION_RECOVER
        | gitgui_protocol::METHOD_GIT_REWRITE_PUSH_EXECUTE
        | METHOD_GIT_BRANCH_CREATE
        | METHOD_GIT_TAG_CREATE
        | METHOD_GIT_TAG_DELETE
        | METHOD_GIT_TAG_CHECKOUT
        | METHOD_GIT_TAG_PUSH
        | METHOD_GIT_TAG_APPLY_FETCH
        | METHOD_GIT_BRANCH_SWITCH
        | gitgui_protocol::METHOD_GIT_COMMIT_CHECKOUT
        | METHOD_GIT_BRANCH_RENAME
        | METHOD_GIT_BRANCH_DELETE
        | METHOD_GIT_BRANCH_RESTORE
        | METHOD_GIT_WORKTREE_REMOVE
        | gitgui_protocol::METHOD_GIT_WORKTREE_CREATE
        | METHOD_GIT_STASH_PUSH
        | METHOD_GIT_STASH_PUSH_SELECTED
        | METHOD_GIT_STASH_APPLY
        | METHOD_GIT_STASH_POP_TARGET
        | METHOD_GIT_STASH_DROP
        | METHOD_GIT_STASH_BRANCH
        | METHOD_GIT_STASH_POP => Some(SCOPE_REPOSITORY_OPERATE),
        METHOD_SERVER_GET_INFO
        | METHOD_SERVER_GET_STATUS
        | METHOD_REPOSITORIES_LIST
        | METHOD_REPOSITORIES_GET_SNAPSHOT
        | METHOD_REPOSITORIES_GET_GRAPH
        | METHOD_REPOSITORIES_REFRESH
        | METHOD_GIT_STATUS
        | gitgui_protocol::METHOD_GIT_INTEGRATION_INSPECT
        | gitgui_protocol::METHOD_GIT_INTEGRATION_REVIEW
        | gitgui_protocol::METHOD_GIT_REWRITE_PUSH_REVIEW
        | METHOD_GIT_TAG_DETAILS
        | gitgui_protocol::METHOD_GIT_CONFLICT_REVIEW
        | METHOD_GIT_HUNK_PREVIEW
        | METHOD_GIT_DISCARD_PREVIEW
        | METHOD_GIT_AMEND_INFO
        | METHOD_GIT_COMMIT_FILES
        | gitgui_protocol::METHOD_GIT_COMMIT_WORKING_TREE_FILES
        | gitgui_protocol::METHOD_GIT_COMMIT_WORKING_TREE_FILE_DIFF
        | METHOD_GIT_COMMIT_FILE_DIFF
        | METHOD_GIT_WORKING_TREE_FILE_DIFF
        | METHOD_GIT_PREFETCH_COMMIT_FILES
        | METHOD_GIT_PREFETCH_COMMIT_DIFFS
        | METHOD_GIT_STASH_FILES
        | METHOD_GIT_STASH_FILE_DIFF
        | METHOD_GIT_BRANCH_LIST => Some(SCOPE_REPOSITORY_READ),
        _ => None,
    }
}

async fn dispatch(request: RequestEnvelope, state: &ServerState) -> ResponseEnvelope {
    match request.method.as_str() {
        METHOD_SERVER_GET_INFO => response_success(request.id, state.info.clone()),
        METHOD_SERVER_GET_STATUS => response_success(request.id, state.status().await),
        METHOD_REPOSITORIES_LIST => repositories_list(request.id, state).await,
        METHOD_REPOSITORIES_OPEN => repositories_open(request.id, request.params, state).await,
        METHOD_REPOSITORIES_CREATE => repositories_create(request.id, request.params, state).await,
        METHOD_REPOSITORIES_REMOVE => repositories_remove(request.id, request.params, state).await,
        METHOD_REPOSITORIES_GET_SNAPSHOT => {
            repositories_get_snapshot(request.id, request.params, state).await
        }
        METHOD_REPOSITORIES_GET_GRAPH => {
            repositories_get_graph(request.id, request.params, state).await
        }
        METHOD_REPOSITORIES_REFRESH => {
            repositories_refresh(request.id, request.params, state).await
        }
        METHOD_GIT_STATUS => git_status(request.id, request.params, state).await,
        METHOD_GIT_COMMIT_FILES => git_commit_files(request.id, request.params, state).await,
        gitgui_protocol::METHOD_GIT_COMMIT_WORKING_TREE_FILES => {
            git_commit_working_tree_files(request.id, request.params, state).await
        }
        gitgui_protocol::METHOD_GIT_COMMIT_WORKING_TREE_FILE_DIFF => {
            git_commit_working_tree_file_diff(request.id, request.params, state).await
        }
        METHOD_GIT_COMMIT_FILE_DIFF => {
            git_commit_file_diff(request.id, request.params, state).await
        }
        METHOD_GIT_WORKING_TREE_FILE_DIFF => {
            git_working_tree_file_diff(request.id, request.params, state).await
        }
        METHOD_GIT_PREFETCH_COMMIT_FILES => {
            git_prefetch_commit_files(request.id, request.params, state).await
        }
        METHOD_GIT_PREFETCH_COMMIT_DIFFS => {
            git_prefetch_commit_diffs(request.id, request.params, state).await
        }
        gitgui_protocol::METHOD_GIT_CONFLICT_REVIEW
        | gitgui_protocol::METHOD_GIT_CONFLICT_RESOLVE
        | METHOD_GIT_HUNK_PREVIEW
        | METHOD_GIT_APPLY_HUNKS
        | METHOD_GIT_DISCARD_PREVIEW
        | METHOD_GIT_DISCARD
        | METHOD_GIT_AMEND_INFO
        | METHOD_GIT_AMEND => {
            git_working_tree(request.id, &request.method, request.params, state).await
        }
        METHOD_GIT_STAGE | METHOD_GIT_UNSTAGE => {
            git_stage(request.id, &request.method, request.params, state).await
        }
        METHOD_GIT_COMMIT => git_commit(request.id, request.params, state).await,
        METHOD_GIT_FETCH => git_fetch(request.id, request.params, state).await,
        METHOD_GIT_PULL => git_pull(request.id, request.params, state).await,
        METHOD_GIT_PUSH => git_push(request.id, request.params, state).await,
        gitgui_protocol::METHOD_GIT_BRANCH_PULL | gitgui_protocol::METHOD_GIT_BRANCH_PUSH => {
            git_branch_sync(request.id, &request.method, request.params, state).await
        }
        gitgui_protocol::METHOD_GIT_INTEGRATION_INSPECT
        | gitgui_protocol::METHOD_GIT_INTEGRATION_REVIEW
        | gitgui_protocol::METHOD_GIT_INTEGRATION_START
        | gitgui_protocol::METHOD_GIT_INTEGRATION_RECOVER
        | gitgui_protocol::METHOD_GIT_REWRITE_PUSH_REVIEW
        | gitgui_protocol::METHOD_GIT_REWRITE_PUSH_EXECUTE => {
            integration::dispatch(request.id, &request.method, request.params, state).await
        }
        METHOD_GIT_BRANCH_LIST => git_branch_list(request.id, request.params, state).await,
        METHOD_GIT_BRANCH_CREATE => git_branch_create(request.id, request.params, state).await,
        METHOD_GIT_TAG_CREATE => git_tag_create(request.id, request.params, state).await,
        METHOD_GIT_TAG_DELETE => git_tag_delete(request.id, request.params, state).await,
        METHOD_GIT_TAG_CHECKOUT | METHOD_GIT_TAG_PUSH | METHOD_GIT_TAG_DETAILS => {
            git_tag_target(request.id, &request.method, request.params, state).await
        }
        METHOD_GIT_TAG_APPLY_FETCH => git_tag_apply_fetch(request.id, request.params, state).await,
        METHOD_GIT_BRANCH_SWITCH => git_branch_switch(request.id, request.params, state).await,
        gitgui_protocol::METHOD_GIT_COMMIT_CHECKOUT => git_commit_checkout(request.id, request.params, state).await,
        METHOD_GIT_BRANCH_RENAME | METHOD_GIT_BRANCH_DELETE | METHOD_GIT_BRANCH_RESTORE => {
            git_branch_mutation(request.id, &request.method, request.params, state).await
        }
        METHOD_GIT_WORKTREE_REMOVE => git_worktree_remove(request.id, request.params, state).await,
        gitgui_protocol::METHOD_GIT_WORKTREE_CREATE => git_worktree_create(request.id, request.params, state).await,
        METHOD_GIT_STASH_PUSH => git_stash_push(request.id, request.params, state).await,
        METHOD_GIT_STASH_POP => git_stash_pop(request.id, request.params, state).await,
        METHOD_GIT_STASH_PUSH_SELECTED
        | METHOD_GIT_STASH_APPLY
        | METHOD_GIT_STASH_POP_TARGET
        | METHOD_GIT_STASH_DROP
        | METHOD_GIT_STASH_BRANCH
        | METHOD_GIT_STASH_FILES
        | METHOD_GIT_STASH_FILE_DIFF => {
            stash::dispatch(request.id, &request.method, request.params, state).await
        }
        _ => ResponseEnvelope::error(
            request.id,
            ProtocolError::with_details(
                error_codes::METHOD_NOT_FOUND,
                "Unknown GitGui method",
                json!({ "method": request.method }),
            ),
        ),
    }
}

async fn repositories_list(request_id: String, state: &ServerState) -> ResponseEnvelope {
    response_success(
        request_id,
        RepositoriesListResult {
            repositories: state.repository_summaries().await,
        },
    )
}

fn catalog_persistence_error(request_id: String, error: String) -> ResponseEnvelope {
    warn!(error = %error, "repository catalog persistence failed");
    internal_error(request_id, "repository catalog could not be updated")
}

async fn repositories_open(
    request_id: String,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    let params = match parse_params::<RepositoriesOpenParams>(params, "repositories.open") {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };
    if params.path.trim().is_empty() || params.path.len() > 32_768 {
        return invalid_params(request_id, "path must be a non-empty repository path");
    }

    let cache_generation = state.stash_cache.generation();
    let path = params.path;
    let loaded = spawn_blocking(move || load_open_repository(&path)).await;
    let (candidate, core_snapshot) = match loaded {
        Ok(Ok(value)) => value,
        Ok(Err(RepositoryLoadError::NotFound)) => {
            return ResponseEnvelope::error(
                request_id,
                ProtocolError::new(
                    error_codes::REPOSITORY_NOT_FOUND,
                    "path is not a Git repository or could not be found",
                ),
            );
        }
        Ok(Err(RepositoryLoadError::Git(error))) => {
            warn!(error = %error.message, "repository open operation failed");
            return git_failure(request_id, "repository could not be loaded");
        }
        Err(error) => {
            warn!(error = %error, "repository open worker failed");
            return git_failure(request_id, "repository worker failed");
        }
    };

    let repository = match state.upsert_repository(candidate).await {
        Ok(repository) => repository,
        Err(error) => return catalog_persistence_error(request_id, error),
    };
    let mut snapshot = protocol_snapshot(core_snapshot, &repository.summary);
    state
        .prepare_stashes(&repository, &mut snapshot, cache_generation)
        .await;

    response_success(
        request_id,
        RepositoriesOpenResult {
            repository: repository.summary,
            snapshot,
        },
    )
}

async fn repositories_create(
    request_id: String,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    let params = match parse_params::<RepositoriesCreateParams>(params, "repositories.create") {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };
    if params.parent_path.trim().is_empty() || params.parent_path.len() > 32_768 {
        return invalid_params(request_id, "parentPath must be a non-empty directory path");
    }
    if let Err(error) = validate_repository_name(&params.name) {
        return ResponseEnvelope::error(request_id, error);
    }

    let parent_path = params.parent_path;
    let name = params.name;
    let initial_branch = params
        .initial_branch
        .as_deref()
        .map(str::trim)
        .filter(|branch| !branch.is_empty())
        .map(ToOwned::to_owned);
    if let Some(branch) = initial_branch.as_deref() {
        if let Err(error) = validate_branch_argument(branch, "initialBranch") {
            return ResponseEnvelope::error(request_id, error);
        }
    }
    let initialize_lfs = params.initialize_lfs;
    let loaded = spawn_blocking(move || {
        create_repository_at(
            &parent_path,
            &name,
            initial_branch.as_deref(),
            initialize_lfs,
        )
    })
    .await;
    let (candidate, core_snapshot) = match loaded {
        Ok(Ok(value)) => value,
        Ok(Err(CreateRepositoryError::ParentNotFound)) => {
            return ResponseEnvelope::error(
                request_id,
                ProtocolError::new(
                    error_codes::REPOSITORY_CREATE_FAILED,
                    "The selected parent folder could not be found.",
                ),
            );
        }
        Ok(Err(CreateRepositoryError::AlreadyExists)) => {
            return ResponseEnvelope::error(
                request_id,
                ProtocolError::new(
                    error_codes::REPOSITORY_CREATE_FAILED,
                    "A folder with that repository name already exists.",
                ),
            );
        }
        Ok(Err(CreateRepositoryError::Filesystem)) => {
            return ResponseEnvelope::error(
                request_id,
                ProtocolError::new(
                    error_codes::REPOSITORY_CREATE_FAILED,
                    "The repository folder could not be created.",
                ),
            );
        }
        Ok(Err(CreateRepositoryError::Git(error))) => {
            warn!(error = %error.message, "repository create operation failed");
            return git_failure(request_id, "Git could not initialize the repository");
        }
        Err(error) => {
            warn!(error = %error, "repository create worker failed");
            return git_failure(request_id, "repository create worker failed");
        }
    };

    let repository = match state.upsert_repository(candidate).await {
        Ok(repository) => repository,
        Err(error) => return catalog_persistence_error(request_id, error),
    };
    let snapshot = protocol_snapshot(core_snapshot, &repository.summary);

    response_success(
        request_id,
        RepositoriesCreateResult {
            repository: repository.summary,
            snapshot,
        },
    )
}

async fn repositories_remove(
    request_id: String,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    let params = match parse_params::<RepositoriesRemoveParams>(params, "repositories.remove") {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };
    if let Err(error) = validate_repository_id(&params.repository_id) {
        return ResponseEnvelope::error(request_id, error);
    }

    let repository_id = params.repository_id;
    match state.remove_repository(&repository_id).await {
        Ok(true) => response_success(request_id, RepositoriesRemoveResult { repository_id }),
        Ok(false) => repository_not_configured(request_id, &repository_id),
        Err(error) => catalog_persistence_error(request_id, error),
    }
}

async fn repositories_get_snapshot(
    request_id: String,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    let params = match parse_params::<RepositorySnapshotParams>(params, "repositories.get_snapshot")
    {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };
    if let Err(error) = validate_repository_id(&params.repository_id) {
        return ResponseEnvelope::error(request_id, error);
    }
    let cache_generation = state.stash_cache.generation();
    let Some(repository) = state.repository_with_metadata(&params.repository_id).await else {
        return repository_not_configured(request_id, &params.repository_id);
    };
    let mut repository_summary = repository.summary.clone();
    let snapshot_repository = repository.clone();
    match spawn_blocking(move || load_snapshot(&snapshot_repository)).await {
        Ok(Ok(mut snapshot)) => {
            if repository_summary.missing.is_some() {
                let mut repositories = state.repositories.write().await;
                if let Some(current) = repositories.iter_mut().find(|r| {
                    r.summary.id == repository_summary.id
                        && r.operation_path == repository.operation_path
                }) {
                    current.summary.missing = None;
                }
                repository_summary.missing = None;
            }
            state
                .prepare_stashes(&repository, &mut snapshot, cache_generation)
                .await;
            response_success(
                request_id,
                RepositorySnapshotResult {
                    repository: repository_summary,
                    snapshot,
                },
            )
        }
        Ok(Err(RepositoryLoadError::NotFound)) => repository_not_found(request_id),
        Ok(Err(RepositoryLoadError::Git(error))) => {
            warn!(error = %error.message, "repository snapshot operation failed");
            git_failure(request_id, "repository snapshot could not be loaded")
        }
        Err(error) => {
            warn!(error = %error, "repository snapshot worker failed");
            git_failure(request_id, "repository snapshot worker failed")
        }
    }
}

async fn repositories_get_graph(
    request_id: String,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    let params = match parse_params::<RepositoryGraphParams>(params, "repositories.get_graph") {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };
    if let Err(error) = validate_repository_id(&params.repository_id) {
        return ResponseEnvelope::error(request_id, error);
    }
    if params.target_commits.len() > MAX_GRAPH_TARGETS
        || params.target_commits.iter().any(|target| target.is_empty())
    {
        return invalid_params(
            request_id,
            "targetCommits contains too many or empty commit IDs",
        );
    }

    let Some(repository) = state.repository_with_metadata(&params.repository_id).await else {
        return repository_not_configured(request_id, &params.repository_id);
    };
    let repository_summary = repository.summary.clone();
    let target_commits = params.target_commits;

    match spawn_blocking(move || load_graph(&repository, &target_commits)).await {
        Ok(Ok(graph)) => response_success(
            request_id,
            RepositoryGraphResult {
                repository: repository_summary,
                commits: graph
                    .commits
                    .into_iter()
                    .map(protocol_commit_info)
                    .collect(),
                graph: protocol_graph(graph.graph),
            },
        ),
        Ok(Err(RepositoryLoadError::NotFound)) => repository_not_found(request_id),
        Ok(Err(RepositoryLoadError::Git(error))) => {
            warn!(error = %error.message, "repository graph operation failed");
            git_failure(request_id, "repository graph could not be loaded")
        }
        Err(error) => {
            warn!(error = %error, "repository graph worker failed");
            git_failure(request_id, "repository graph worker failed")
        }
    }
}

async fn repositories_refresh(
    request_id: String,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    let params = match parse_params::<RepositoriesRefreshParams>(params, "repositories.refresh") {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };

    let failed = |repository_id, error| RepositoryRefreshItem {
        repository_id,
        repository: None,
        snapshot: None,
        error: Some(error),
    };
    let mut repositories = Vec::with_capacity(params.repository_ids.len());
    for repository_id in params.repository_ids {
        if let Err(error) = validate_repository_id(&repository_id) {
            repositories.push(failed(repository_id, error));
            continue;
        }

        let cache_generation = state.stash_cache.generation();
        let Some(repository) = state.repository_with_metadata(&repository_id).await else {
            let error = repository_not_configured_error(&repository_id);
            repositories.push(failed(repository_id, error));
            continue;
        };

        let snapshot_repository = repository.clone();
        let result = spawn_blocking(move || load_snapshot(&snapshot_repository)).await;
        match result {
            Ok(Ok(mut snapshot)) => {
                state
                    .prepare_stashes(&repository, &mut snapshot, cache_generation)
                    .await;
                repositories.push(RepositoryRefreshItem {
                    repository_id,
                    repository: Some(repository.summary),
                    snapshot: Some(snapshot),
                    error: None,
                })
            }
            Ok(Err(RepositoryLoadError::NotFound)) => {
                repositories.push(failed(repository_id, repository_not_found_error()));
            }
            Ok(Err(RepositoryLoadError::Git(error))) => {
                warn!(error = %error.message, "repository refresh operation failed");
                repositories.push(failed(
                    repository_id,
                    git_failure_error("repository refresh could not be loaded"),
                ));
            }
            Err(error) => {
                warn!(error = %error, "repository refresh worker failed");
                repositories.push(failed(
                    repository_id,
                    git_failure_error("repository refresh worker failed"),
                ));
            }
        }
    }

    response_success(request_id, RepositoriesRefreshResult { repositories })
}

async fn git_status(request_id: String, params: Value, state: &ServerState) -> ResponseEnvelope {
    let params = match parse_params::<GitStatusParams>(params, "git.status") {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };
    if let Err(error) = validate_repository_id(&params.repository_id) {
        return ResponseEnvelope::error(request_id, error);
    }
    let Some(repository) = state.repository_with_metadata(&params.repository_id).await else {
        return repository_not_configured(request_id, &params.repository_id);
    };
    let repository_summary = repository.summary.clone();

    let result = spawn_blocking(move || load_status(&repository)).await;
    match result {
        Ok(Ok(status)) => response_success(
            request_id,
            GitStatusResult {
                repository: repository_summary,
                status: protocol_status(status),
            },
        ),
        Ok(Err(RepositoryLoadError::NotFound)) => repository_not_found(request_id),
        Ok(Err(RepositoryLoadError::Git(error))) => {
            warn!(error = %error.message, "Git status operation failed");
            git_failure(request_id, "Git status could not be read")
        }
        Err(error) => {
            warn!(error = %error, "Git status worker failed");
            git_failure(request_id, "Git status worker failed")
        }
    }
}

/// Preview and mutation share the existing repository lock. These operations
/// return their outcome directly; the client refreshes separately so refresh
/// failure cannot be mistaken for permission to repeat a mutation.
async fn reviewed_git_operation<T, F>(
    state: &ServerState,
    repository_id: &str,
    operation: F,
) -> Result<T, ProtocolError>
where
    T: Send + 'static,
    F: FnOnce(&str) -> Result<T, GitError> + Send + 'static,
{
    validate_repository_id(repository_id)?;
    let repository = state
        .repository(repository_id)
        .await
        .ok_or_else(|| repository_not_configured_error(repository_id))?;
    let lock = state.git_mutation_lock(repository_id).await;
    // A disconnected client must not release the lock while Git is writing.
    let guard = lock.lock_owned().await;
    let shared = stash::lock_common(state, &repository.operation_path).await?;
    spawn_blocking(move || {
        let _guard = guard;
        let _shared = shared.check(&repository.operation_path)?;
        ensure_checkout_root(&repository.operation_path).map_err(git_operation_error)?;
        operation(&repository.operation_path).map_err(git_operation_error)
    })
    .await
    .map_err(|_| {
        git_failure_error("Git operation worker failed; refresh to inspect the current state")
    })?
}

async fn git_working_tree(
    request_id: String,
    method: &str,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    use gitgui_core::git::working_tree;
    // Canonical input validation remains at the protocol boundary; core also
    // checks filesystem ancestry before reading or modifying a path.
    let result: Result<Value, ProtocolError> = async {
        match method {
            gitgui_protocol::METHOD_GIT_CONFLICT_REVIEW => {
                let p = parse_params::<gitgui_protocol::GitConflictReviewParams>(params, method)?;
                validate_relative_file_path(&p.file_path)?;
                let review = reviewed_git_operation(state, &p.repository_id, move |root| {
                    gitgui_core::git::conflict::review(root, &p.file_path)
                }).await?;
                serialize_workflow_result(gitgui_protocol::GitConflictReview {
                    revision: review.revision,
                    base: review.base,
                    ours: review.ours,
                    theirs: review.theirs,
                    worktree: review.worktree,
                    binary: review.binary,
                    has_ours: review.has_ours,
                    has_theirs: review.has_theirs,
                    marker_size: review.marker_size,
                })
            }
            gitgui_protocol::METHOD_GIT_CONFLICT_RESOLVE => {
                use gitgui_protocol::GitConflictChoice;
                let p = parse_params::<gitgui_protocol::GitConflictResolveParams>(params, method)?;
                validate_relative_file_path(&p.file_path)?;
                validate_revision(&p.revision)?;
                if matches!(p.choice, GitConflictChoice::Edited) != p.content.is_some()
                    || p.content.as_ref().is_some_and(|text| text.len() > 1024 * 1024 || text.contains('\0'))
                {
                    return Err(ProtocolError::new(error_codes::INVALID_PARAMS,
                        "Only edited resolutions accept text, up to 1 MiB."));
                }
                let choice = match p.choice {
                    GitConflictChoice::Edited => "edited",
                    GitConflictChoice::Ours => "ours",
                    GitConflictChoice::Theirs => "theirs",
                    GitConflictChoice::Delete => "delete",
                };
                reviewed_git_operation(state, &p.repository_id, move |root| {
                    gitgui_core::git::conflict::resolve(
                        root, &p.file_path, &p.revision, choice, p.content.as_deref(),
                    )
                }).await?;
                Ok(Value::Null)
            }
            METHOD_GIT_HUNK_PREVIEW => {
                let p = parse_params::<GitHunkPreviewParams>(params, method)?;
                validate_relative_file_path(&p.file_path)?;
                if let Some(id) = &p.context_id {
                    validate_revision(id)?;
                }
                let cache = state.hunk_cache.clone();
                reviewed_git_operation(state, &p.repository_id, move |root| {
                    let context = p.context_id.as_deref().and_then(|id| {
                        cache
                            .lock()
                            .ok()
                            .and_then(|cache| cache.get_context(root, &p.file_path, p.staged, id))
                    });
                    let review = match context {
                        Some(context) => context.complete()?,
                        None => working_tree::prepare_hunks(root, &p.file_path, p.staged)?,
                    };
                    let preview = review.preview;
                    if preview.unavailable_reason.is_none() {
                        if let Ok(mut cache) = cache.lock() {
                            cache.insert(root, review.context, Some(preview.revision.clone()));
                        }
                    }
                    Ok(preview)
                })
                .await
                .and_then(serialize_workflow_result)
            }
            METHOD_GIT_APPLY_HUNKS => {
                let p = parse_params::<GitApplyHunksParams>(params, method)?;
                validate_relative_file_path(&p.file_path)?;
                validate_revision(&p.revision)?;
                if p.hunk_ids.is_empty() || p.hunk_ids.len() > 4096 {
                    return Err(ProtocolError::new(
                        error_codes::INVALID_PARAMS,
                        "Select between 1 and 4096 hunks",
                    ));
                }
                let cache = state.hunk_cache.clone();
                reviewed_git_operation(state, &p.repository_id, move |root| {
                    let cached = cache.lock().ok().and_then(|cache| {
                        cache.get_review(root, &p.file_path, p.staged, &p.revision)
                    });
                    if let Some(context) = cached {
                        return working_tree::apply_cached_hunks(
                            &context,
                            &p.revision,
                            &p.hunk_ids,
                        );
                    }
                    working_tree::apply_hunks(
                        root,
                        &p.file_path,
                        p.staged,
                        &p.revision,
                        &p.hunk_ids,
                    )
                })
                .await?;
                Ok(json!({}))
            }
            METHOD_GIT_DISCARD_PREVIEW => {
                let p = parse_params::<GitPathsParams>(params, method)?;
                validate_git_paths(&p.paths)?;
                reviewed_git_operation(state, &p.repository_id, move |root| {
                    working_tree::preview_discard(root, &p.paths)
                })
                .await
                .and_then(serialize_workflow_result)
            }
            METHOD_GIT_DISCARD => {
                let p = parse_params::<GitDiscardParams>(params, method)?;
                validate_git_paths(&p.files.iter().map(|f| f.path.clone()).collect::<Vec<_>>())?;
                for f in &p.files {
                    validate_revision(&f.revision)?;
                }
                let files = p
                    .files
                    .into_iter()
                    .map(|f| working_tree::DiscardFile {
                        path: f.path,
                        revision: f.revision,
                        untracked: f.untracked,
                    })
                    .collect::<Vec<_>>();
                reviewed_git_operation(state, &p.repository_id, move |root| {
                    working_tree::discard(root, &files, p.delete_untracked)
                })
                .await
                .and_then(serialize_workflow_result)
            }
            METHOD_GIT_AMEND_INFO => {
                let p = parse_params::<GitRepositoryParams>(params, method)?;
                reviewed_git_operation(state, &p.repository_id, working_tree::amend_info)
                    .await
                    .and_then(serialize_workflow_result)
            }
            METHOD_GIT_AMEND => {
                let p = parse_params::<GitAmendParams>(params, method)?;
                validate_commit_message(&p.summary, p.description.as_deref())?;
                if !matches!(p.expected_head.len(), 40 | 64)
                    || !p.expected_head.bytes().all(|b| b.is_ascii_hexdigit())
                {
                    return Err(ProtocolError::new(
                        error_codes::INVALID_PARAMS,
                        "expectedHead must be a commit object ID",
                    ));
                }
                let message = build_commit_message(&p.summary, p.description.as_deref());
                reviewed_git_operation(state, &p.repository_id, move |root| {
                    working_tree::amend(root, &p.expected_head, &message)
                })
                .await?;
                Ok(json!({}))
            }
            _ => Err(ProtocolError::new(
                error_codes::METHOD_NOT_FOUND,
                "Unknown working-tree method",
            )),
        }
    }
    .await;
    match result {
        Ok(value) => response_success(request_id, value),
        Err(error) => ResponseEnvelope::error(request_id, error),
    }
}

fn validate_revision(revision: &str) -> Result<(), ProtocolError> {
    if revision.len() != 64 || !revision.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(ProtocolError::new(
            error_codes::INVALID_PARAMS,
            "revision must be a diff fingerprint",
        ));
    }
    Ok(())
}

fn serialize_workflow_result<T: Serialize>(value: T) -> Result<Value, ProtocolError> {
    serde_json::to_value(value)
        .map_err(|_| ProtocolError::new(error_codes::INTERNAL, "Could not serialize Git outcome"))
}

fn applied_refresh_error(mut error: ProtocolError) -> ProtocolError {
    error.details = Some(json!({ "mutationSucceeded": true }));
    error
}

async fn git_stage(
    request_id: String,
    method: &str,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    let params = match parse_params::<GitPathsParams>(params, method) {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };
    if let Err(error) = validate_repository_id(&params.repository_id)
        .and_then(|_| validate_git_paths(&params.paths))
    {
        return ResponseEnvelope::error(request_id, error);
    }

    let stage = method == METHOD_GIT_STAGE;
    let operation = if stage { run_stage } else { run_unstage };
    match run_git_action(
        state,
        &params.repository_id,
        GitAction::Mutation,
        move |root| operation(root, &params.paths),
    )
    .await
    {
        Ok((repository, snapshot, _)) if stage => response_success(
            request_id,
            GitStageResult {
                repository,
                snapshot,
            },
        ),
        Ok((repository, snapshot, _)) => response_success(
            request_id,
            GitUnstageResult {
                repository,
                snapshot,
            },
        ),
        Err(error) => ResponseEnvelope::error(request_id, error),
    }
}

async fn git_commit(request_id: String, params: Value, state: &ServerState) -> ResponseEnvelope {
    let params = match parse_params::<GitCommitParams>(params, "git.commit") {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };
    if let Err(error) = validate_repository_id(&params.repository_id)
        .and_then(|_| validate_commit_message(&params.summary, params.description.as_deref()))
    {
        return ResponseEnvelope::error(request_id, error);
    }

    let message = build_commit_message(&params.summary, params.description.as_deref());
    match run_git_action(
        state,
        &params.repository_id,
        GitAction::Mutation,
        move |root| {
            if params.stage_all.unwrap_or(false) {
                gitgui_core::git::operations::stage_all_and_commit(root, &message)
            } else {
                run_commit(root, &message)
            }
        },
    )
    .await
    {
        Ok((repository, snapshot, _)) => {
            let Some(commit_hash) = snapshot.status.head_oid.clone() else {
                return git_failure(request_id, "commit completed without a new HEAD");
            };
            response_success(
                request_id,
                GitCommitResult {
                    repository,
                    snapshot,
                    commit_hash,
                },
            )
        }
        Err(error) => ResponseEnvelope::error(request_id, error),
    }
}

async fn git_fetch(request_id: String, params: Value, state: &ServerState) -> ResponseEnvelope {
    let params = match parse_params::<GitRepositoryParams>(params, METHOD_GIT_FETCH) {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };
    if let Err(error) = validate_repository_id(&params.repository_id) {
        return ResponseEnvelope::error(request_id, error);
    }
    match run_git_action(state, &params.repository_id, GitAction::Mutation, run_fetch).await {
        Ok((repository, snapshot, outcome)) => response_success(
            request_id,
            GitFetchResult {
                repository,
                snapshot,
                remote: Some(outcome.remote),
                tag_conflicts: Some(
                    outcome
                        .conflicts
                        .into_iter()
                        .map(|conflict| GitTagFetchConflict {
                            name: conflict.name,
                            local_object_id: conflict.local_object_id,
                            remote_object_id: conflict.remote_object_id,
                        })
                        .collect(),
                ),
            },
        ),
        Err(error) => ResponseEnvelope::error(request_id, error),
    }
}

async fn git_pull(request_id: String, params: Value, state: &ServerState) -> ResponseEnvelope {
    let params = match parse_params::<gitgui_protocol::GitPullParams>(params, METHOD_GIT_PULL) {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };
    match run_checkout_action(
        state,
        &params.repository_id,
        params.stash_before,
        true,
        run_pull,
    )
    .await
    {
        Ok((repository, snapshot, stash_issue)) => response_success(
            request_id,
            GitPullResult {
                repository,
                snapshot,
                stash_issue,
            },
        ),
        Err(error) => ResponseEnvelope::error(request_id, error),
    }
}

async fn git_push(request_id: String, params: Value, state: &ServerState) -> ResponseEnvelope {
    let params = match parse_params::<GitRepositoryParams>(params, METHOD_GIT_PUSH) {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };
    if let Err(error) = validate_repository_id(&params.repository_id) {
        return ResponseEnvelope::error(request_id, error);
    }
    match run_git_action(state, &params.repository_id, GitAction::Mutation, run_push).await {
        Ok((repository, snapshot, outcome)) => response_success(
            request_id,
            GitPushResult {
                repository,
                snapshot,
                tag_error: outcome.tag_error,
                rejected_upstream: outcome.rejected_upstream,
            },
        ),
        Err(error) => ResponseEnvelope::error(request_id, error),
    }
}

async fn git_branch_sync(request_id: String, method: &str, params: Value, state: &ServerState) -> ResponseEnvelope {
    let params = match parse_params::<gitgui_protocol::GitBranchSyncParams>(params, method) {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };
    if let Err(error) = validate_repository_id(&params.repository_id) {
        return ResponseEnvelope::error(request_id, error);
    }
    let pull = method == gitgui_protocol::METHOD_GIT_BRANCH_PULL;
    let gitgui_protocol::GitBranchSyncParams { repository_id, branch_ref, expected_oid } = params;
    match run_git_action(state, &repository_id, GitAction::Mutation, move |root| {
        if pull { gitgui_core::git::operations::pull_branch(root, &branch_ref, &expected_oid) }
        else { gitgui_core::git::operations::push_branch(root, &branch_ref, &expected_oid) }
    }).await {
        Ok((repository, snapshot, ())) => {
            if pull {
                response_success(
                    request_id,
                    GitPullResult {
                        repository,
                        snapshot,
                        stash_issue: None,
                    },
                )
            } else {
                response_success(
                    request_id,
                    GitPushResult {
                        repository,
                        snapshot,
                        tag_error: None,
                        rejected_upstream: None,
                    },
                )
            }
        }
        Err(error) => ResponseEnvelope::error(request_id, error),
    }
}

/// Keep the stash and the operation under the same worktree and shared-ref locks.
/// Pull returns to the same checkout. Switching leaves the changes on the stash.
async fn run_checkout_action<F>(
    state: &ServerState,
    repository_id: &str,
    stash_before: Option<gitgui_protocol::GitStashBefore>,
    pull: bool,
    operation: F,
) -> Result<(RepositorySummary, RepositorySnapshot, Option<String>), ProtocolError>
where
    F: FnOnce(&str) -> Result<(), GitError> + Send + 'static,
{
    validate_repository_id(repository_id)?;
    let Some(review) = stash_before else {
        return run_git_action(state, repository_id, GitAction::Mutation, operation)
            .await
            .map(|(repository, snapshot, ())| (repository, snapshot, None));
    };
    validate_object_id(&review.expected_head)?;
    let repository = state
        .repository(repository_id)
        .await
        .ok_or_else(|| repository_not_configured_error(repository_id))?;
    stash::mutate(state, repository_id, move |root| {
        let check = || {
            gitgui_core::git::operations::verify_checkout(
                root,
                &review.expected_head,
                review.expected_branch.as_deref(),
            )
        };
        check().map_err(git_operation_error)?;
        let ((), stash_issue) = gitgui_core::git::integration::with_temporary_stash(
            root,
            if pull { "Pull" } else { "Checkout" },
            !pull,
            || {
                check()?;
                operation(root)
            },
        )
        .map_err(git_operation_error)?;
        let snapshot = load_snapshot(&repository).map_err(|_| {
            applied_refresh_error(git_failure_error(
                "Repository snapshot could not be refreshed",
            ))
        })?;
        Ok((repository.summary, snapshot, stash_issue))
    })
    .await
}

async fn git_branch_list(
    request_id: String,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    let params = match parse_params::<GitBranchListParams>(params, "git.branch.list") {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };
    if let Err(error) = validate_repository_id(&params.repository_id) {
        return ResponseEnvelope::error(request_id, error);
    }

    match run_git_action(
        state,
        &params.repository_id,
        GitAction::Read,
        list_local_branches,
    )
    .await
    {
        Ok((repository, snapshot, names)) => {
            let current = snapshot.status.current_branch.as_deref();
            response_success(
                request_id,
                GitBranchListResult {
                    repository,
                    branches: names
                        .into_iter()
                        .map(|name| GitBranch {
                            current: current == Some(name.as_str()),
                            name,
                        })
                        .collect(),
                    snapshot,
                },
            )
        }
        Err(error) => ResponseEnvelope::error(request_id, error),
    }
}

async fn git_worktree_create(request_id: String, params: Value, state: &ServerState) -> ResponseEnvelope {
    let params = match parse_params::<gitgui_protocol::GitWorktreeCreateParams>(params, gitgui_protocol::METHOD_GIT_WORKTREE_CREATE) {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };
    if let Err(error) = validate_repository_id(&params.repository_id)
        .and_then(|_| validate_branch_argument(&params.source, "source"))
        .and_then(|_| params.name.as_deref().map(|name| validate_branch_argument(name, "name")).unwrap_or(Ok(()))) {
        return ResponseEnvelope::error(request_id, error);
    }
    match run_git_action(
        state,
        &params.repository_id,
        GitAction::Mutation,
        move |root| {
            gitgui_core::git::operations::create_worktree(
                root,
                &params.source,
                params.name.as_deref(),
            )
        },
    )
    .await
    {
        Ok((repository, snapshot, _)) => response_success(
            request_id,
            GitBranchCreateResult {
                repository,
                snapshot,
            },
        ),
        Err(error) => ResponseEnvelope::error(request_id, error),
    }
}

async fn git_branch_create(
    request_id: String,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    let params = match parse_params::<GitBranchCreateParams>(params, "git.branch.create") {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };
    if let Err(error) = validate_repository_id(&params.repository_id)
        .and_then(|_| validate_branch_argument(&params.name, "name"))
        .and_then(|_| {
            params
                .start_point
                .as_deref()
                .map(|start_point| validate_branch_argument(start_point, "startPoint"))
                .unwrap_or(Ok(()))
        })
    {
        return ResponseEnvelope::error(request_id, error);
    }

    match run_checkout_action(
        state,
        &params.repository_id,
        params.stash_before.filter(|_| params.checkout),
        false,
        move |root| {
            run_create_branch(
                root,
                &params.name,
                params.start_point.as_deref(),
                params.checkout,
            )
        },
    )
    .await
    {
        Ok((repository, snapshot, _)) => response_success(
            request_id,
            GitBranchCreateResult {
                repository,
                snapshot,
            },
        ),
        Err(error) => ResponseEnvelope::error(request_id, error),
    }
}

async fn git_tag_create(
    request_id: String,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    let params = match parse_params::<GitTagCreateParams>(params, METHOD_GIT_TAG_CREATE) {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };
    if let Err(error) = validate_repository_id(&params.repository_id)
        .and_then(|_| validate_branch_argument(&params.name, "name"))
        .and_then(|_| validate_object_id(&params.target))
        .and_then(|_| {
            if matches!(params.target.len(), 40 | 64) {
                Ok(())
            } else {
                Err(ProtocolError::new(
                    error_codes::INVALID_PARAMS,
                    "target must be a full commit object ID",
                ))
            }
        })
    {
        return ResponseEnvelope::error(request_id, error);
    }
    match run_git_action(
        state,
        &params.repository_id,
        GitAction::Mutation,
        move |root| run_create_tag(root, &params.name, &params.target),
    )
    .await
    {
        Ok((repository, snapshot, _)) => response_success(
            request_id,
            GitTagCreateResult {
                repository,
                snapshot,
            },
        ),
        Err(error) => ResponseEnvelope::error(request_id, error),
    }
}

async fn git_tag_delete(
    request_id: String,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    let params = match parse_params::<GitTagDeleteParams>(params, METHOD_GIT_TAG_DELETE) {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };
    if let Err(error) = validate_repository_id(&params.repository_id)
        .and_then(|_| validate_branch_argument(&params.name, "name"))
        .and_then(|_| {
            validate_full_object_id(
                &params.expected_object_id,
                "expectedObjectId must be a full nonzero object ID",
            )
        })
    {
        return ResponseEnvelope::error(request_id, error);
    }
    match run_git_action(
        state,
        &params.repository_id,
        GitAction::Mutation,
        move |root| run_delete_tag(root, &params.name, &params.expected_object_id),
    )
    .await
    {
        Ok((repository, snapshot, _)) => response_success(
            request_id,
            GitTagDeleteResult {
                repository,
                snapshot,
            },
        ),
        Err(error) => ResponseEnvelope::error(request_id, error),
    }
}

async fn git_tag_target(
    request_id: String,
    method: &str,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    let params = match parse_params::<GitTagTargetParams>(params, method) {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };
    if let Err(error) = validate_repository_id(&params.repository_id)
        .and_then(|_| validate_branch_argument(&params.name, "name"))
        .and_then(|_| {
            validate_full_object_id(
                &params.expected_object_id,
                "A full nonzero tag object ID is required",
            )
        })
    {
        return ResponseEnvelope::error(request_id, error);
    }
    if method == METHOD_GIT_TAG_DETAILS {
        let Some(repository) = state.repository(&params.repository_id).await else {
            return repository_not_configured(request_id, &params.repository_id);
        };
        return match spawn_blocking(move || {
            ensure_checkout_root(&repository.operation_path)?;
            gitgui_core::git::tag_operations::details(
                &repository.operation_path,
                &params.name,
                &params.expected_object_id,
            )
        })
        .await
        {
            Ok(Ok(details)) => response_success(
                request_id,
                GitTagDetails {
                    annotated: details.annotated,
                    message: details.message,
                    tagger: details.tagger,
                    timestamp: details.timestamp,
                    has_signature: details.has_signature,
                },
            ),
            Ok(Err(error)) => ResponseEnvelope::error(request_id, git_operation_error(error)),
            Err(_) => git_failure(request_id, "Tag details worker failed"),
        };
    }
    let checkout = method == METHOD_GIT_TAG_CHECKOUT;
    match run_checkout_action(
        state,
        &params.repository_id,
        params.stash_before.filter(|_| checkout),
        false,
        move |root| {
            if checkout {
                gitgui_core::git::tag_operations::checkout(
                    root,
                    &params.name,
                    &params.expected_object_id,
                )
            } else {
                gitgui_core::git::tag_operations::push_tag(
                    root,
                    &params.name,
                    &params.expected_object_id,
                )
            }
        },
    )
    .await
    {
        Ok((repository, snapshot, _)) => response_success(
            request_id,
            GitTagMutationResult {
                repository,
                snapshot,
            },
        ),
        Err(error) => ResponseEnvelope::error(request_id, error),
    }
}

async fn git_tag_apply_fetch(
    request_id: String,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    let params = match parse_params::<GitTagApplyFetchParams>(params, METHOD_GIT_TAG_APPLY_FETCH) {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };
    if let Err(error) = validate_repository_id(&params.repository_id) {
        return ResponseEnvelope::error(request_id, error);
    }
    let conflicts = params
        .conflicts
        .into_iter()
        .map(
            |conflict| gitgui_core::git::tag_operations::TagFetchConflict {
                name: conflict.name,
                local_object_id: conflict.local_object_id,
                remote_object_id: conflict.remote_object_id,
            },
        )
        .collect::<Vec<_>>();
    match run_git_action(
        state,
        &params.repository_id,
        GitAction::Mutation,
        move |root| gitgui_core::git::tag_operations::apply_fetched_tags(root, &conflicts),
    )
    .await
    {
        Ok((repository, snapshot, _)) => response_success(
            request_id,
            GitTagMutationResult {
                repository,
                snapshot,
            },
        ),
        Err(error) => ResponseEnvelope::error(request_id, error),
    }
}

async fn git_commit_checkout(
    request_id: String,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    let params = match parse_params::<gitgui_protocol::GitCommitCheckoutParams>(
        params,
        gitgui_protocol::METHOD_GIT_COMMIT_CHECKOUT,
    ) {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };
    if let Err(error) = validate_repository_id(&params.repository_id).and_then(|_| validate_object_id(&params.commit_hash)) {
        return ResponseEnvelope::error(request_id, error);
    }
    match run_checkout_action(
        state,
        &params.repository_id,
        params.stash_before,
        false,
        move |root| gitgui_core::git::operations::checkout_commit(root, &params.commit_hash),
    )
    .await
    {
        Ok((repository, snapshot, _)) => response_success(
            request_id,
            GitBranchSwitchResult {
                repository,
                snapshot,
            },
        ),
        Err(error) => ResponseEnvelope::error(request_id, error),
    }
}

async fn git_branch_switch(
    request_id: String,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    let params = match parse_params::<GitBranchSwitchParams>(params, "git.branch.switch") {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };
    if let Err(error) = validate_repository_id(&params.repository_id)
        .and_then(|_| validate_branch_argument(&params.name, "name"))
    {
        return ResponseEnvelope::error(request_id, error);
    }

    match run_checkout_action(
        state,
        &params.repository_id,
        params.stash_before,
        false,
        move |root| run_switch_branch(root, &params.name, params.merge),
    )
    .await
    {
        Ok((repository, snapshot, _)) => response_success(
            request_id,
            GitBranchSwitchResult {
                repository,
                snapshot,
            },
        ),
        Err(error) => ResponseEnvelope::error(request_id, error),
    }
}

async fn git_branch_mutation(
    request_id: String,
    method: &str,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    use gitgui_core::git::operations::{delete_branch, rename_branch, BranchDeleteOutcome};
    let result: Result<Value, ProtocolError> = async {
        if method == METHOD_GIT_BRANCH_RESTORE {
            use gitgui_core::git::operations::{restore_branch, DeletedBranch};
            let p = parse_params::<gitgui_protocol::GitBranchRestoreParams>(params, method)?;
            let recovery = p.recovery;
            validate_branch_argument(&recovery.name, "name")?;
            validate_full_object_id(&recovery.target, "Expected a full branch recovery commit ID")?;
            for path in &recovery.worktree_paths {
                validate_optional_text(path, "worktreePath", 32768)?;
            }
            reviewed_git_operation(state, &p.repository_id, move |root| {
                restore_branch(root, &DeletedBranch {
                    name: recovery.name,
                    target: recovery.target,
                    deleted_at_ms: recovery.deleted_at_ms,
                    worktree_paths: recovery.worktree_paths,
                })
            }).await?;
        } else if method == METHOD_GIT_BRANCH_RENAME {
            let p = parse_params::<gitgui_protocol::GitBranchRenameParams>(params, method)?;
            validate_branch_argument(&p.name, "name")?;
            validate_branch_argument(&p.new_name, "newName")?;
            validate_object_id(&p.expected_target)?;
            reviewed_git_operation(state, &p.repository_id, move |root| {
                rename_branch(root, &p.name, &p.new_name, &p.expected_target)
            })
            .await?;
        } else {
            let p = parse_params::<gitgui_protocol::GitBranchDeleteParams>(params, method)?;
            validate_branch_argument(&p.name, "name")?;
            validate_object_id(&p.expected_target)?;
            let outcome = reviewed_git_operation(state, &p.repository_id, move |root| {
                delete_branch(root, &p.name, &p.expected_target, p.force)
            })
            .await?;
            if let BranchDeleteOutcome::DeletedWithWarning(message) = outcome {
                return Err(applied_refresh_error(git_failure_error(&message)));
            }
            if outcome == BranchDeleteOutcome::NotMerged {
                return Err(ProtocolError::new(
                    error_codes::BRANCH_NOT_MERGED,
                    "This branch contains commits that are not fully merged. Deleting it may make that work difficult to recover.",
                ));
            }
        }
        Ok(Value::Null)
    }
    .await;
    match result {
        Ok(value) => response_success(request_id, value),
        Err(error) => ResponseEnvelope::error(request_id, error),
    }
}

async fn git_worktree_remove(
    request_id: String,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    use gitgui_core::git::worktrees::{remove_with_stash, RemoveOutcome};
    use gitgui_protocol::{GitWorktreeRemoveParams, GitWorktreeRemoveResult};
    let result: Result<GitWorktreeRemoveResult, ProtocolError> = async {
        let p = parse_params::<GitWorktreeRemoveParams>(params, METHOD_GIT_WORKTREE_REMOVE)?;
        validate_repository_id(&p.repository_id)?;
        validate_object_id(&p.expected_head)?;
        validate_optional_text(&p.worktree_path, "worktreePath", 32768)?;
        if p.worktree_path.is_empty() || !Path::new(&p.worktree_path).is_absolute() {
            return Err(ProtocolError::new(
                error_codes::INVALID_PARAMS,
                "worktreePath must be an absolute path",
            ));
        }
        if let Some(branch) = &p.expected_branch {
            validate_branch_argument(branch, "expectedBranch")?;
        }
        let repository = state
            .repository(&p.repository_id)
            .await
            .ok_or_else(|| repository_not_configured_error(&p.repository_id))?;
        let target_key = path_key(&canonicalize_path(&p.worktree_path));
        let removed_ids: Vec<_> = state
            .repository_summaries()
            .await
            .into_iter()
            .filter(|entry| path_key(&canonicalize_path(&entry.root)) == target_key)
            .map(|entry| entry.id)
            .collect();
        // A worktree may also be an open catalog repository. Hold both locks
        // in a stable order so its in-flight Git operations finish first.
        let mut lock_ids = removed_ids.clone();
        lock_ids.push(p.repository_id.clone());
        lock_ids.sort();
        lock_ids.dedup();
        let mut guards = Vec::new();
        for id in lock_ids {
            guards.push(state.git_mutation_lock(&id).await.lock_owned().await);
        }
        let save = p.stash_before.unwrap_or(false);
        let execute = move |root: &str| {
            let outcome = remove_with_stash(
                root,
                &p.worktree_path,
                &p.expected_head,
                p.expected_branch.as_deref(),
                p.delete_branch,
                p.force_branch_deletion,
                save,
            )
            .map_err(git_operation_error)?;
            Ok((guards, outcome))
        };
        let (_guards, outcome) = if save {
            stash::mutate_locked(state, repository, execute).await?
        } else {
            let shared = stash::lock_common(state, &repository.operation_path).await?;
            spawn_blocking(move || {
                let _shared = shared.check(&repository.operation_path)?;
                ensure_checkout_root(&repository.operation_path).map_err(git_operation_error)?;
                execute(&repository.operation_path)
            })
            .await
            .map_err(|_| git_failure_error("Worktree removal worker failed"))??
        };
        let (branch_deleted, mut warning) = match outcome {
            RemoveOutcome::NotMerged => {
                return Err(ProtocolError::new(
                    error_codes::BRANCH_NOT_MERGED,
                    "This branch contains unmerged commits. The worktree has not been removed.",
                ));
            }
            RemoveOutcome::Removed {
                branch_deleted,
                warning,
            } => (branch_deleted, warning),
        };
        for id in &removed_ids {
            if state.remove_repository(id).await.is_err() {
                let message = "Worktree removed; the repository catalog could not be saved.";
                warning = Some(match warning {
                    Some(prior) => format!("{prior} {message}"),
                    None => message.to_string(),
                });
            }
        }
        Ok(GitWorktreeRemoveResult {
            branch_deleted,
            removed_repository_ids: removed_ids,
            warning,
        })
    }
    .await;
    match result {
        Ok(outcome) => response_success(request_id, outcome),
        Err(error) => ResponseEnvelope::error(request_id, error),
    }
}

async fn git_stash_push(
    request_id: String,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    let params = match parse_params::<GitStashPushParams>(params, "git.stash.push") {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };
    if let Err(error) = validate_repository_id(&params.repository_id).and_then(|_| {
        params
            .message
            .as_deref()
            .map(|message| validate_optional_text(message, "message", 4096))
            .unwrap_or(Ok(()))
    }) {
        return ResponseEnvelope::error(request_id, error);
    }

    match stash::legacy_action(state, &params.repository_id, move |root| {
        run_stash_push(root, params.message.as_deref(), params.include_untracked)
    })
    .await
    {
        Ok((repository, snapshot, created)) => response_success(
            request_id,
            GitStashPushResult {
                no_changes: (!created).then_some(true),
                repository,
                snapshot,
            },
        ),
        Err(error) => ResponseEnvelope::error(request_id, error),
    }
}

async fn git_stash_pop(request_id: String, params: Value, state: &ServerState) -> ResponseEnvelope {
    let params = match parse_params::<GitStashPopParams>(params, "git.stash.pop") {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };
    match stash::legacy_action(state, &params.repository_id, run_stash_pop).await {
        Ok((repository, snapshot, _)) => response_success(
            request_id,
            GitStashPopResult {
                repository,
                snapshot,
            },
        ),
        Err(error) => ResponseEnvelope::error(request_id, error),
    }
}

enum GitAction {
    Read,
    Mutation,
}

async fn run_git_action<T, F>(
    state: &ServerState,
    repository_id: &str,
    action: GitAction,
    operation: F,
) -> Result<(RepositorySummary, RepositorySnapshot, T), ProtocolError>
where
    T: Send + 'static,
    F: FnOnce(&str) -> Result<T, GitError> + Send + 'static,
{
    let cache_generation = state.stash_cache.generation();
    let repository = state
        .repository(repository_id)
        .await
        .ok_or_else(|| repository_not_configured_error(repository_id))?;
    let lock = state.git_mutation_lock(repository_id).await;
    let guard = lock.lock_owned().await;
    let operation_path = repository.operation_path.clone();
    let shared = match action {
        GitAction::Read => None,
        GitAction::Mutation => Some(stash::lock_common(state, &operation_path).await?),
    };
    let (_guard, result) = spawn_blocking(move || {
        let _shared = shared.map(|guard| guard.check(&operation_path)).transpose()?;
        let result = ensure_checkout_root(&operation_path).and_then(|_| operation(&operation_path));
        Ok::<_, ProtocolError>((guard, result))
    })
    .await
    .map_err(|error| {
        warn!(error = %error, "Git operation worker failed");
        git_failure_error("Git operation worker failed")
    })??;
    let value = result.map_err(|error| {
        warn!(error = %error.message, "Git operation failed");
        git_operation_error(error)
    })?;
    let snapshot_repository = repository.clone();
    let refresh_error = |error| match action {
        GitAction::Read => error,
        GitAction::Mutation => applied_refresh_error(error),
    };
    let mut snapshot = spawn_blocking(move || load_snapshot(&snapshot_repository))
        .await
        .map_err(|error| {
            warn!(error = %error, "repository refresh worker failed");
            git_failure_error("repository snapshot refresh failed")
        })
        .map_err(refresh_error)?
        .map_err(|error| match error {
            RepositoryLoadError::NotFound => repository_not_found_error(),
            RepositoryLoadError::Git(error) => {
                warn!(error = %error.message, "Git snapshot refresh failed");
                git_failure_error("repository snapshot could not be refreshed")
            }
        })
        .map_err(refresh_error)?;
    state
        .prepare_stashes(&repository, &mut snapshot, cache_generation)
        .await;
    Ok((repository.summary, snapshot, value))
}

async fn git_commit_files(
    request_id: String,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    let params = match parse_params::<CommitFilesParams>(params, "git.commit_files") {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };
    if let Err(error) = validate_repository_id(&params.repository_id) {
        return ResponseEnvelope::error(request_id, error);
    }
    if let Err(error) = validate_object_id(&params.commit_hash) {
        return ResponseEnvelope::error(request_id, error);
    }
    let Some(repository) = state.repository(&params.repository_id).await else {
        return repository_not_configured(request_id, &params.repository_id);
    };
    let cache = state.cache.clone();
    let commit_hash = params.commit_hash;
    match spawn_blocking(move || {
        ensure_checkout_root(&repository.operation_path)?;
        load_commit_files_cached(&cache, &repository.operation_path, &commit_hash)
    })
    .await
    {
        Ok(Ok(files)) => response_success(
            request_id,
            CommitFilesResult {
                files: files.into_iter().map(protocol_commit_file).collect(),
            },
        ),
        Ok(Err(error)) => {
            warn!(error = %error.message, "commit file list operation failed");
            git_failure(request_id, "commit files could not be loaded")
        }
        Err(error) => {
            warn!(error = %error, "commit file list worker failed");
            git_failure(request_id, "commit file list worker failed")
        }
    }
}

async fn git_commit_working_tree_files(
    request_id: String,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    let params =
        match parse_params::<CommitWorkingTreeFilesParams>(params, "git.commit_working_tree_files")
        {
            Ok(params) => params,
            Err(error) => return ResponseEnvelope::error(request_id, error),
        };
    if let Err(error) = validate_repository_id(&params.repository_id) {
        return ResponseEnvelope::error(request_id, error);
    }
    if let Err(error) = validate_object_id(&params.commit_hash) {
        return ResponseEnvelope::error(request_id, error);
    }
    let Some(repository) = state.repository(&params.repository_id).await else {
        return repository_not_configured(request_id, &params.repository_id);
    };
    let result = spawn_blocking(move || {
        ensure_checkout_root(&repository.operation_path)?;
        load_core_commit_working_tree_files(&repository.operation_path, &params.commit_hash)
    })
    .await;
    match result {
        Ok(Ok(files)) => response_success(
            request_id,
            CommitFilesResult {
                files: files.into_iter().map(protocol_commit_file).collect(),
            },
        ),
        Ok(Err(error)) => {
            warn!(error = %error.message, "commit working-tree file list failed");
            git_failure(request_id, "comparison files could not be loaded")
        }
        Err(error) => {
            warn!(error = %error, "commit working-tree file worker failed");
            git_failure(request_id, "comparison file worker failed")
        }
    }
}

async fn git_commit_working_tree_file_diff(
    request_id: String,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    let params = match parse_params::<CommitWorkingTreeFileDiffParams>(
        params,
        "git.commit_working_tree_file_diff",
    ) {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };
    if let Err(error) = validate_repository_id(&params.repository_id) {
        return ResponseEnvelope::error(request_id, error);
    }
    if let Err(error) = validate_object_id(&params.commit_hash) {
        return ResponseEnvelope::error(request_id, error);
    }
    if let Err(error) = validate_relative_file_path(&params.file_path) {
        return ResponseEnvelope::error(request_id, error);
    }
    let Some(repository) = state.repository(&params.repository_id).await else {
        return repository_not_configured(request_id, &params.repository_id);
    };
    let result = spawn_blocking(move || {
        ensure_checkout_root(&repository.operation_path)?;
        let files =
            load_core_commit_working_tree_files(&repository.operation_path, &params.commit_hash)?;
        let Some(file) = find_commit_file(&files, &params.file_path) else {
            return Ok(None);
        };
        load_core_commit_working_tree_file_diff(
            &repository.operation_path,
            &params.commit_hash,
            &file,
        )
        .map(Some)
    })
    .await;
    match result {
        Ok(Ok(Some(diff))) => response_success(
            request_id,
            FileDiffResult {
                diff: protocol_diff(diff),
                hunk_context_id: None,
                hunk_error: None,
            },
        ),
        Ok(Ok(None)) => invalid_params(request_id, "file is not part of this comparison"),
        Ok(Err(error)) => {
            warn!(error = %error.message, "commit working-tree file diff failed");
            git_failure(request_id, "comparison diff could not be loaded")
        }
        Err(error) => {
            warn!(error = %error, "commit working-tree diff worker failed");
            git_failure(request_id, "comparison diff worker failed")
        }
    }
}

async fn git_commit_file_diff(
    request_id: String,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    let params =
        match parse_params::<gitgui_protocol::CommitFileDiffParams>(params, "git.commit_file_diff")
        {
            Ok(params) => params,
            Err(error) => return ResponseEnvelope::error(request_id, error),
        };
    if let Err(error) = validate_repository_id(&params.repository_id) {
        return ResponseEnvelope::error(request_id, error);
    }
    if let Err(error) = validate_commit_diff_target(
        &params.commit_hash,
        params.parent_hash.as_deref(),
        &params.file_path,
    ) {
        return ResponseEnvelope::error(request_id, error);
    }
    let Some(repository) = state.repository(&params.repository_id).await else {
        return repository_not_configured(request_id, &params.repository_id);
    };
    let cache = state.cache.clone();
    let commit_hash = params.commit_hash;
    let parent_hash = params.parent_hash;
    let file_path = params.file_path;
    match spawn_blocking(move || {
        load_commit_diff(
            &cache,
            &repository.operation_path,
            &commit_hash,
            parent_hash.as_deref(),
            &file_path,
        )
    })
    .await
    {
        Ok(Ok(diff)) => response_success(
            request_id,
            FileDiffResult {
                diff: protocol_diff(diff),
                hunk_context_id: None,
                hunk_error: None,
            },
        ),
        Ok(Err(FileDiffLoadError::MissingFile)) => invalid_params(
            request_id,
            "filePath is not present in the requested commit",
        ),
        Ok(Err(FileDiffLoadError::Git(error))) => {
            warn!(error = %error.message, "commit file diff operation failed");
            git_failure(request_id, "commit file diff could not be loaded")
        }
        Err(error) => {
            warn!(error = %error, "commit file diff worker failed");
            git_failure(request_id, "commit file diff worker failed")
        }
    }
}

async fn git_working_tree_file_diff(
    request_id: String,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    let params = match parse_params::<gitgui_protocol::WorkingTreeFileDiffParams>(
        params,
        "git.working_tree_file_diff",
    ) {
        Ok(params) => params,
        Err(error) => return ResponseEnvelope::error(request_id, error),
    };
    if let Err(error) = validate_repository_id(&params.repository_id) {
        return ResponseEnvelope::error(request_id, error);
    }
    if let Some(head_hash) = params.head_hash.as_deref() {
        if let Err(error) = validate_object_id(head_hash) {
            return ResponseEnvelope::error(request_id, error);
        }
    }
    if let Err(error) = validate_relative_file_path(&params.file_path) {
        return ResponseEnvelope::error(request_id, error);
    }
    let Some(repository) = state.repository(&params.repository_id).await else {
        return repository_not_configured(request_id, &params.repository_id);
    };
    let file_path = params.file_path;
    let head_hash = params.head_hash;
    let staged = params.staged;
    let prepare_hunks = params.prepare_hunks.unwrap_or(false);
    let cache = state.hunk_cache.clone();
    let lock = if prepare_hunks {
        Some(state.git_mutation_lock(&params.repository_id).await)
    } else {
        None
    };
    let _guard = match lock.as_ref() {
        Some(lock) => Some(lock.lock().await),
        None => None,
    };
    match spawn_blocking(move || {
        ensure_checkout_root(&repository.operation_path)?;
        if prepare_hunks {
            let (diff, context) = gitgui_core::git::working_tree::load_working_tree_file_view(
                &repository.operation_path,
                head_hash.as_deref(),
                &file_path,
                staged,
            )?;
            let (hunk_context_id, hunk_error) = match context {
                Ok(context) => {
                    let id = context.id();
                    if let Ok(mut cache) = cache.lock() {
                        cache.insert(&repository.operation_path, context, None);
                    }
                    (Some(id), None)
                }
                Err(error) => (None, Some(error.message)),
            };
            return Ok(FileDiffResult {
                diff: protocol_diff(diff),
                hunk_context_id,
                hunk_error,
            });
        }
        let status = load_repository_status_from_root(&repository.operation_path)?;
        let file = gitgui_core::git::working_tree::describe_change(
            status.file_for_diff(&file_path, staged),
            &file_path,
        );
        load_core_working_tree_file_diff(
            &repository.operation_path,
            head_hash.as_deref().or(status.head_oid.as_deref()),
            &file,
            staged,
        )
        .map(|diff| FileDiffResult {
            diff: protocol_diff(diff),
            hunk_context_id: None,
            hunk_error: None,
        })
    })
    .await
    {
        Ok(Ok(result)) => response_success(request_id, result),
        Ok(Err(error)) => {
            warn!(error = %error.message, "working tree file diff operation failed");
            git_failure(request_id, "working tree file diff could not be loaded")
        }
        Err(error) => {
            warn!(error = %error, "working tree file diff worker failed");
            git_failure(request_id, "working tree file diff worker failed")
        }
    }
}

async fn git_prefetch_commit_files(
    request_id: String,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    let params =
        match parse_params::<PrefetchCommitFilesParams>(params, "git.prefetch_commit_files") {
            Ok(params) => params,
            Err(error) => return ResponseEnvelope::error(request_id, error),
        };
    if params.commit_hashes.len() > MAX_PREFETCH_COMMIT_HASHES {
        return invalid_params(request_id, "commitHashes exceeds the prefetch limit");
    }
    if let Err(error) = validate_repository_id(&params.repository_id) {
        return ResponseEnvelope::error(request_id, error);
    }
    for hash in &params.commit_hashes {
        if let Err(error) = validate_object_id(hash) {
            return ResponseEnvelope::error(request_id, error);
        }
    }
    let Some(repository) = state.repository(&params.repository_id).await else {
        return repository_not_configured(request_id, &params.repository_id);
    };
    let cache = state.cache.clone();
    // Prefetch is a hint. One target bounds non-cancellable blocking work and
    // avoids warming more full diffs than the user is likely to open.
    let mut hashes = params.commit_hashes;
    hashes.truncate(PREFETCH_BATCH_SIZE);
    let count = hashes.len() as u32;
    match spawn_blocking(move || {
        ensure_checkout_root(&repository.operation_path)?;
        for hash in &hashes {
            load_commit_files_cached(&cache, &repository.operation_path, hash)?;
        }
        Ok::<(), GitError>(())
    })
    .await
    {
        Ok(Ok(())) => response_success(
            request_id,
            PrefetchCommitFilesResult {
                accepted: true,
                count,
            },
        ),
        Ok(Err(error)) => {
            warn!(error = %error.message, "commit file prefetch failed");
            git_failure(request_id, "commit file prefetch could not be completed")
        }
        Err(error) => {
            warn!(error = %error, "commit file prefetch worker failed");
            git_failure(request_id, "commit file prefetch worker failed")
        }
    }
}

async fn git_prefetch_commit_diffs(
    request_id: String,
    params: Value,
    state: &ServerState,
) -> ResponseEnvelope {
    let params =
        match parse_params::<PrefetchCommitDiffsParams>(params, "git.prefetch_commit_diffs") {
            Ok(params) => params,
            Err(error) => return ResponseEnvelope::error(request_id, error),
        };
    if params.targets.len() > MAX_PREFETCH_COMMIT_DIFF_TARGETS {
        return invalid_params(request_id, "targets exceeds the prefetch limit");
    }
    if let Err(error) = validate_repository_id(&params.repository_id) {
        return ResponseEnvelope::error(request_id, error);
    }
    for target in &params.targets {
        if let Err(error) = validate_commit_diff_target(
            &target.commit_hash,
            target.parent_hash.as_deref(),
            &target.file_path,
        ) {
            return ResponseEnvelope::error(request_id, error);
        }
    }
    let Some(repository) = state.repository(&params.repository_id).await else {
        return repository_not_configured(request_id, &params.repository_id);
    };
    let cache = state.cache.clone();
    let mut targets = params.targets;
    targets.truncate(PREFETCH_BATCH_SIZE);
    match spawn_blocking(move || {
        // A missing file or Git failure affects only the count for this hint.
        targets
            .into_iter()
            .filter(|target| {
                load_commit_diff(
                    &cache,
                    &repository.operation_path,
                    &target.commit_hash,
                    target.parent_hash.as_deref(),
                    &target.file_path,
                )
                .is_ok()
            })
            .count() as u32
    })
    .await
    {
        Ok(count) => response_success(
            request_id,
            PrefetchCommitDiffsResult {
                accepted: true,
                count,
            },
        ),
        Err(error) => {
            warn!(error = %error, "commit diff prefetch worker failed");
            git_failure(request_id, "commit diff prefetch worker failed")
        }
    }
}

fn parse_params<T: DeserializeOwned>(params: Value, method: &str) -> Result<T, ProtocolError> {
    serde_json::from_value(params).map_err(|_| {
        ProtocolError::new(
            error_codes::INVALID_PARAMS,
            format!("{method} params are invalid"),
        )
    })
}

fn validate_repository_id(repository_id: &str) -> Result<(), ProtocolError> {
    if repository_id.trim().is_empty() || repository_id.len() > 512 {
        return Err(ProtocolError::new(
            error_codes::INVALID_PARAMS,
            "repositoryId must be a non-empty server-issued identifier",
        ));
    }
    Ok(())
}

fn validate_object_id(hash: &str) -> Result<(), ProtocolError> {
    if !(4..=64).contains(&hash.len()) || !hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(ProtocolError::new(
            error_codes::INVALID_PARAMS,
            "commit and parent hashes must be hexadecimal object IDs",
        ));
    }
    Ok(())
}

fn validate_full_object_id(hash: &str, message: &str) -> Result<(), ProtocolError> {
    validate_object_id(hash)?;
    if !matches!(hash.len(), 40 | 64) || hash.bytes().all(|byte| byte == b'0') {
        return Err(ProtocolError::new(error_codes::INVALID_PARAMS, message));
    }
    Ok(())
}

fn validate_commit_diff_target(
    commit: &str,
    parent: Option<&str>,
    path: &str,
) -> Result<(), ProtocolError> {
    validate_object_id(commit)?;
    if let Some(hash) = parent {
        validate_object_id(hash)?;
    }
    validate_relative_file_path(path)
}

fn validate_relative_file_path(path: &str) -> Result<(), ProtocolError> {
    if path.trim().is_empty() || path.len() > 32_768 {
        return Err(ProtocolError::new(
            error_codes::INVALID_PARAMS,
            "filePath must be a non-empty repository-relative path",
        ));
    }
    let path_object = Path::new(path);
    let has_cross_platform_prefix = path.starts_with('/')
        || path.starts_with('\\')
        || path.as_bytes().get(1).is_some_and(|byte| *byte == b':');
    let has_parent_segment = path.split(['/', '\\']).any(|segment| segment == "..");
    if path.bytes().any(|byte| byte.is_ascii_control())
        || has_cross_platform_prefix
        || has_parent_segment
        || path.split(['/', '\\']).any(|segment| segment == ".git")
        || path_object.components().any(|component| {
            matches!(
                component,
                Component::Prefix(_) | Component::RootDir | Component::ParentDir
            )
        })
    {
        return Err(ProtocolError::new(
            error_codes::INVALID_PARAMS,
            "filePath must not be absolute, prefixed, or contain parent traversal",
        ));
    }
    Ok(())
}

fn validate_git_paths(paths: &[String]) -> Result<(), ProtocolError> {
    if paths.len() > 4096 {
        return Err(ProtocolError::new(
            error_codes::INVALID_PARAMS,
            "paths contains too many entries",
        ));
    }
    for path in paths {
        validate_relative_file_path(path)?;
    }
    Ok(())
}

fn validate_commit_message(summary: &str, description: Option<&str>) -> Result<(), ProtocolError> {
    validate_commit_text(summary, "summary", 4096)?;
    validate_optional_text(description.unwrap_or_default(), "description", 64 * 1024)
}

fn validate_commit_text(value: &str, field: &str, max_length: usize) -> Result<(), ProtocolError> {
    if value.trim().is_empty() || value.len() > max_length || value.bytes().any(|byte| byte == 0) {
        return Err(ProtocolError::new(
            error_codes::INVALID_PARAMS,
            format!("{field} must be non-empty and no longer than {max_length} bytes"),
        ));
    }
    if value.contains('\r') || value.contains('\n') {
        return Err(ProtocolError::new(
            error_codes::INVALID_PARAMS,
            format!("{field} must be a single line"),
        ));
    }
    Ok(())
}

fn validate_optional_text(
    value: &str,
    field: &str,
    max_length: usize,
) -> Result<(), ProtocolError> {
    if value.len() > max_length || value.bytes().any(|byte| byte == 0) {
        return Err(ProtocolError::new(
            error_codes::INVALID_PARAMS,
            format!("{field} is too long or contains invalid characters"),
        ));
    }
    Ok(())
}

fn validate_branch_argument(value: &str, field: &str) -> Result<(), ProtocolError> {
    if value.trim().is_empty()
        || value.len() > 1024
        || value.starts_with('-')
        || value.bytes().any(|byte| byte.is_ascii_control())
    {
        return Err(ProtocolError::new(
            error_codes::INVALID_PARAMS,
            format!("{field} is not a valid Git reference argument"),
        ));
    }
    Ok(())
}

fn validate_repository_name(value: &str) -> Result<(), ProtocolError> {
    if value.trim().is_empty()
        || value.len() > 255
        || value == "."
        || value == ".."
        || value.bytes().any(|byte| byte.is_ascii_control())
        || value.contains(['/', '\\', ':'])
    {
        return Err(ProtocolError::new(
            error_codes::INVALID_PARAMS,
            "name must be a single valid folder name",
        ));
    }
    Ok(())
}

fn build_commit_message(summary: &str, description: Option<&str>) -> String {
    let summary = summary.trim();
    match description
        .map(str::trim)
        .filter(|description| !description.is_empty())
    {
        Some(description) => format!("{summary}\n\n{description}\n"),
        None => format!("{summary}\n"),
    }
}

fn invalid_params(request_id: String, message: &str) -> ResponseEnvelope {
    ResponseEnvelope::error(
        request_id,
        ProtocolError::new(error_codes::INVALID_PARAMS, message),
    )
}

fn internal_error(request_id: String, message: &str) -> ResponseEnvelope {
    ResponseEnvelope::error(
        request_id,
        ProtocolError::new(error_codes::INTERNAL, message),
    )
}

fn git_failure(request_id: String, message: &str) -> ResponseEnvelope {
    ResponseEnvelope::error(request_id, git_failure_error(message))
}

fn git_failure_error(message: &str) -> ProtocolError {
    ProtocolError::new(error_codes::GIT_OPERATION_FAILED, message)
}

fn git_operation_error(error: GitError) -> ProtocolError {
    let mut details = serde_json::Map::new();
    if !error.stderr.trim().is_empty() {
        details.insert("stderr".to_string(), Value::String(error.stderr));
    }
    if let Some(status) = error.status {
        details.insert("status".to_string(), Value::from(status));
    }

    if details.is_empty() {
        ProtocolError::new(error_codes::GIT_OPERATION_FAILED, error.message)
    } else {
        ProtocolError::with_details(
            error_codes::GIT_OPERATION_FAILED,
            error.message,
            Value::Object(details),
        )
    }
}

fn repository_not_found(request_id: String) -> ResponseEnvelope {
    ResponseEnvelope::error(request_id, repository_not_found_error())
}

fn repository_not_found_error() -> ProtocolError {
    ProtocolError::new(
        error_codes::REPOSITORY_NOT_FOUND,
        "configured repository could not be found or is no longer a Git repository",
    )
}

fn repository_not_configured(request_id: String, repository_id: &str) -> ResponseEnvelope {
    ResponseEnvelope::error(request_id, repository_not_configured_error(repository_id))
}

fn repository_not_configured_error(repository_id: &str) -> ProtocolError {
    ProtocolError::with_details(
        error_codes::REPOSITORY_NOT_CONFIGURED,
        "repository is not configured on this host",
        json!({ "repositoryId": repository_id }),
    )
}

fn response_success<T: Serialize>(id: String, result: T) -> ResponseEnvelope {
    ResponseEnvelope::success(id.clone(), result)
        .unwrap_or_else(|_| internal_error(id, "unable to serialize server response"))
}

struct ServerState {
    info: ServerInfo,
    is_loopback: bool,
    work: Arc<local_control::WorkGate>,
    sockets: Arc<local_control::WorkGate>,
    stopping: tokio::sync::watch::Sender<bool>,
    started_at: SystemTime,
    lifecycle: RwLock<ServerLifecycle>,
    repositories: RwLock<Vec<ConfiguredRepository>>,
    catalog_mutation: Mutex<()>,
    metadata_slots: Arc<tokio::sync::Semaphore>,
    git_mutation_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    common_mutation_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    repository_events: broadcast::Sender<gitgui_protocol::OrderedEventEnvelope>,
    repository_event_sequence: std::sync::Mutex<u64>,
    data_dir: Option<PathBuf>,
    cache: SharedCommitFilesCache,
    stash_cache: Arc<gitgui_core::git::stash_inspection_cache::StashInspectionCache>,
    stash_preparation: Arc<stash_preparation::Preparation>,
    hunk_cache: SharedHunkReviewCache,
    auth: AuthStore,
    allowed_origins: Vec<String>,
    dev_url: Option<String>,
}

#[derive(Clone, Debug)]
struct ConfiguredRepository {
    summary: RepositorySummary,
    operation_path: String,
    metadata: Arc<Mutex<repository_metadata::Cached>>,
}

// Do not label inaccessible directories as missing: a permission or I/O error
// needs its own normal failure handling and may be temporary.
fn directory_missing(path: &str) -> bool {
    match fs::metadata(path) {
        Ok(metadata) => !metadata.is_dir(),
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
    }
}

#[derive(Debug)]
enum RepositoryLoadError {
    NotFound,
    Git(GitError),
}

#[derive(Debug)]
enum CreateRepositoryError {
    ParentNotFound,
    AlreadyExists,
    Filesystem,
    Git(GitError),
}

#[derive(Debug)]
enum FileDiffLoadError {
    MissingFile,
    Git(GitError),
}

impl ServerState {
    async fn prepare_stashes(
        &self,
        repository: &ConfiguredRepository,
        snapshot: &mut RepositorySnapshot,
        cache_generation: u64,
    ) {
        // Keep catalog membership stable only for the short enqueue operation;
        // an old snapshot must not recreate work after removal/re-registration.
        let catalog = self.repositories.read().await;
        if self.stash_cache.generation() != cache_generation
            || !catalog.iter().any(|current| {
                current.summary.id == repository.summary.id
                    && current.operation_path == repository.operation_path
            })
        {
            return;
        }
        snapshot.stashes.retain(|stash| {
            !self
                .stash_cache
                .is_rejected(&repository.operation_path, &stash.hash)
        });
        self.stash_preparation
            .snapshot(repository, &snapshot.stashes, cache_generation);
    }

    fn new(
        config: &ServerConfig,
        local_addr: SocketAddr,
        repositories: Vec<ConfiguredRepository>,
    ) -> Self {
        let actual_capabilities = implemented_capabilities();
        let mut advertised = std::collections::HashSet::new();
        let capabilities = config
            .capabilities
            .iter()
            .filter(|capability| {
                actual_capabilities
                    .iter()
                    .any(|actual| actual == *capability)
                    && advertised.insert((*capability).clone())
            })
            .cloned()
            .collect();
        Self {
            info: ServerInfo {
                server_id: config.server_id.clone(),
                environment_id: config.server_id.clone(),
                protocol_version: PROTOCOL_VERSION,
                server_version: config.server_version.clone(),
                bind_address: local_addr.to_string(),
                capabilities,
            },
            is_loopback: local_addr.ip().is_loopback(),
            work: Arc::default(),
            sockets: Arc::default(),
            stopping: tokio::sync::watch::channel(false).0,
            started_at: SystemTime::now(),
            lifecycle: RwLock::new(ServerLifecycle::Ready),
            repositories: RwLock::new(repositories),
            catalog_mutation: Mutex::new(()),
            metadata_slots: Arc::new(tokio::sync::Semaphore::new(
                repository_metadata::CONCURRENCY,
            )),
            git_mutation_locks: Mutex::new(HashMap::new()),
            common_mutation_locks: Mutex::new(HashMap::new()),
            repository_events: broadcast::channel(256).0,
            repository_event_sequence: std::sync::Mutex::new(0),
            data_dir: config.data_dir.clone(),
            cache: SharedCommitFilesCache::default(),
            stash_cache: Arc::default(),
            stash_preparation: Arc::default(),
            hunk_cache: SharedHunkReviewCache::default(),
            auth: AuthStore::new(config.server_id.clone(), config.bootstrap_token.clone()),
            allowed_origins: config.allowed_origins.clone(),
            dev_url: config.dev_url.clone(),
        }
    }

    fn descriptor(&self) -> EnvironmentDescriptor {
        let http_url = format!("http://{}", self.info.bind_address);
        let websocket_url = format!("ws://{}/ws", self.info.bind_address);
        let reachability = if self.is_loopback { "loopback" } else { "lan" }.to_owned();
        EnvironmentDescriptor {
            schema_version: 1,
            environment_id: self.info.environment_id.clone(),
            label: environment_label::resolve(),
            server_version: self.info.server_version.clone(),
            protocol_version: self.info.protocol_version,
            platform: env::consts::OS.to_string(),
            architecture: env::consts::ARCH.to_string(),
            capabilities: self.info.capabilities.clone(),
            auth: EnvironmentAuthPolicy {
                required: self.auth.required(),
                bootstrap_methods: if self.auth.required() {
                    vec![
                        "token-exchange".to_string(),
                        "pairing-credential".to_string(),
                    ]
                } else {
                    Vec::new()
                },
                session_methods: if self.auth.required() {
                    vec![
                        "bearer-access-token".to_string(),
                        "websocket-ticket".to_string(),
                    ]
                } else {
                    vec!["development-anonymous".to_string()]
                },
            },
            endpoints: vec![AdvertisedEndpoint {
                key: reachability.clone(),
                http_url,
                websocket_url,
                is_default: true,
                reachability,
            }],
        }
    }

    async fn repository_summaries(&self) -> Vec<RepositorySummary> {
        let repositories = self.repositories.read().await.clone();
        futures_util::stream::iter(repositories.into_iter().map(|repository| async move {
            let repository = self.hydrate_repository(repository).await;
            self.registration_is_current(&repository)
                .await
                .then_some(repository.summary)
        }))
        .buffered(repository_metadata::CONCURRENCY)
        .filter_map(|summary| async move { summary })
        .collect()
        .await
    }

    async fn repository(&self, id: &str) -> Option<ConfiguredRepository> {
        // Mutations acquire their registration lock immediately after lookup.
        // Metadata discovery belongs to catalog/snapshot reads, never ahead of
        // that lock acquisition.
        self.repositories
            .read()
            .await
            .iter()
            .find(|repository| repository.summary.id == id)
            .cloned()
    }

    async fn git_mutation_lock(&self, id: &str) -> Arc<Mutex<()>> {
        let mut locks = self.git_mutation_locks.lock().await;
        // A removed worktree may still have an owner or waiters. Keep the
        // same lock across re-registration until the map is its sole owner.
        locks.retain(|_, lock| Arc::strong_count(lock) > 1);
        locks
            .entry(id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    async fn upsert_repository(
        &self,
        candidate: ConfiguredRepository,
    ) -> Result<ConfiguredRepository, String> {
        let _mutation = self.catalog_mutation.lock().await;
        let mut repositories = self.repositories.read().await.clone();
        let (index, _) = upsert_catalog_entry(&mut repositories, candidate);
        let repository = repositories[index].clone();

        self.persist_catalog(&repositories).await?;
        self.publish_catalog(repositories).await;
        drop(_mutation);
        Ok(self.hydrate_repository(repository).await)
    }

    async fn remove_repository(&self, repository_id: &str) -> Result<bool, String> {
        let _mutation = self.catalog_mutation.lock().await;
        let mut repositories = self.repositories.read().await.clone();
        let removed_repository = {
            let Some(index) = repositories
                .iter()
                .position(|repository| repository.summary.id == repository_id)
            else {
                return Ok(false);
            };
            repositories.remove(index)
        };

        self.persist_catalog(&repositories).await?;
        self.publish_catalog(repositories).await;

        self.git_mutation_locks
            .lock()
            .await
            .retain(|_, lock| Arc::strong_count(lock) > 1);
        self.evict_worktree_caches(&removed_repository.operation_path);
        self.stash_cache
            .evict_repo(&removed_repository.operation_path);
        self.stash_preparation
            .forget(&removed_repository.operation_path);
        Ok(true)
    }

    async fn persist_catalog(&self, repositories: &[ConfiguredRepository]) -> Result<(), String> {
        let Some(data_dir) = self.data_dir.clone() else {
            return Ok(());
        };
        let entries = repositories
            .iter()
            .map(PersistedRepository::from_configured)
            .collect::<Vec<_>>();
        spawn_blocking(move || write_catalog(&data_dir, entries))
            .await
            .map_err(|error| format!("catalog writer failed: {error}"))??;
        Ok(())
    }

    async fn publish_catalog(&self, mut repositories: Vec<ConfiguredRepository>) {
        let mut current = self.repositories.write().await;
        // Hydration can finish while the catalog is being persisted. Preserve
        // its latest hints for registrations that this mutation did not replace.
        for repository in &mut repositories {
            if let Some(existing) = current
                .iter()
                .find(|existing| Arc::ptr_eq(&existing.metadata, &repository.metadata))
            {
                repository.summary = existing.summary.clone();
            }
        }
        *current = repositories;
    }

    async fn set_lifecycle(&self, lifecycle: ServerLifecycle) {
        if lifecycle != ServerLifecycle::Ready {
            self.work.pause();
            self.sockets.pause();
            self.stopping.send_replace(true);
            self.stash_preparation.stop();
            self.stash_cache.clear();
        }
        *self.lifecycle.write().await = lifecycle;
    }

    async fn lifecycle(&self) -> ServerLifecycle {
        *self.lifecycle.read().await
    }

    async fn readiness(&self) -> ServerReadiness {
        let lifecycle = self.lifecycle().await;
        ServerReadiness {
            ready: lifecycle == ServerLifecycle::Ready,
            lifecycle,
            server_id: self.info.server_id.clone(),
            environment_id: self.info.environment_id.clone(),
            protocol_version: self.info.protocol_version,
        }
    }

    async fn status(&self) -> ServerStatus {
        let lifecycle = self.lifecycle().await;
        ServerStatus {
            ready: lifecycle == ServerLifecycle::Ready,
            lifecycle,
            server_id: self.info.server_id.clone(),
            environment_id: self.info.environment_id.clone(),
            protocol_version: self.info.protocol_version,
            uptime_seconds: self
                .started_at
                .elapsed()
                .unwrap_or(Duration::ZERO)
                .as_secs(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct PersistedServerIdentity {
    schema_version: u32,
    server_id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct PersistedRepository {
    schema_version: u32,
    id: String,
    path: String,
    root: String,
}

impl PersistedRepository {
    fn from_configured(repository: &ConfiguredRepository) -> Self {
        Self {
            schema_version: PERSISTENCE_SCHEMA_VERSION,
            id: repository.summary.id.clone(),
            path: repository.summary.path.clone(),
            root: repository.summary.root.clone(),
        }
    }

    fn into_configured(self) -> Result<ConfiguredRepository, String> {
        if self.schema_version != PERSISTENCE_SCHEMA_VERSION
            || self.id.trim().is_empty()
            || self.root.trim().is_empty()
        {
            return Err("repository catalog entry is invalid or incompatible".into());
        }
        let root = canonicalize_path(&self.root);
        let path = if self.path.trim().is_empty() {
            root.clone()
        } else {
            canonicalize_path(&self.path)
        };
        Ok(ConfiguredRepository::new(self.id, path, root))
    }
}

#[derive(Debug, Deserialize, Serialize)]
struct PersistedCatalog {
    schema_version: u32,
    repositories: Vec<PersistedRepository>,
}

struct StartupState {
    server_id: String,
    repositories: Vec<ConfiguredRepository>,
}

async fn prepare_startup(config: &ServerConfig) -> Result<StartupState, String> {
    let config = config.clone();
    spawn_blocking(move || load_startup_state(&config))
        .await
        .map_err(|error| format!("startup worker failed: {error}"))?
}

fn load_startup_state(config: &ServerConfig) -> Result<StartupState, String> {
    let Some(data_dir) = config.data_dir.clone() else {
        return Ok(StartupState {
            server_id: config.server_id.clone(),
            repositories: build_repository_catalog(&config.repository_paths),
        });
    };

    fs::create_dir_all(&data_dir)
        .map_err(|error| format!("could not create server data directory: {error}"))?;
    let identity_path = data_dir.join(SERVER_ID_FILE);
    let server_id = if identity_path
        .try_exists()
        .map_err(|_| "could not inspect server identity")?
    {
        let identity = read_json::<PersistedServerIdentity>(&identity_path)
            .map_err(|_| "could not read existing server identity")?;
        if identity.schema_version != PERSISTENCE_SCHEMA_VERSION
            || !is_valid_environment_id(&identity.server_id)
        {
            return Err("existing server identity is invalid or incompatible".into());
        }
        identity.server_id
    } else {
        let identity = PersistedServerIdentity {
            schema_version: PERSISTENCE_SCHEMA_VERSION,
            server_id: generate_environment_id(),
        };
        write_json_atomically(&identity_path, &identity)
            .map_err(|error| format!("could not persist server identity: {error}"))?;
        identity.server_id
    };

    let catalog_path = data_dir.join(REPOSITORY_CATALOG_FILE);
    // A dangling symlink is still an existing catalog entry. Never replace
    // unreadable, malformed or newer data with just the command-line paths.
    let (mut repositories, missing) = match fs::symlink_metadata(&catalog_path) {
        Ok(_) => {
            let catalog = read_json::<PersistedCatalog>(&catalog_path).map_err(|error| {
                format!(
                    "could not read existing repository catalog: {}",
                    error.kind()
                )
            })?;
            if catalog.schema_version != PERSISTENCE_SCHEMA_VERSION {
                return Err("existing repository catalog has an incompatible schema".into());
            }
            let entries = catalog
                .repositories
                .into_iter()
                .map(PersistedRepository::into_configured)
                .collect::<Result<Vec<_>, _>>()?;
            (entries, false)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => (Vec::new(), true),
        Err(error) => return Err(format!("could not inspect repository catalog: {error}")),
    };
    let changed = merge_repository_paths(&mut repositories, &config.repository_paths);
    if missing || changed {
        write_catalog(
            &data_dir,
            repositories
                .iter()
                .map(PersistedRepository::from_configured)
                .collect(),
        )?;
    }

    Ok(StartupState {
        server_id,
        repositories,
    })
}

fn build_repository_catalog(paths: &[String]) -> Vec<ConfiguredRepository> {
    let mut repositories = Vec::new();
    merge_repository_paths(&mut repositories, paths);
    repositories
}

fn merge_repository_paths(repositories: &mut Vec<ConfiguredRepository>, paths: &[String]) -> bool {
    let mut changed = false;
    for path in paths {
        match resolve_repository(path) {
            Ok(info) => {
                let (_, updated) =
                    upsert_catalog_entry(repositories, configured_from_repository_info(&info));
                changed |= updated;
            }
            Err(error) => {
                warn!(error = %error.message, "ignoring configured path that is not a Git repository")
            }
        }
    }
    changed
}

fn configured_from_repository_info(
    info: &gitgui_core::git::repository::RepositoryInfo,
) -> ConfiguredRepository {
    let root = canonicalize_path(&info.root);
    ConfiguredRepository::new(
        stable_repository_id(&root),
        canonicalize_path(&info.path),
        root,
    )
}

impl ConfiguredRepository {
    fn new(id: String, path: String, root: String) -> Self {
        Self {
            summary: RepositorySummary {
                id,
                name: repository_name(&root),
                path,
                root: root.clone(),
                is_worktree: is_linked_worktree(&root),
                missing: directory_missing(&root).then_some(true),
                repository_identity: None,
                worktree_family: None,
                metadata_stale: None,
            },
            operation_path: root,
            metadata: Arc::default(),
        }
    }
}

fn upsert_catalog_entry(
    repositories: &mut Vec<ConfiguredRepository>,
    mut candidate: ConfiguredRepository,
) -> (usize, bool) {
    let key = path_key(&candidate.summary.root);
    if let Some((index, existing)) = repositories
        .iter_mut()
        .enumerate()
        .find(|(_, existing)| path_key(&existing.summary.root) == key)
    {
        let changed = existing.summary.path != candidate.summary.path
            || existing.summary.root != candidate.summary.root
            || existing.operation_path != candidate.operation_path;
        // Preserve the ID, but give each registration a fresh metadata owner
        // so an old read cannot publish hints into its replacement.
        candidate.summary.id = existing.summary.id.clone();
        *existing = candidate;
        return (index, changed);
    }
    repositories.push(candidate);
    (repositories.len() - 1, true)
}

fn write_catalog(data_dir: &Path, repositories: Vec<PersistedRepository>) -> Result<(), String> {
    fs::create_dir_all(data_dir)
        .map_err(|error| format!("could not create catalog directory: {error}"))?;
    let path = data_dir.join(REPOSITORY_CATALOG_FILE);
    let catalog = PersistedCatalog {
        schema_version: PERSISTENCE_SCHEMA_VERSION,
        repositories,
    };
    write_json_atomically(&path, &catalog)
        .map_err(|error| format!("could not persist repository catalog: {error}"))
}

fn read_json<T: DeserializeOwned>(path: &Path) -> Result<T, io::Error> {
    let contents = fs::read_to_string(path)?;
    serde_json::from_str(&contents)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}

fn write_json_atomically<T: Serialize>(path: &Path, value: &T) -> Result<(), io::Error> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("gitgui-data");
    let temporary_path = parent.join(format!(".{file_name}.tmp-{}", std::process::id()));
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    {
        let mut file = OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(&temporary_path)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
    }
    replace_file_atomically(&temporary_path, path)
}

fn replace_file_atomically(source: &Path, destination: &Path) -> Result<(), io::Error> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        let source_path = source.to_path_buf();
        let source = source
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect::<Vec<_>>();
        let destination = destination
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect::<Vec<_>>();
        unsafe extern "system" {
            fn MoveFileExW(
                existing_file_name: *const u16,
                new_file_name: *const u16,
                flags: u32,
            ) -> i32;
        }
        const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
        const MOVEFILE_WRITE_THROUGH: u32 = 0x8;
        let result = unsafe {
            MoveFileExW(
                source.as_ptr(),
                destination.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if result == 0 {
            let error = io::Error::last_os_error();
            let _ = fs::remove_file(source_path);
            return Err(error);
        }
        Ok(())
    }

    #[cfg(not(windows))]
    {
        fs::rename(source, destination)
    }
}

fn canonicalize_path(path: &str) -> String {
    let candidate = Path::new(path);
    let canonical = fs::canonicalize(candidate).unwrap_or_else(|_| {
        if candidate.is_absolute() {
            candidate.to_path_buf()
        } else {
            env::current_dir()
                .unwrap_or_else(|_| PathBuf::from("."))
                .join(candidate)
        }
    });
    canonical.to_string_lossy().into_owned()
}

fn is_linked_worktree(root: &str) -> bool {
    fs::metadata(Path::new(root).join(".git"))
        .map(|metadata| metadata.is_file())
        .unwrap_or(false)
}

fn repository_name(root: &str) -> String {
    // Metadata hydration uses Git's main checkout when there is one. Bare
    // families and unavailable metadata keep this checkout's own name.
    Path::new(root)
        .file_name()
        .and_then(|name| (!name.is_empty()).then(|| name.to_string_lossy().into_owned()))
        .unwrap_or_else(|| root.to_string())
}

fn path_key(path: &str) -> String {
    #[cfg(windows)]
    {
        path.replace('/', "\\").to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        path.to_string()
    }
}

fn stable_repository_id(root: &str) -> String {
    let mut hash = 0xcbf29ce484222325u64;
    for byte in path_key(root).as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("repo-{hash:016x}")
}

fn parse_ip(value: &str) -> Result<IpAddr, ConfigError> {
    value.parse().map_err(|_| ConfigError::InvalidBind {
        value: value.to_string(),
    })
}

fn parse_port(value: &str) -> Result<u16, ConfigError> {
    value.parse().map_err(|_| ConfigError::InvalidPort {
        value: value.to_string(),
    })
}

fn nonempty_path(value: &str) -> Option<PathBuf> {
    (!value.trim().is_empty()).then(|| PathBuf::from(value))
}

fn parse_data_dir(value: &str) -> Result<PathBuf, ConfigError> {
    nonempty_path(value).ok_or_else(|| ConfigError::InvalidDataDir {
        value: value.into(),
    })
}

fn parse_web_dir(value: &str) -> Result<PathBuf, ConfigError> {
    nonempty_path(value).ok_or_else(|| ConfigError::InvalidWebDir {
        value: value.into(),
    })
}

fn parse_dev_url(value: &str) -> Result<String, ConfigError> {
    let value = value.trim();
    if value.contains('#')
        || value.chars().any(char::is_whitespace)
        || !(value.starts_with("http://") || value.starts_with("https://"))
    {
        return Err(ConfigError::InvalidDevUrl {
            value: value.to_string(),
        });
    }
    Ok(value.to_string())
}

fn resolve_web_dir(config: &ServerConfig) -> Result<Option<PathBuf>, String> {
    let candidates = if let Some(web_dir) = config.web_dir.clone() {
        vec![web_dir]
    } else {
        let current_dir = env::current_dir()
            .map_err(|error| format!("could not determine the current directory: {error}"))?;
        vec![current_dir.join("build"), current_dir]
    };

    for candidate in candidates {
        let index_file = candidate.join("index.html");
        if candidate.is_dir() && index_file.is_file() {
            return Ok(Some(candidate));
        }
    }

    if let Some(web_dir) = &config.web_dir {
        return Err(format!(
            "configured web directory does not contain index.html: {}",
            web_dir.display()
        ));
    }

    Ok(None)
}

// New IDs are UUIDs. Earlier releases issued opaque gitgui-<pid>-<time> IDs;
// retaining an existing identity preserves its registrations and credentials.
fn is_valid_environment_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && value.trim() == value
        && !value.chars().any(char::is_control)
}

fn generate_environment_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn default_server_data_dir() -> Option<PathBuf> {
    if cfg!(target_os = "windows") {
        return env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .map(|path| path.join("GitGui").join("server"));
    }
    if cfg!(target_os = "macos") {
        return env::var_os("HOME").map(PathBuf::from).map(|path| {
            path.join("Library")
                .join("Application Support")
                .join("GitGui")
                .join("server")
        });
    }
    env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .or_else(|| {
            env::var_os("HOME")
                .map(PathBuf::from)
                .map(|path| path.join(".local").join("state"))
        })
        .map(|path| path.join("gitgui"))
}

fn implemented_capabilities() -> Vec<String> {
    [
        gitgui_protocol::CAPABILITY_RPC_CANCEL,
        CAPABILITY_SERVER_INFO,
        CAPABILITY_SERVER_STATUS,
        CAPABILITY_REPOSITORIES_LIST,
        CAPABILITY_REPOSITORIES_OPEN,
        CAPABILITY_REPOSITORIES_CREATE,
        CAPABILITY_REPOSITORIES_GET_SNAPSHOT,
        CAPABILITY_REPOSITORIES_GET_GRAPH,
        CAPABILITY_REPOSITORIES_REFRESH,
        gitgui_protocol::CAPABILITY_REPOSITORIES_WATCH,
        CAPABILITY_REPOSITORIES_REMOVE,
        CAPABILITY_GIT_STATUS,
        CAPABILITY_GIT_COMMIT_FILES,
        CAPABILITY_GIT_COMMIT_WORKING_TREE_FILES,
        CAPABILITY_GIT_COMMIT_WORKING_TREE_FILE_DIFF,
        CAPABILITY_GIT_COMMIT_FILE_DIFF,
        CAPABILITY_GIT_WORKING_TREE_FILE_DIFF,
        CAPABILITY_GIT_PREFETCH_COMMIT_FILES,
        CAPABILITY_GIT_PREFETCH_COMMIT_DIFFS,
        CAPABILITY_GIT_HUNKS,
        gitgui_protocol::METHOD_GIT_CONFLICT_REVIEW,
        gitgui_protocol::METHOD_GIT_CONFLICT_RESOLVE,
        CAPABILITY_GIT_DISCARD,
        CAPABILITY_GIT_AMEND,
        CAPABILITY_GIT_STAGE,
        CAPABILITY_GIT_UNSTAGE,
        CAPABILITY_GIT_COMMIT,
        gitgui_protocol::CAPABILITY_GIT_COMMIT_STAGE_ALL,
        CAPABILITY_GIT_FETCH,
        CAPABILITY_GIT_PULL,
        CAPABILITY_GIT_PUSH,
        gitgui_protocol::METHOD_GIT_BRANCH_PULL,
        gitgui_protocol::METHOD_GIT_BRANCH_PUSH,
        gitgui_protocol::METHOD_GIT_INTEGRATION_INSPECT,
        gitgui_protocol::METHOD_GIT_INTEGRATION_REVIEW,
        gitgui_protocol::METHOD_GIT_INTEGRATION_START,
        gitgui_protocol::METHOD_GIT_INTEGRATION_RECOVER,
        gitgui_protocol::CAPABILITY_GIT_INTEGRATION_COMMIT_TARGET,
        gitgui_protocol::CAPABILITY_GIT_STASH_BEFORE,
        gitgui_protocol::CAPABILITY_GIT_COMMIT_ACTIONS,
        gitgui_protocol::METHOD_GIT_REWRITE_PUSH_REVIEW,
        gitgui_protocol::METHOD_GIT_REWRITE_PUSH_EXECUTE,
        CAPABILITY_GIT_BRANCH_LIST,
        CAPABILITY_GIT_BRANCH_CREATE,
        CAPABILITY_GIT_TAG_CREATE,
        CAPABILITY_GIT_TAG_DELETE,
        CAPABILITY_GIT_TAG_CHECKOUT,
        CAPABILITY_GIT_TAG_PUSH,
        CAPABILITY_GIT_TAG_DETAILS,
        CAPABILITY_GIT_TAG_APPLY_FETCH,
        CAPABILITY_GIT_BRANCH_SWITCH,
        gitgui_protocol::CAPABILITY_GIT_COMMIT_CHECKOUT,
        CAPABILITY_GIT_BRANCH_RENAME,
        CAPABILITY_GIT_BRANCH_DELETE,
        METHOD_GIT_BRANCH_RESTORE,
        gitgui_protocol::CAPABILITY_GIT_WORKTREE_REMOVE,
        gitgui_protocol::CAPABILITY_GIT_WORKTREE_CREATE,
        CAPABILITY_GIT_STASH_PUSH,
        CAPABILITY_GIT_STASH_POP,
        gitgui_protocol::CAPABILITY_GIT_STASH_PUSH_SELECTED,
        gitgui_protocol::CAPABILITY_GIT_STASH_APPLY,
        gitgui_protocol::CAPABILITY_GIT_STASH_POP_TARGET,
        gitgui_protocol::CAPABILITY_GIT_STASH_DROP,
        gitgui_protocol::CAPABILITY_GIT_STASH_BRANCH,
        gitgui_protocol::CAPABILITY_GIT_STASH_FILES,
        gitgui_protocol::CAPABILITY_GIT_STASH_FILE_DIFF,
    ]
    .into_iter()
    .map(str::to_string)
    .collect()
}

fn load_open_repository(
    path: &str,
) -> Result<(ConfiguredRepository, CoreRepositorySnapshot), RepositoryLoadError> {
    let info = resolve_repository(path).map_err(|_| RepositoryLoadError::NotFound)?;
    let candidate = configured_from_repository_info(&info);
    let snapshot =
        load_core_repository(&candidate.operation_path).map_err(RepositoryLoadError::Git)?;
    Ok((candidate, snapshot))
}

fn create_repository_at(
    parent_path: &str,
    name: &str,
    initial_branch: Option<&str>,
    initialize_lfs: bool,
) -> Result<(ConfiguredRepository, CoreRepositorySnapshot), CreateRepositoryError> {
    let parent =
        fs::canonicalize(parent_path).map_err(|_| CreateRepositoryError::ParentNotFound)?;
    if !parent.is_dir() {
        return Err(CreateRepositoryError::ParentNotFound);
    }

    let root = parent.join(name);
    fs::create_dir(&root).map_err(|error| {
        if error.kind() == io::ErrorKind::AlreadyExists {
            CreateRepositoryError::AlreadyExists
        } else {
            CreateRepositoryError::Filesystem
        }
    })?;

    run_init_repository(&root.display().to_string(), initial_branch, initialize_lfs)
        .map_err(CreateRepositoryError::Git)?;
    let root = canonicalize_path(&root.display().to_string());
    let snapshot = load_core_repository(&root).map_err(CreateRepositoryError::Git)?;
    let candidate = ConfiguredRepository::new(stable_repository_id(&root), root.clone(), root);
    Ok((candidate, snapshot))
}

/// Git walks up to an enclosing checkout if a nested checkout loses its .git
/// entry. Compare against the canonical root saved at registration, inside the
/// worker and after acquiring any mutation locks, before using Git or a cache.
pub(crate) fn ensure_checkout_root(root: &str) -> Result<(), GitError> {
    let resolved = resolve_repository(root)?;
    if fs::canonicalize(resolved.root).is_ok_and(|path| path == Path::new(root)) {
        return Ok(());
    }
    Err(GitError {
        message: "The configured repository is no longer the checkout at this path".into(),
        stderr: String::new(),
        status: None,
    })
}

fn load_snapshot(
    repository: &ConfiguredRepository,
) -> Result<RepositorySnapshot, RepositoryLoadError> {
    ensure_checkout_root(&repository.operation_path).map_err(|_| RepositoryLoadError::NotFound)?;
    let snapshot =
        load_core_repository(&repository.operation_path).map_err(RepositoryLoadError::Git)?;
    Ok(protocol_snapshot(snapshot, &repository.summary))
}

fn load_graph(
    repository: &ConfiguredRepository,
    target_commits: &[String],
) -> Result<CoreRepositoryGraph, RepositoryLoadError> {
    ensure_checkout_root(&repository.operation_path).map_err(|_| RepositoryLoadError::NotFound)?;
    load_core_repository_graph(&repository.operation_path, target_commits)
        .map_err(RepositoryLoadError::Git)
}

fn load_status(
    repository: &ConfiguredRepository,
) -> Result<CoreRepositoryStatus, RepositoryLoadError> {
    ensure_checkout_root(&repository.operation_path).map_err(|_| RepositoryLoadError::NotFound)?;
    load_repository_status_from_root(&repository.operation_path).map_err(RepositoryLoadError::Git)
}

fn protocol_snapshot(
    snapshot: CoreRepositorySnapshot,
    summary: &RepositorySummary,
) -> RepositorySnapshot {
    RepositorySnapshot {
        info: ProtocolRepositoryInfo {
            path: summary.path.clone(),
            root: summary.root.clone(),
        },
        status: protocol_status(snapshot.status),
        commits: snapshot
            .commits
            .into_iter()
            .map(protocol_commit_info)
            .collect(),
        graph: protocol_graph(snapshot.graph),
        refs: snapshot.refs.into_iter().map(protocol_commit_ref).collect(),
        stashes: snapshot
            .stashes
            .into_iter()
            .map(protocol_stash_info)
            .collect(),
        deleted_branches: (!snapshot.deleted_branches.is_empty()).then(|| {
            snapshot.deleted_branches.into_iter().map(|entry| gitgui_protocol::DeletedBranch {
                name: entry.name,
                target: entry.target,
                deleted_at_ms: entry.deleted_at_ms,
                worktree_paths: entry.worktree_paths,
            }).collect()
        }),
        worktrees: snapshot
            .worktrees
            .into_iter()
            .map(protocol_worktree_info)
            .collect(),
    }
}

fn protocol_status(status: CoreRepositoryStatus) -> ProtocolRepositoryStatus {
    ProtocolRepositoryStatus {
        current_branch: status.current_branch,
        head_oid: status.head_oid,
        ahead: status.ahead,
        behind: status.behind,
        changed_files: status
            .changed_files
            .into_iter()
            .map(protocol_changed_file)
            .collect(),
    }
}

fn protocol_changed_file(file: CoreChangedFile) -> ProtocolChangedFile {
    ProtocolChangedFile {
        path: file.path,
        original_path: file.original_path,
        index_status: file.index_status,
        worktree_status: file.worktree_status,
    }
}

fn protocol_commit_info(commit: gitgui_core::git::repository::CommitInfo) -> ProtocolCommitInfo {
    ProtocolCommitInfo {
        hash: commit.hash,
        parents: commit.parents,
        author: commit.author,
        timestamp: commit.timestamp,
        message: commit.message,
    }
}

fn protocol_stash_info(stash: gitgui_core::git::repository::StashInfo) -> ProtocolStashInfo {
    ProtocolStashInfo {
        hash: stash.hash,
        selector: stash.selector,
        base_hash: stash.base_hash,
        index_hash: stash.index_hash,
        branch: stash.branch,
        message: stash.message,
        timestamp: stash.timestamp,
    }
}

fn protocol_worktree_info(
    worktree: gitgui_core::git::repository::WorktreeInfo,
) -> ProtocolWorktreeInfo {
    ProtocolWorktreeInfo {
        path: worktree.path,
        head_oid: worktree.head_oid,
        branch: worktree.branch,
        current: worktree.current,
        is_main: Some(worktree.is_main),
    }
}

fn protocol_graph(graph: CoreCommitGraph) -> ProtocolCommitGraph {
    ProtocolCommitGraph {
        commits: graph
            .commits
            .into_iter()
            .map(protocol_graph_commit)
            .collect(),
        edges: graph.edges.into_iter().map(protocol_graph_edge).collect(),
        width: graph.width,
        head_lane: graph.head_lane,
    }
}

fn protocol_graph_commit(commit: gitgui_core::git::repository::GraphCommit) -> ProtocolGraphCommit {
    ProtocolGraphCommit {
        hash: commit.hash,
        row: commit.row,
        lane: commit.lane,
    }
}

fn protocol_graph_edge(edge: gitgui_core::git::repository::GraphEdge) -> ProtocolGraphEdge {
    ProtocolGraphEdge {
        from: edge.from,
        to: edge.to,
        edge_type: match edge.edge_type {
            gitgui_core::git::repository::GraphEdgeType::Normal => ProtocolGraphEdgeType::Normal,
            gitgui_core::git::repository::GraphEdgeType::Merge => ProtocolGraphEdgeType::Merge,
        },
    }
}

fn protocol_commit_ref(reference: gitgui_core::git::repository::CommitRef) -> ProtocolCommitRef {
    ProtocolCommitRef {
        name: reference.name,
        short_name: reference.short_name,
        upstream: reference.upstream,
        target: reference.target,
        object_id: reference.object_id,
        ref_type: match reference.ref_type {
            gitgui_core::git::repository::CommitRefType::LocalBranch => {
                ProtocolCommitRefType::LocalBranch
            }
            gitgui_core::git::repository::CommitRefType::RemoteBranch => {
                ProtocolCommitRefType::RemoteBranch
            }
            gitgui_core::git::repository::CommitRefType::Tag => ProtocolCommitRefType::Tag,
        },
    }
}

fn protocol_commit_file(file: CoreCommitFile) -> ProtocolCommitFile {
    ProtocolCommitFile {
        path: file.path,
        original_path: file.original_path,
        status: file.status,
    }
}

fn protocol_diff(diff: CoreCommitFileDiff) -> ProtocolCommitFileDiff {
    ProtocolCommitFileDiff {
        original_path: diff.original_path,
        modified_path: diff.modified_path,
        original_content: diff.original_content,
        modified_content: diff.modified_content,
        is_binary: diff.is_binary,
        message: diff.message,
        patch: diff.patch,
        omitted_content: None,
    }
}

#[cfg(test)]
#[test]
fn native_patch_and_complete_content_survive_cache_and_wire_conversion() {
    use gitgui_core::git::cache::CommitFilesCache;
    let key = CommitFileDiffKey {
        repo_root: "/repo".into(),
        commit_hash: "commit".into(),
        parent_hash: None,
        path: "large.txt".into(),
        original_path: None,
        status: "A".into(),
    };
    let content = "const value = 42;\n".repeat(10_000);
    let diff = CoreCommitFileDiff {
        original_path: None,
        modified_path: "large.txt".into(),
        original_content: String::new(),
        modified_content: content.clone(),
        is_binary: false,
        message: None,
        patch: Some("native patch".into()),
    };
    let mut cache = CommitFilesCache::default();
    cache.insert_diff(key.clone(), diff);
    let wire = protocol_diff(cache.get_diff(&key).unwrap());
    let serialized = serde_json::to_value(&wire).unwrap();
    assert_eq!(serialized["patch"], "native patch");
    assert_eq!(serialized["modifiedContent"], content);
    assert!(serialized.get("omittedContent").is_none());
    let mut legacy = serialized;
    legacy.as_object_mut().unwrap().remove("patch");
    assert!(serde_json::from_value::<ProtocolCommitFileDiff>(legacy)
        .unwrap()
        .patch
        .is_none());
}

fn load_commit_diff(
    cache: &SharedCommitFilesCache,
    root: &str,
    commit: &str,
    parent: Option<&str>,
    path: &str,
) -> Result<CoreCommitFileDiff, FileDiffLoadError> {
    ensure_checkout_root(root).map_err(FileDiffLoadError::Git)?;
    let files = load_commit_files_cached(cache, root, commit).map_err(FileDiffLoadError::Git)?;
    let file = find_commit_file(&files, path).ok_or(FileDiffLoadError::MissingFile)?;
    load_commit_file_diff_cached(cache, root, commit, parent, &file).map_err(FileDiffLoadError::Git)
}

fn find_commit_file(files: &[CoreCommitFile], requested_path: &str) -> Option<CoreCommitFile> {
    files
        .iter()
        .find(|file| {
            file.path == requested_path || file.original_path.as_deref() == Some(requested_path)
        })
        .cloned()
}

fn commit_file_diff_key(
    repo_root: &str,
    commit_hash: &str,
    parent_hash: Option<&str>,
    file: &CoreCommitFile,
) -> CommitFileDiffKey {
    CommitFileDiffKey {
        repo_root: repo_root.to_string(),
        commit_hash: commit_hash.to_string(),
        parent_hash: parent_hash.map(ToString::to_string),
        path: file.path.clone(),
        original_path: file.original_path.clone(),
        status: file.status.clone(),
    }
}

fn load_commit_files_cached(
    cache: &SharedCommitFilesCache,
    repo_root: &str,
    commit_hash: &str,
) -> Result<Vec<CoreCommitFile>, GitError> {
    let key = CommitFilesKey {
        repo_root: repo_root.to_string(),
        commit_hash: commit_hash.to_string(),
    };
    let epoch = {
        let mut cache = cache.lock().map_err(cache_error)?;
        if let Some(files) = cache.get(&key) {
            return Ok(files);
        }
        cache.file_list_epoch(repo_root)
    };
    let files = load_core_commit_files(repo_root, commit_hash)?;
    let inserted =
        cache
            .lock()
            .map_err(cache_error)?
            .insert_recent_if_current(key, files.clone(), &epoch);
    if !inserted {
        return Err(cache_load_evicted());
    }
    Ok(files)
}

fn load_commit_file_diff_cached(
    cache: &SharedCommitFilesCache,
    repo_root: &str,
    commit_hash: &str,
    parent_hash: Option<&str>,
    file: &CoreCommitFile,
) -> Result<CoreCommitFileDiff, GitError> {
    let key = commit_file_diff_key(repo_root, commit_hash, parent_hash, file);
    let lookup = {
        let mut cache = cache.lock().map_err(cache_error)?;
        cache.get_or_start_diff(&key)
    };
    match lookup {
        CommitFileDiffLookup::Cached(diff) => Ok(diff),
        CommitFileDiffLookup::Loading(in_flight) => wait_for_diff_load(in_flight),
        CommitFileDiffLookup::StartLoad(owner) => {
            let result = load_core_commit_file_diff(repo_root, commit_hash, parent_hash, file);
            let finished =
                cache
                    .lock()
                    .map_err(cache_error)?
                    .finish_diff_load(&key, &owner, result.clone());
            if finished {
                result
            } else {
                Err(cache_load_evicted())
            }
        }
    }
}

fn cache_load_evicted() -> GitError {
    GitError {
        message: "Repository was closed before the cache load finished.".to_string(),
        stderr: String::new(),
        status: None,
    }
}

fn wait_for_diff_load(in_flight: InFlightCommitFileDiff) -> Result<CoreCommitFileDiff, GitError> {
    let (state, ready) = &*in_flight;
    let unavailable = |_| GitError {
        message: "commit file diff load state is unavailable".to_string(),
        stderr: String::new(),
        status: None,
    };
    let mut state = state.lock().map_err(unavailable)?;
    while state.is_none() {
        state = ready.wait(state).map_err(unavailable)?;
    }
    state.clone().expect("diff load state should be ready")
}

fn cache_error<T>(_error: std::sync::PoisonError<T>) -> GitError {
    GitError {
        message: "Git read cache is unavailable".to_string(),
        stderr: String::new(),
        status: None,
    }
}

fn parse_origin_list(value: &str) -> Result<Vec<String>, ConfigError> {
    let mut origins = Vec::new();
    append_origin_list(&mut origins, value)?;
    Ok(origins)
}

fn append_origin_list(origins: &mut Vec<String>, value: &str) -> Result<(), ConfigError> {
    for raw_origin in value.split(',') {
        let origin = raw_origin.trim();
        if origin.is_empty() || origin.contains('*') || origin.chars().any(char::is_whitespace) {
            return Err(ConfigError::InvalidOrigin {
                value: origin.to_string(),
            });
        }
        if !origins.iter().any(|known| known == origin) {
            origins.push(origin.to_string());
        }
    }
    Ok(())
}

fn validate_bind_security(config: &ServerConfig) -> Result<(), String> {
    if !config.bind_addr.ip().is_loopback() && !has_bootstrap_token(config) {
        return Err(
            "non-loopback binding requires GITGUI_SERVER_BOOTSTRAP_TOKEN authentication"
                .to_string(),
        );
    }
    if config
        .allowed_origins
        .iter()
        .any(|origin| origin.contains('*'))
    {
        return Err(
            "allowed origins must be exact values; wildcards are not supported".to_string(),
        );
    }
    Ok(())
}

fn has_bootstrap_token(config: &ServerConfig) -> bool {
    config
        .bootstrap_token
        .as_deref()
        .is_some_and(|token| !token.is_empty())
}

fn log_bind_address(local_addr: SocketAddr, auth: &AuthStore) {
    if !local_addr.ip().is_loopback() {
        info!(address = %local_addr, "GitGui server listening with bootstrap authentication");
        return;
    }
    if !auth.required() {
        warn!(
            "GitGui server is listening on loopback without authentication; use only for explicit local development"
        );
    }
    info!(address = %local_addr, "GitGui server listening");
}

fn emit_ready_line(local_addr: SocketAddr) {
    let payload = json!({ "address": local_addr.to_string() });
    println!("{}{}", SERVER_READY_LINE_PREFIX, payload);
    let _ = std::io::Write::flush(&mut std::io::stdout());
}

async fn send_json<T>(socket: &mut WebSocket, value: &T) -> Result<(), ()>
where
    T: Serialize,
{
    let text = serde_json::to_string(value).map_err(|error| {
        warn!(error = %error, "failed to serialize WebSocket response");
    })?;
    send_text(socket, text).await
}

async fn send_text(socket: &mut WebSocket, text: String) -> Result<(), ()> {
    socket
        .send(Message::Text(text.into()))
        .await
        .map_err(|error| {
            warn!(error = %error, "WebSocket client disconnected while sending");
        })
}

async fn shutdown_signal() {
    let ctrl_c = async {
        tokio::signal::ctrl_c()
            .await
            .expect("failed to install Ctrl-C handler");
    };

    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("failed to install terminate signal handler")
            .recv()
            .await;
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn response_serialization_failure_preserves_the_request_id() {
        // JSON object keys cannot be tuples.
        let result = HashMap::from([((1, 2), true)]);
        let ResponseEnvelope::Error(response) = response_success("request".into(), result) else {
            panic!("unserializable result should produce a correlated error");
        };
        assert_eq!(response.id, "request");
        assert_eq!(response.error.code, error_codes::INTERNAL);
    }

    #[test]
    fn parser_preserves_directory_whitespace_and_rejects_empty_fields() {
        for value in ["", "  "] {
            assert!(matches!(
                parse_data_dir(value),
                Err(ConfigError::InvalidDataDir { .. })
            ));
            assert!(matches!(
                parse_web_dir(value),
                Err(ConfigError::InvalidWebDir { .. })
            ));
            assert!(matches!(
                parse_dev_url(value),
                Err(ConfigError::InvalidDevUrl { .. })
            ));
            assert!(matches!(
                parse_origin_list(value),
                Err(ConfigError::InvalidOrigin { .. })
            ));
        }
        assert_eq!(parse_data_dir(" data ").unwrap(), Path::new(" data "));
        assert_eq!(parse_web_dir(" web ").unwrap(), Path::new(" web "));
        assert!(parse_origin_list("http://localhost,").is_err());
    }

    #[test]
    fn missing_cli_value_reports_the_supplied_flag() {
        for flag in [
            "--bind",
            "--bind-addr",
            "--port",
            "--data-dir",
            "--repository",
            "--repo",
            "--web-dir",
        ] {
            let result = ServerConfig::from_env_and_args(["server", flag]);
            assert!(
                matches!(result, Err(ConfigError::MissingValue { flag: supplied }) if supplied == flag)
            );
        }
    }

    #[test]
    fn descriptor_uses_bound_address_for_reachability_and_urls() {
        for (addr, reachability) in [("[::1]:4500", "loopback"), ("192.0.2.3:8200", "lan")] {
            let state =
                ServerState::new(&ServerConfig::default(), addr.parse().unwrap(), Vec::new());
            let descriptor = state.descriptor();
            let endpoint = &descriptor.endpoints[0];
            assert_eq!(endpoint.key, reachability);
            assert_eq!(endpoint.reachability, reachability);
            assert_eq!(endpoint.http_url, format!("http://{addr}"));
            assert_eq!(endpoint.websocket_url, format!("ws://{addr}/ws"));
        }
    }

    #[tokio::test]
    async fn dropping_the_embedded_handle_requests_graceful_shutdown() {
        let server = start(ServerConfig::default()).await.unwrap();
        let state = server.state.clone();
        drop(server);
        tokio::time::timeout(Duration::from_secs(5), async {
            while state.lifecycle().await != ServerLifecycle::Stopped {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("server stopped after handle was dropped");
        assert!(!state.readiness().await.ready);
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn shutdown_releases_host_lock_before_immediate_restart() {
        let root = tempfile::tempdir().unwrap();
        let config = ServerConfig {
            data_dir: Some(root.path().into()),
            ..ServerConfig::default()
        };
        for _ in 0..20 {
            let server = start(config.clone()).await.unwrap();
            assert!(matches!(
                start(config.clone()).await.err(),
                Some(ServerError::Io(error)) if error.kind() == std::io::ErrorKind::WouldBlock
            ));
            server.shutdown().await.unwrap();
        }
        start(config).await.unwrap().shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn missing_auth_database_never_restarts_the_same_environment_anonymously() {
        let root = tempfile::tempdir().unwrap();
        let config = ServerConfig {
            data_dir: Some(root.path().into()),
            bootstrap_token: Some("isolated-bootstrap-fixture".into()),
            ..ServerConfig::default()
        };
        let server = start(config.clone()).await.unwrap();
        let environment_id = server.state.info.environment_id.clone();
        server.shutdown().await.unwrap();
        std::fs::remove_file(root.path().join("auth.sqlite3")).unwrap();
        assert!(start(ServerConfig {
            bootstrap_token: None,
            ..config
        })
        .await
        .is_err());
        let identity: PersistedServerIdentity =
            serde_json::from_slice(&std::fs::read(root.path().join("server.json")).unwrap())
                .unwrap();
        assert_eq!(identity.server_id, environment_id);
    }

    #[tokio::test]
    async fn legacy_identity_catalog_and_bearer_survive_authenticated_restart() {
        let root = tempfile::tempdir().unwrap();
        let environment_id = "gitgui-123456-1788413802919117400";
        let identity = serde_json::to_vec(&PersistedServerIdentity {
            schema_version: 1,
            server_id: environment_id.into(),
        })
        .unwrap();
        let catalog = serde_json::to_vec(&serde_json::json!({
            "schema_version": 1,
            "repositories": [{ "schema_version": 1, "id": "preserved-repository",
                "path": root.path().to_str().unwrap(), "root": root.path().to_str().unwrap() }],
        }))
        .unwrap();
        fs::write(root.path().join(SERVER_ID_FILE), &identity).unwrap();
        fs::write(root.path().join(REPOSITORY_CATALOG_FILE), &catalog).unwrap();
        let config = ServerConfig {
            data_dir: Some(root.path().into()),
            bootstrap_token: Some("isolated-bootstrap-fixture".into()),
            ..ServerConfig::default()
        };
        let first = start(config.clone()).await.unwrap();
        assert_eq!(first.state.info.environment_id, environment_id);
        let token = first
            .state
            .auth
            .exchange("isolated-bootstrap-fixture", None)
            .await
            .unwrap()
            .access_token;
        first.shutdown().await.unwrap();
        let second = start(ServerConfig {
            bootstrap_token: None,
            ..config
        })
        .await
        .unwrap();
        assert_eq!(second.state.info.environment_id, environment_id);
        assert!(second.state.auth.required());
        assert!(second.state.auth.session(&token).await.is_ok());
        let registration = second
            .state
            .repository("preserved-repository")
            .await
            .unwrap();
        assert_eq!(registration.summary.id, "preserved-repository");
        assert_eq!(
            Path::new(&registration.summary.root),
            root.path().canonicalize().unwrap()
        );
        assert_eq!(
            fs::read(root.path().join(SERVER_ID_FILE)).unwrap(),
            identity
        );
        assert_eq!(
            fs::read(root.path().join(REPOSITORY_CATALOG_FILE)).unwrap(),
            catalog
        );
        second.shutdown().await.unwrap();
    }

    #[test]
    fn unreadable_or_incompatible_catalog_is_never_replaced_by_startup_paths() {
        let data = tempfile::tempdir().unwrap();
        let repo = rpc_tests::repository();
        let config = ServerConfig {
            data_dir: Some(data.path().into()),
            repository_paths: vec![repo.path().to_str().unwrap().into()],
            ..ServerConfig::default()
        };
        let path = data.path().join(REPOSITORY_CATALOG_FILE);
        for bytes in [
            b"{".as_slice(),
            br#"{"schema_version":1,"repositories":[{"schema_version":1,"id":"","root":"repo","path":""}]}"#,
            br#"{"schema_version":2,"repositories":[]}"#,
            br#"{"schema_version":1,"repositories":[{"schema_version":2,"id":"future","root":"repo","path":""}]}"#,
        ] {
            fs::write(&path, bytes).unwrap();
            let error = load_startup_state(&config).err().unwrap();
            assert!(error.contains("repository catalog"));
            assert_eq!(fs::read(&path).unwrap(), bytes);
        }
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        assert!(load_startup_state(&config).is_err());
        assert!(path.is_dir());
        #[cfg(unix)]
        {
            fs::remove_dir(&path).unwrap();
            std::os::unix::fs::symlink("missing-catalog", &path).unwrap();
            assert!(load_startup_state(&config).is_err());
            assert!(path.is_symlink());
        }
    }

    #[tokio::test]
    async fn startup_merges_all_repository_paths_and_preserves_saved_ids() {
        let data = tempfile::tempdir().unwrap();
        let first = rpc_tests::repository();
        let second = rpc_tests::repository();
        let first_root = first.path().to_str().unwrap();
        let child = first.path().join("inside");
        fs::create_dir(&child).unwrap();
        let catalog = data.path().join(REPOSITORY_CATALOG_FILE);
        fs::write(
            &catalog,
            json!({
                "schema_version": 1,
                "repositories": [
                    {"schema_version":1, "id":"saved", "path":"", "root":first_root}
                ]
            })
            .to_string(),
        )
        .unwrap();
        let config = ServerConfig {
            data_dir: Some(data.path().into()),
            repository_paths: vec![
                second.path().to_str().unwrap().into(),
                child.to_str().unwrap().into(),
            ],
            ..ServerConfig::default()
        };
        let startup = load_startup_state(&config).unwrap();
        assert_eq!(startup.repositories.len(), 2);
        let saved: PersistedCatalog = read_json(&catalog).unwrap();
        assert_eq!(saved.repositories.len(), 2);
        assert_eq!(saved.repositories[0].id, "saved");
        assert_eq!(
            saved.repositories[0].path,
            canonicalize_path(child.to_str().unwrap())
        );
        assert_eq!(
            saved.repositories[1].root,
            canonicalize_path(second.path().to_str().unwrap())
        );

        let state = ServerState::new(
            &config,
            "127.0.0.1:0".parse().unwrap(),
            startup.repositories,
        );
        let response = repositories_refresh(
            "refresh".into(),
            json!({"repositoryIds": ["", "unknown", "saved"]}),
            &state,
        )
        .await;
        let ResponseEnvelope::Success(response) = response else {
            panic!("refresh failed")
        };
        let items = response.result["repositories"].as_array().unwrap();
        assert_eq!(items.len(), 3);
        assert_eq!(items[0]["error"]["code"], error_codes::INVALID_PARAMS);
        assert_eq!(
            items[1]["error"]["code"],
            error_codes::REPOSITORY_NOT_CONFIGURED
        );
        assert_eq!(items[2]["repository"]["id"], "saved");
        assert_eq!(
            items[2]["snapshot"]["info"]["path"],
            saved.repositories[0].path
        );
        assert_eq!(
            items[2]["snapshot"]["info"]["root"],
            saved.repositories[0].root
        );
    }

    #[tokio::test]
    async fn linked_checkout_uses_main_name_or_its_own_name_for_a_bare_family() {
        let main = rpc_tests::repository();
        let parent = tempfile::tempdir().unwrap();
        let bare = parent.path().join("project.git");
        rpc_tests::git(
            parent.path(),
            &[
                "clone",
                "--bare",
                main.path().to_str().unwrap(),
                "project.git",
            ],
        );
        for (source, name, expected) in [
            (
                main.path(),
                "normal-link",
                main.path().file_name().unwrap().to_str().unwrap(),
            ),
            (bare.as_path(), "bare-link", "bare-link"),
        ] {
            let linked = parent.path().join(name);
            rpc_tests::git(
                source,
                &["worktree", "add", "--detach", linked.to_str().unwrap()],
            );
            let state = rpc_tests::state(&linked);
            let summary = state.repository_summaries().await.remove(0);
            assert!(summary.is_worktree);
            assert_eq!(summary.name, expected);
            ensure_checkout_root(&summary.root).unwrap();
        }
    }

    #[tokio::test]
    async fn mutation_lock_survives_removal_and_reopening_until_idle() {
        let root = rpc_tests::repository();
        let state = rpc_tests::state(root.path());
        let registration = state.repositories.read().await[0].clone();
        let id = registration.summary.id.clone();
        let lock = state.git_mutation_lock(&id).await;
        let guard = lock.lock_owned().await;
        let waiting = state.git_mutation_lock(&id).await;
        state.remove_repository(&id).await.unwrap();
        state.upsert_repository(registration).await.unwrap();
        let reopened = state.git_mutation_lock(&id).await;
        assert!(Arc::ptr_eq(&waiting, &reopened));
        assert!(reopened.try_lock().is_err());
        drop(guard);
        drop(reopened);
        drop(waiting);
        state.remove_repository(&id).await.unwrap();
        assert!(state.git_mutation_locks.lock().await.is_empty());
    }

    async fn file_view_test_rpc(state: &ServerState, method: &str, params: Value) -> Value {
        match dispatch(
            RequestEnvelope {
                id: "file-view-test".into(),
                method: method.into(),
                params,
            },
            state,
        )
        .await
        {
            ResponseEnvelope::Success(response) => response.result,
            ResponseEnvelope::Error(response) => panic!("{method}: {:?}", response.error),
        }
    }

    #[tokio::test]
    async fn file_view_continuations_and_legacy_requests_apply_safely_with_or_without_cache() {
        use gitgui_core::git::command::GitCommand;
        for mode in ["cached", "evicted", "legacy", "stale"] {
            let repo = tempfile::tempdir().unwrap();
            let root = repo.path();
            let git = |args: &[&str]| GitCommand::run(args, Some(root)).unwrap();
            git(&["init", "-q", "-b", "main"]);
            git(&["config", "user.name", "Test"]);
            git(&["config", "user.email", "test@example.com"]);
            git(&["config", "commit.gpgsign", "false"]);
            git(&["config", "core.autocrlf", "false"]);
            fs::write(root.join("file.txt"), "base\n").unwrap();
            git(&["add", "."]);
            git(&["commit", "-qm", "base"]);
            fs::write(root.join("file.txt"), "reviewed\n").unwrap();
            root.to_str().expect("test path should be UTF-8");
            let state = rpc_tests::state(root);
            let registration = state.repositories.read().await[0].clone();
            let repository_id = registration.summary.id;
            let mut params =
                json!({ "repositoryId": repository_id, "filePath": "file.txt", "staged": false });
            if mode != "legacy" {
                params["prepareHunks"] = json!(true);
            }
            let diff =
                file_view_test_rpc(&state, METHOD_GIT_WORKING_TREE_FILE_DIFF, params.clone()).await;
            assert_eq!(diff["diff"]["modifiedContent"], "reviewed\n");
            assert!(diff.get("hunkError").is_none());
            let mut preview_params = params.clone();
            if mode == "legacy" {
                assert!(diff.get("hunkContextId").is_none());
            } else {
                let id = diff["hunkContextId"]
                    .as_str()
                    .expect("prepared continuation");
                let mut cache = state.hunk_cache.lock().unwrap();
                assert!(cache
                    .get_context(&registration.operation_path, "file.txt", false, id)
                    .is_some());
                if mode == "evicted" {
                    *cache = Default::default();
                }
                preview_params["contextId"] = json!(id);
            }
            let preview = file_view_test_rpc(&state, METHOD_GIT_HUNK_PREVIEW, preview_params).await;
            assert_eq!(preview["hunks"].as_array().unwrap().len(), 1);
            if mode == "evicted" {
                *state.hunk_cache.lock().unwrap() = Default::default();
            }
            if mode == "stale" {
                fs::write(root.join("file.txt"), "externally indexed\n").unwrap();
                git(&["add", "file.txt"]);
                fs::write(root.join("file.txt"), "reviewed\n").unwrap();
            }
            let apply = json!({ "repositoryId": repository_id, "filePath": "file.txt", "staged": false, "revision": preview["revision"], "hunkIds": [0] });
            if mode == "stale" {
                assert!(matches!(
                    dispatch(
                        RequestEnvelope {
                            id: "stale".into(),
                            method: METHOD_GIT_APPLY_HUNKS.into(),
                            params: apply
                        },
                        &state
                    )
                    .await,
                    ResponseEnvelope::Error(_)
                ));
                assert_eq!(git(&["show", ":file.txt"]), "externally indexed\n");
            } else {
                file_view_test_rpc(&state, METHOD_GIT_APPLY_HUNKS, apply).await;
                assert_eq!(git(&["show", ":file.txt"]), "reviewed\n");
            }
            assert_eq!(
                fs::read_to_string(root.join("file.txt")).unwrap(),
                "reviewed\n"
            );
        }
    }

    #[test]
    fn every_registered_rpc_has_a_reviewed_scope_and_unknown_methods_fail_closed() {
        // This independent inventory makes additions and scope changes explicit
        // in review, rather than merely checking that a scope is present.
        let manage = [
            METHOD_REPOSITORIES_OPEN,
            METHOD_REPOSITORIES_CREATE,
            METHOD_REPOSITORIES_REMOVE,
        ];
        let operate = [
            METHOD_GIT_STAGE,
            gitgui_protocol::METHOD_GIT_CONFLICT_RESOLVE,
            METHOD_GIT_UNSTAGE,
            METHOD_GIT_APPLY_HUNKS,
            METHOD_GIT_DISCARD,
            METHOD_GIT_AMEND,
            METHOD_GIT_COMMIT,
            METHOD_GIT_FETCH,
            METHOD_GIT_PULL,
            METHOD_GIT_PUSH,
            gitgui_protocol::METHOD_GIT_BRANCH_PULL,
            gitgui_protocol::METHOD_GIT_BRANCH_PUSH,
            gitgui_protocol::METHOD_GIT_INTEGRATION_START,
            gitgui_protocol::METHOD_GIT_INTEGRATION_RECOVER,
            gitgui_protocol::METHOD_GIT_REWRITE_PUSH_EXECUTE,
            METHOD_GIT_BRANCH_CREATE,
            METHOD_GIT_TAG_CREATE,
            METHOD_GIT_TAG_DELETE,
            METHOD_GIT_TAG_CHECKOUT,
            METHOD_GIT_TAG_PUSH,
            METHOD_GIT_TAG_APPLY_FETCH,
            METHOD_GIT_BRANCH_SWITCH,
            gitgui_protocol::METHOD_GIT_COMMIT_CHECKOUT,
            METHOD_GIT_BRANCH_RENAME,
            METHOD_GIT_BRANCH_DELETE,
            METHOD_GIT_BRANCH_RESTORE,
            METHOD_GIT_WORKTREE_REMOVE,
            gitgui_protocol::METHOD_GIT_WORKTREE_CREATE,
            METHOD_GIT_STASH_PUSH,
            METHOD_GIT_STASH_PUSH_SELECTED,
            METHOD_GIT_STASH_APPLY,
            METHOD_GIT_STASH_POP_TARGET,
            METHOD_GIT_STASH_DROP,
            METHOD_GIT_STASH_BRANCH,
            METHOD_GIT_STASH_POP,
        ];
        let read = [
            METHOD_SERVER_GET_INFO,
            METHOD_SERVER_GET_STATUS,
            METHOD_REPOSITORIES_LIST,
            METHOD_REPOSITORIES_GET_SNAPSHOT,
            METHOD_REPOSITORIES_GET_GRAPH,
            METHOD_REPOSITORIES_REFRESH,
            METHOD_GIT_STATUS,
            gitgui_protocol::METHOD_GIT_INTEGRATION_INSPECT,
            gitgui_protocol::METHOD_GIT_INTEGRATION_REVIEW,
            gitgui_protocol::METHOD_GIT_REWRITE_PUSH_REVIEW,
            METHOD_GIT_TAG_DETAILS,
            METHOD_GIT_HUNK_PREVIEW,
            gitgui_protocol::METHOD_GIT_CONFLICT_REVIEW,
            METHOD_GIT_DISCARD_PREVIEW,
            METHOD_GIT_AMEND_INFO,
            METHOD_GIT_COMMIT_FILES,
            gitgui_protocol::METHOD_GIT_COMMIT_WORKING_TREE_FILES,
            gitgui_protocol::METHOD_GIT_COMMIT_WORKING_TREE_FILE_DIFF,
            METHOD_GIT_COMMIT_FILE_DIFF,
            METHOD_GIT_WORKING_TREE_FILE_DIFF,
            METHOD_GIT_PREFETCH_COMMIT_FILES,
            METHOD_GIT_PREFETCH_COMMIT_DIFFS,
            METHOD_GIT_STASH_FILES,
            METHOD_GIT_STASH_FILE_DIFF,
            METHOD_GIT_BRANCH_LIST,
        ];
        let mut reviewed = std::collections::HashSet::new();
        for (scope, methods) in [
            (SCOPE_REPOSITORY_MANAGE, manage.as_slice()),
            (SCOPE_REPOSITORY_OPERATE, operate.as_slice()),
            (SCOPE_REPOSITORY_READ, read.as_slice()),
        ] {
            for &method in methods {
                assert!(reviewed.insert(method), "duplicate scope for {method}");
                assert_eq!(required_scope_for_method(method), Some(scope), "{method}");
            }
        }
        let registered: std::collections::HashSet<_> =
            gitgui_protocol::WS_METHOD_NAMES.iter().copied().collect();
        assert_eq!(reviewed, registered, "review every RPC's scope");

        let session = AuthSession {
            session_id: "test".into(),
            environment_id: "test".into(),
            scopes: gitgui_protocol::ADMIN_SCOPES
                .iter()
                .map(|scope| (*scope).into())
                .collect(),
            expires_at_unix_ms: u64::MAX,
        };
        assert_eq!(
            authorization_error("unmapped.future.method", &session)
                .unwrap()
                .code,
            error_codes::METHOD_NOT_FOUND
        );
        for method in registered {
            assert!(authorization_error(method, &session).is_none(), "{method}");
            let mut denied = session.clone();
            denied
                .scopes
                .retain(|scope| Some(scope.as_str()) != required_scope_for_method(method));
            assert_eq!(
                authorization_error(method, &denied).unwrap().code,
                error_codes::FORBIDDEN,
                "{method}"
            );
        }
    }

    #[test]
    fn refresh_failure_records_that_mutation_succeeded() {
        let error = applied_refresh_error(repository_not_found_error());
        assert_eq!(error.details.unwrap()["mutationSucceeded"], true);
    }

    #[test]
    fn reviewed_mutations_validate_revisions_and_literal_paths() {
        assert!(validate_revision(&"a".repeat(64)).is_ok());
        assert!(validate_revision("arbitrary patch").is_err());
        assert!(validate_relative_file_path("file [1].txt").is_ok());
        assert!(validate_relative_file_path("../outside").is_err());
        assert!(validate_relative_file_path(".git/config").is_err());
    }

    #[test]
    fn commit_and_amend_validate_raw_bytes_before_trimming() {
        assert!(validate_commit_message("title", None).is_ok());
        assert!(validate_commit_message("title", Some("line 1\nline 2")).is_ok());
        assert!(validate_commit_message("two\nlines", None).is_err());
        assert!(validate_commit_message(&format!("{} ", "é".repeat(2048)), None).is_err());
        assert!(validate_commit_message("title", Some(&" ".repeat(64 * 1024 + 1))).is_err());
        assert!(validate_commit_message("title", Some("bad\0text")).is_err());
    }

    #[test]
    fn environment_identity_is_a_persisted_uuid() {
        let parent = tempfile::tempdir().unwrap();
        let data_dir = parent.path().join("environment");
        let mut first_config = ServerConfig::default();
        first_config.data_dir = Some(data_dir.clone());
        let first = load_startup_state(&first_config).expect("first startup state");
        uuid::Uuid::parse_str(&first.server_id).expect("environment ID is a UUID");

        let mut second_config = ServerConfig::default();
        second_config.data_dir = Some(data_dir);
        let second = load_startup_state(&second_config).expect("second startup state");
        assert_eq!(first.server_id, second.server_id);

        parent.close().expect("remove isolated test state");
    }

    #[tokio::test]
    async fn every_registered_method_is_dispatched() {
        let state = ServerState::new(
            &ServerConfig::default(),
            "127.0.0.1:0".parse().expect("test address"),
            Vec::new(),
        );

        for method in gitgui_protocol::WS_METHOD_NAMES {
            let request = RequestEnvelope {
                id: "registry-probe".to_string(),
                method: (*method).to_string(),
                params: serde_json::json!({}),
            };
            let response = dispatch(request, &state).await;
            let is_unknown_method = match &response {
                ResponseEnvelope::Error(error) => error.error.code == error_codes::METHOD_NOT_FOUND,
                ResponseEnvelope::Success(_) => false,
            };
            assert!(
                !is_unknown_method,
                "{method} is registered but the server does not dispatch it"
            );
        }
    }

    #[test]
    fn creates_and_loads_empty_repository() {
        let parent = tempfile::tempdir().expect("test parent should be creatable");

        let result = create_repository_at(
            parent.path().to_str().expect("test path should be UTF-8"),
            "new-repo",
            Some("main"),
            false,
        )
        .expect("repository should be created");

        assert_eq!(
            result.0.summary.root,
            canonicalize_path(&parent.path().join("new-repo").display().to_string())
        );
        assert!(parent.path().join("new-repo/.git").is_dir());
        assert!(result.1.commits.is_empty());

        parent.close().expect("test repository should be removable");
    }
}
