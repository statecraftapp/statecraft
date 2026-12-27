//! statecraft-sync-core: sync, import and validation logic shared by the CLI
//! and the desktop app.
//!
//! Layered as:
//!   backend_client — HTTP transport, encoding/decoding backend_encoded_json
//!   auth          — token storage (plain-text file)
//!   yjs_schema    — mirrors src/collab/yjsSchema.ts via yrs
//!   serializer    — folder-per-project ↔ Y.Doc
//!   watcher       — notify-debouncer-full per project folder
//!   sync_engine   — per-project Y.Doc, polled sync against Backend

pub mod agent_docs;
pub mod auth;
pub mod auth_lock;
pub mod build_info;
pub mod bundle_upload;
pub mod change_request_cli;
pub mod change_request_git;
pub mod component_source;
pub mod confined_fs;
pub mod backend_client;
pub mod daemon_status;
pub mod bundle_load_check;
pub mod render_check;
pub mod design_system_templates;
pub mod embedded_node;
pub mod folder_links;
pub mod folder_removal;
pub mod project_files;
pub mod project_import;
pub mod folder_apply;
pub mod folder_serve;
pub mod folder_sources;
pub mod git_address;
pub mod handoff_copy;
pub mod importer;
pub mod jsx_sanitize;
pub mod live_source;
pub mod live_status;
pub mod locks;
pub mod fd_limit;
pub mod macos_env;
pub mod mcp_config;
pub mod node_manager;
pub mod open_path;
pub mod own_builds;
pub mod panic_log;
pub mod pkce;
pub mod process_registry;
pub mod publish;
pub mod relay_client;
pub mod secrets;
pub mod serializer;
pub mod session;
pub mod settings;
pub mod setup_command;
pub mod deployment;
pub mod local_agent_run;
pub mod local_stack;
pub mod state_status;
pub mod state_validator;
pub mod sync_daemon;
pub mod sync_engine;
pub mod sync_lock;
pub mod validator;
pub mod watcher;
pub mod workspace_sync_engine;
pub mod workspace_watcher;
pub mod yjs_schema;
