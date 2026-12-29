// Register an app ACL manifest listing every `#[tauri::command]` we expose.
//
// Issue #221: once the main window loads the editor as remote content,
// Tauri's IPC authority runs the ACL check on every invoke from that origin
// (`!is_local` always gates). App commands are only reachable from a remote
// origin if a capability grants an app-namespace permission for them, and
// those permissions only exist if the app declares an AppManifest.
// `AppManifest::commands([...])` autogenerates an `allow-<slug>` /
// `deny-<slug>` permission per command (underscores become hyphens), which
// `capabilities/*.json` then reference.
//
// The trade-off: declaring an app manifest flips `has_app_acl` to true, so
// app commands become ACL-gated for local content too. The local `default`
// capability therefore has to grant every command the bundled splash/tray UI
// still calls. Keep this list and `capabilities/default.json` in sync with
// the `generate_handler!` list in `src/main.rs`.
fn main() {
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        println!("cargo:rustc-link-arg=/STACK:8388608");
    }
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "get_status",
                "load_editor",
                "login",
                "verify_email_code",
                "begin_browser_auth",
                "open_oauth_handoff",
                "begin_daemon_provision",
                "complete_daemon_provision",
                "logout",
                "choose_folder",
                "sync_now",
                "suggest_tailwind_paths",
                "suggest_panda_config_paths",
                "open_folder",
                "pick_import_folder",
                "list_project_folders",
                "read_project_folder",
                "project_folder_imported",
                "start_folder_import_serve",
                "resume_folder_import_serve",
                "bind_design_system_folder",
                "resolve_design_system_folder",
                "serve_folder_for_design_system",
                "start_component_apply",
                "list_workspaces",
                "init_live",
                "register_live_manifest",
                "read_manifest_slug",
                "list_live_design_systems",
                "unregister_live_source",
                "trigger_live_build",
                "start_setup_command",
                "get_setup_command",
                "current_setup_command",
                "cancel_setup_command",
                "reveal_in_finder",
                "resolve_synced_state_file",
                "detect_installed_editors",
                "open_in_editor",
                "open_external_url",
                "restart_tray",
                "cli_install_status",
                "install_cli",
                "uninstall_cli",
                "mcp_install_status",
                "install_mcp",
                "change_request_cli_status",
                "start_local_agent_import",
                "get_local_agent_import",
                "cancel_local_agent_import",
                "get_local_agent_writeback_diff",
                "request_write_back_confirm",
                "decline_local_agent_writeback",
                "get_mode",
                "join_team_server",
                "show_join_team_server",
                "take_pending_import_request",
                "use_this_mac",
                "open_editor_in_browser",
                "open_import_run_in_browser",
            ]),
        ),
    )
    .expect("failed to run tauri-build");
}
