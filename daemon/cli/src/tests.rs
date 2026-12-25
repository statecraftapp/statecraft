    use std::path::{Path, PathBuf};

    use super::*;
    use clap::Parser;
    use statecraft_sync_core::backend_client::{
        AgentImportSource, BackendHttpClient, ComponentEditRow, DesignSystemRow, PreviewStatus,
        StateRenderStatusRow, WorkspaceSummary,
    };
    use statecraft_sync_core::live_source::registry;
    use statecraft_sync_core::state_status::StateLabel;

    #[test]
    fn an_older_server_that_refuses_replace_source_path_gets_a_plain_message() {
        let old = anyhow::anyhow!("ArgumentValidationError: Object contains extra field `replaceSourcePath` that is not in the validator.");
        assert_eq!(
            replace_source_refused("Button", &old),
            "Your team's Statecraft server is older and kept the stored source file for Button. \
             Update the server, or discard the edit and start again."
        );
        // Another validation error is not taken for an older server.
        let other_field = anyhow::anyhow!("ArgumentValidationError: Object contains extra field `foo` that is not in the validator.");
        assert!(replace_source_refused("Button", &other_field).starts_with("Statecraft could not change"));
        let other = anyhow::anyhow!("not signed in");
        assert_eq!(
            replace_source_refused("Button", &other),
            "Statecraft could not change the stored source file for Button: not signed in"
        );
    }

    /// Another member's log path names their home folder. It is shown only
    /// when the file is on this computer.
    #[test]
    fn a_log_path_is_shown_only_when_the_log_is_on_this_computer() {
        let home = tempfile::tempdir().unwrap();
        let log = home.path().join("code/app/.statecraft-live-build/ui/build.log");
        std::fs::create_dir_all(log.parent().unwrap()).unwrap();
        std::fs::write(&log, "x").unwrap();
        let here = "~/code/app/.statecraft-live-build/ui/build.log";
        assert_eq!(log_on_this_computer(here, Some(home.path())), Some(log));
        assert_eq!(log_on_this_computer("~/elsewhere/build.log", Some(home.path())), None);
        assert_eq!(log_on_this_computer(here, None), None);
    }

    #[cfg(unix)]
    #[test]
    fn publish_resolves_a_symlinked_repo_root_and_scratch_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let real = tmp.path().join("real");
        std::fs::create_dir_all(&real).unwrap();
        let link = tmp.path().join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let real = real.canonicalize().unwrap();
        let mut args = PublishCliArgs {
            repo_root: Some(link.clone()),
            scratch_dir: Some(link.join(".statecraft-live-build/acme")),
            ..Default::default()
        };
        resolve_publish_paths(&mut args);
        assert_eq!(args.repo_root.as_deref(), Some(real.as_path()));
        assert_eq!(args.scratch_dir, Some(real.join(".statecraft-live-build/acme")));
    }

    #[test]
    fn component_edit_source_refuses_a_file_from_a_package() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        assert!(std::process::Command::new("git").arg("-C").arg(root).args(["init", "-q"]).status().unwrap().success());
        std::fs::create_dir_all(root.join("node_modules/fakeui/src")).unwrap();
        std::fs::write(root.join("node_modules/fakeui/src/Button.tsx"), "").unwrap();
        let err = locate_component_source(root, "Button", Some("node_modules/fakeui/src/Button.tsx")).unwrap_err();
        assert_eq!(
            err.to_string(),
            "node_modules/fakeui/src/Button.tsx comes from a package, so it cannot be edited here. No files were changed."
        );
    }

    #[test]
    fn component_edit_source_refuses_a_file_outside_the_repository() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("acme");
        std::fs::create_dir_all(&root).unwrap();
        assert!(std::process::Command::new("git").arg("-C").arg(&root).args(["init", "-q"]).status().unwrap().success());
        std::fs::write(tmp.path().join("Button.tsx"), "").unwrap();
        let err = locate_component_source(&root, "Button", Some("../Button.tsx")).unwrap_err();
        assert!(err.to_string().starts_with("../Button.tsx is outside the repository at "), "{err}");
        assert!(err.to_string().ends_with("No files were changed."), "{err}");
    }

    #[cfg(unix)]
    #[test]
    fn component_edit_source_keeps_a_linked_workspace_package_as_its_real_path() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        assert!(std::process::Command::new("git").arg("-C").arg(root).args(["init", "-q"]).status().unwrap().success());
        std::fs::create_dir_all(root.join("packages/ui/src")).unwrap();
        std::fs::write(root.join("packages/ui/src/Button.tsx"), "").unwrap();
        std::fs::create_dir_all(root.join("node_modules")).unwrap();
        std::os::unix::fs::symlink(root.join("packages/ui"), root.join("node_modules/ui")).unwrap();
        let rel = locate_component_source(root, "Button", Some("node_modules/ui/src/Button.tsx")).unwrap();
        assert_eq!(rel, "packages/ui/src/Button.tsx");
        let rel = locate_component_source(root, "Button", Some("packages/ui/src/Button.tsx")).unwrap();
        assert_eq!(rel, "packages/ui/src/Button.tsx");
    }

    fn planned(rel: &str, create: bool) -> statecraft_sync_core::folder_apply::PlannedFile {
        statecraft_sync_core::folder_apply::PlannedFile {
            rel: rel.to_string(),
            sha256_before: String::new(),
            sha256_after: String::new(),
            bytes: 1,
            create,
        }
    }

    #[test]
    fn the_folder_apply_confirmation_marks_new_files() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::write(dir.path().join("src/App.tsx"), b"app").unwrap();
        let files = vec![
            planned("src/App.tsx", false),
            planned("src/assets/hero.png", true),
            planned("src/Checkout.tsx", false),
        ];
        let frame = apply_confirm_frame("twenty-ui", dir.path(), &files);
        assert_eq!(frame["files"], serde_json::json!(["src/App.tsx", "src/assets/hero.png", "src/Checkout.tsx"]));
        assert_eq!(frame["newFiles"], serde_json::json!(["src/assets/hero.png", "src/Checkout.tsx"]));
        assert_eq!(frame["summary"], "1 changed file, 2 new files");

        let text = apply_confirm_text("twenty-ui", dir.path(), &files);
        assert!(text.starts_with("Statecraft wants to write 3 files into twenty-ui: 1 changed file, 2 new files.\n"), "{text}");
        assert!(text.contains("\n  src/App.tsx\n"), "{text}");
        assert!(text.contains("\n  src/assets/hero.png (new)\n"), "{text}");
        assert!(text.contains("\n  src/Checkout.tsx (new)\n"), "{text}");
        assert!(text.ends_with("Type approve and press Enter to write them. Anything else cancels."), "{text}");
    }

    fn stored_row(state_id: &str, parse: Option<&str>, runtime: Option<&str>) -> StateRenderStatusRow {
        use statecraft_sync_core::backend_client::{StateRenderParseError, StateRenderRuntimeError};
        StateRenderStatusRow {
            state_id: state_id.into(),
            parse_error: parse.map(|m| StateRenderParseError {
                message: m.into(),
                line: Some(4.0),
                column: None,
            }),
            runtime_error: runtime.map(|m| StateRenderRuntimeError {
                message: m.into(),
                hint_title: None,
                hint_suggestion: None,
                offending_component: None,
            }),
            reported_at: 1_000.0,
            source: Some("browser".into()),
        }
    }

    fn project_long_help(sub: &str) -> String {
        let mut cmd = <Cli as clap::CommandFactory>::command();
        cmd.find_subcommand_mut("project")
            .and_then(|p| p.find_subcommand_mut(sub))
            .unwrap()
            .render_long_help()
            .to_string()
    }

    /// Without `--wait`, errors used to print and then exit 0, though the
    /// help promised 1. A script checking the exit code saw a pass.
    #[test]
    fn project_errors_exits_1_when_a_state_has_a_stored_error() {
        let rows = vec![
            stored_row("a", None, None),
            stored_row("b", None, Some("useTheme must be used inside ThemeProvider")),
        ];
        let failing = rows_with_errors(&rows, None);
        assert_eq!(failing.len(), 1);
        assert_eq!(stored_errors_exit(&failing).code(), 1);
        assert_eq!(stored_errors_exit(&rows_with_errors(&rows[..1], None)).code(), 0);
    }

    /// `project status --json` callers read every state's row from `rows`,
    /// including clean ones. The failing rows are in `errors`.
    #[test]
    fn project_errors_json_keeps_every_row_and_lists_errors_apart() {
        let rows = vec![
            stored_row("a", None, None),
            stored_row("b", None, Some("useTheme must be used inside ThemeProvider")),
        ];
        let record = project_errors_record("p1", None, &rows, None, None, false);
        let ids = |key: &str| -> Vec<String> {
            record[key].as_array().unwrap().iter().map(|r| r["stateId"].as_str().unwrap().to_string()).collect()
        };
        assert_eq!(ids("rows"), ["a", "b"], "{record}");
        assert_eq!(ids("errors"), ["b"], "{record}");
        assert_eq!(record["outcome"], "failed");

        let one = project_errors_record("p1", Some("A"), &rows, Some("a"), None, false);
        assert_eq!(one["rows"].as_array().unwrap().len(), 1, "{one}");
        assert_eq!(one["errors"].as_array().unwrap().len(), 0, "{one}");
        assert_eq!(one["outcome"], "ok");
    }

    /// A missing project used to exit 1, the code for "a state has an
    /// error". The help and the code share `ErrorsExit`, so check both say 3.
    #[test]
    fn project_errors_exit_codes_match_the_help() {
        assert_eq!(ErrorsExit::NotFound.code(), 3);
        let help = project_long_help("errors");
        for (exit, words) in [
            (ErrorsExit::Clean, "no state has a stored error"),
            (ErrorsExit::HasErrors, "at least 1 state has a stored error"),
            (ErrorsExit::CannotCheck, "the command could not run"),
            (ErrorsExit::NotFound, "the project or state was not found"),
            (ErrorsExit::TimedOut, "the wait timed out"),
        ] {
            let line = format!("{:<5}{words}", exit.code());
            assert!(help.contains(&line), "missing `{line}` in:\n{help}");
        }
        let record = project_not_found_record("acme/nope", "Project 'acme/nope' not found.");
        assert_eq!(record["outcome"], "not_found");
    }

    #[test]
    fn project_status_still_runs_project_errors() {
        let cli = Cli::try_parse_from(["statecraft", "project", "status", "acme/app", "--state", "receipt"]).unwrap();
        match cli.command {
            Cmd::Project { command: ProjectCmd::Errors { project, state, .. } } => {
                assert_eq!(project, "acme/app");
                assert_eq!(state.as_deref(), Some("receipt"));
            }
            _ => panic!("`project status` did not parse as `project errors`"),
        }
        let mut cmd = <Cli as clap::CommandFactory>::command();
        let project_help = cmd.find_subcommand_mut("project").unwrap().render_long_help().to_string();
        assert!(project_help.contains("errors"), "{project_help}");
        assert!(!project_help.contains("status"), "the old name should be hidden:\n{project_help}");
    }

    /// `--state` used to compare the `_order.json` slug with stored state IDs,
    /// so it never matched and the command said "no errors". The filter now
    /// takes the ID that `choose_state` resolved from a slug or name.
    #[test]
    fn project_errors_state_filter_matches_by_resolved_id() {
        use statecraft_sync_core::state_status::{match_state, StateMatch};
        let labels = vec![StateLabel {
            id: "k57abc".into(),
            slug: "checkout-form".into(),
            name: "Checkout form".into(),
        }];
        let rows = vec![stored_row("k57abc", Some("Unexpected token"), None)];
        // The old comparison: slug against stored ID finds nothing.
        assert!(rows_with_errors(&rows, Some("checkout-form")).is_empty());
        for wanted in ["checkout-form", "Checkout form", "k57abc"] {
            let StateMatch::Found(found) = match_state(&labels, wanted) else {
                panic!("{wanted}");
            };
            let id = &found.id;
            assert_eq!(rows_with_errors(&rows, Some(id)).len(), 1, "{wanted}");
        }
        let text = stored_errors_text(&rows, Some(&labels), 61_000.0, "");
        assert!(text.starts_with("\"Checkout form\"\n"), "{text}");
        assert!(text.contains("  Code error: Unexpected token (line 4)\n"), "{text}");
        assert!(text.contains("  Seen in a browser, 1 minute ago.\n"), "{text}");
        assert!(stored_errors_text(&rows, None, 61_000.0, "").starts_with("State with ID k57abc\n"));
    }

    #[test]
    fn project_errors_timeout_help_does_not_mention_a_build() {
        let help = project_long_help("errors");
        let timeout = help.split("--timeout").nth(1).unwrap_or_default();
        let timeout = timeout.split("--json").next().unwrap_or_default();
        assert!(timeout.contains("Seconds to wait"), "{timeout}");
        assert!(!timeout.to_lowercase().contains("build"), "{timeout}");
    }

    /// Every command that lists its exit codes gives the code it uses when it
    /// cannot run, such as when signed out, and that code is not 1.
    #[test]
    fn documented_exit_codes_include_the_code_for_a_failed_run() {
        let cases: [(&[&str], &str); 6] = [
            (&["project", "errors", "a/b"], "2    the command could not run"),
            (&["project", "check", "a/b"], "2    the states could not be rendered"),
            (&["design-system", "rebuild", "a/b"], "2    the command could not run"),
            (&["design-system", "status", "a/b"], "2    the command could not run"),
            (&["live", "build", "a/b"], "2    the command could not run"),
            (&["live", "status", "a/b"], "2    the command could not run"),
        ];
        for (args, line) in cases {
            let mut argv = vec!["statecraft"];
            argv.extend_from_slice(args);
            let cli = Cli::try_parse_from(&argv).unwrap();
            assert_eq!(exit_code_when_command_fails(&cli.command), Some(2), "{args:?}");

            let mut cmd = <Cli as clap::CommandFactory>::command();
            let help = cmd
                .find_subcommand_mut(args[0])
                .and_then(|c| c.find_subcommand_mut(args[1]))
                .unwrap()
                .render_long_help()
                .to_string();
            assert!(help.contains(line), "{args:?} help is missing `{line}`:\n{help}");
        }
        let cli = Cli::try_parse_from(["statecraft", "project", "list"]).unwrap();
        assert_eq!(exit_code_when_command_fails(&cli.command), None);
    }

    /// When the states cannot be rendered, for example with no sync folder,
    /// `project check` still shows the stored errors and exits 2.
    #[test]
    fn project_check_shows_stored_errors_when_it_cannot_render() {
        assert_eq!(PROJECT_CHECK_UNAVAILABLE, 2);
        assert!(project_long_help("check").contains("2    the states could not be rendered"));

        let rows = vec![stored_row("k57abc", None, Some("useTheme must be used inside ThemeProvider"))];
        let stored = stored_errors_json(Some(&rows), None);
        let record = project_check_unavailable_record("acme/app", "p1", "no sync folder is set up.", stored);
        assert_eq!(record["outcome"], "unavailable");
        assert_eq!(record["reason"], "no sync folder is set up.");
        assert_eq!(record["storedErrors"][0]["stateId"], "k57abc");
        assert_eq!(
            record["storedErrors"][0]["runtimeError"]["message"],
            "useTheme must be used inside ThemeProvider"
        );

        let text = project_check_stored_text(Some(&rows), None, 1_000.0);
        assert!(text.starts_with("Errors stored on the server"), "{text}");
        assert!(text.contains("  State with ID k57abc\n"), "{text}");
        assert!(text.contains("    Render error: useTheme must be used inside ThemeProvider\n"), "{text}");
        assert_eq!(project_check_stored_text(Some(&[]), None, 0.0), "No errors stored on the server.\n");
        assert_eq!(project_check_stored_text(None, None, 0.0), "");
        let unread = project_check_unavailable_record("acme/app", "p1", "x", stored_errors_json(None, None));
        assert!(unread["storedErrors"].is_null());
    }

    #[test]
    fn project_check_json_says_the_render_ran_in_node() {
        let report = statecraft_sync_core::render_check::RenderReport {
            ok: true,
            ..Default::default()
        };
        let record = project_check_record("acme/app", "p1", "ui", &report, serde_json::json!([]));
        assert_eq!(record["outcome"], "ok");
        assert_eq!(record["renderedIn"], "node");
        let note = record["note"].as_str().unwrap();
        assert!(note.contains("not a browser"), "{note}");
        assert!(note.contains("`node:http`"), "{note}");
    }

    #[test]
    fn local_start_reports_a_failed_sign_in_and_carries_on() {
        let ok = start_message("http://127.0.0.1:5173", None);
        assert_eq!(ok, "Statecraft is running at http://127.0.0.1:5173. The statecraft command now uses it.");
        let err = anyhow::anyhow!("renaming cli-auth.json");
        let warn = start_message("http://127.0.0.1:5173", Some(&err));
        assert!(warn.starts_with("Statecraft is running at http://127.0.0.1:5173."), "{warn}");
        assert!(warn.contains("could not sign in to it: renaming cli-auth.json."), "{warn}");
        assert!(warn.contains("try again the next time"), "{warn}");
    }

    /// `sync` takes a positional folder AND has a `status` subcommand, so the
    /// two spellings must not shadow each other. Pinned because the disambiguation
    /// is entirely in clap attributes (`args_conflicts_with_subcommands` +
    /// `subcommand_negates_reqs`) — nothing in the code below would fail if
    /// someone dropped them, it would just silently start reading `status` as a
    /// folder name and try to sync into a directory called "status".
    #[test]
    fn journey_import_takes_a_folder_instead_of_a_repo() {
        let cli = Cli::try_parse_from([
            "statecraft",
            "journey",
            "import",
            "--folder",
            "/tmp/work",
            "--workspace",
            "acme",
            "--design-system",
            "acme-ui",
            "--journey",
            "Domain setup",
            "--summary",
            "Add a custom domain.",
        ])
        .expect("should parse");
        match cli.command {
            Cmd::Journey {
                command: JourneyCmd::Import { repo, folder, .. },
            } => {
                assert!(repo.is_none());
                assert_eq!(folder.as_deref(), Some(Path::new("/tmp/work")));
            }
            _ => panic!("wrong command"),
        }
    }

    #[test]
    fn run_setup_command_takes_a_design_system_or_an_import() {
        let base = ["statecraft", "local", "run-setup-command", "--command", "npm install", "--cwd", "/r"];
        let with = |extra: &[&'static str]| {
            let mut args: Vec<&str> = base.to_vec();
            args.extend_from_slice(extra);
            Cli::try_parse_from(args)
        };
        assert!(with(&["--workspace", "w", "--slug", "acme-ui"]).is_ok());
        assert!(with(&["--manifest", "/c/setup-manifest.yaml", "--repo-root", "/r"]).is_ok());
        assert!(with(&["--workspace", "w"]).is_err(), "a workspace needs a slug");
        assert!(with(&["--manifest", "/c/setup-manifest.yaml"]).is_err(), "a manifest needs a repo root");
        assert!(
            with(&["--workspace", "w", "--slug", "s", "--manifest", "/m", "--repo-root", "/r"]).is_err(),
            "not both"
        );
    }

    fn server(backend: &str, site: &str, local: bool) -> statecraft_sync_core::deployment::DeploymentOverride {
        statecraft_sync_core::deployment::DeploymentOverride {
            backend_url: backend.into(),
            site_url: site.into(),
            canvas_url: "https://canvas.example.com".into(),
            local,
        }
    }

    #[test]
    fn login_takes_the_server_address_on_its_own_or_with_server() {
        let address = |args: &[&str]| match Cli::try_parse_from(args).map(|c| c.command) {
            Ok(Cmd::Login { address, server, .. }) => Ok(address.or(server)),
            Ok(_) => panic!("wrong command"),
            Err(e) => Err(e),
        };
        assert_eq!(
            address(&["statecraft", "login", "https://editor.example.com"]).unwrap().as_deref(),
            Some("https://editor.example.com")
        );
        assert_eq!(
            address(&["statecraft", "login", "--server", "https://editor.example.com"]).unwrap().as_deref(),
            Some("https://editor.example.com")
        );
        assert_eq!(address(&["statecraft", "login"]).unwrap(), None);
        assert!(
            address(&["statecraft", "login", "https://a.example.com", "--server", "https://b.example.com"]).is_err(),
            "an address and --server together must be refused"
        );
        assert!(address(&["statecraft", "login", "https://editor.example.com", "--email", "a@example.com"]).is_ok());
        for removed in [["--url", "https://x.example.com"], ["--site-url", "https://x.example.com"]] {
            assert!(address(&["statecraft", "login", removed[0], removed[1]]).is_err(), "{} is removed", removed[0]);
        }
        assert!(address(&["statecraft", "login", "--signup"]).is_err(), "--signup is removed");
    }

    #[test]
    fn login_with_an_address_ignores_the_environment_variables() {
        let given = server("https://api.example.com", "https://editor.example.com", false);
        let target = login_target(
            Some(given.clone()),
            Some(given),
            Some("http://127.0.0.1:9999".into()),
            Some("http://editor.localhost:9998".into()),
            true,
        )
        .unwrap();
        assert_eq!(target.backend_url, "https://api.example.com");
        assert_eq!(target.site_url, "https://editor.example.com");
    }

    #[test]
    fn login_with_no_address_uses_the_environment_then_the_saved_server() {
        let saved = server("https://api.example.com", "https://editor.example.com", false);

        let from_env = login_target(None, Some(saved.clone()), Some("http://127.0.0.1:9999".into()), None, false)
            .unwrap();
        assert_eq!(from_env.backend_url, "http://127.0.0.1:9999");
        assert_eq!(from_env.site_url, "https://editor.example.com");

        let from_saved = login_target(None, Some(saved), None, None, false).unwrap();
        assert_eq!(from_saved.backend_url, "https://api.example.com");
        assert_eq!(from_saved.site_url, "https://editor.example.com");

        let local = server("http://127.0.0.1:3290", "http://editor.localhost:6310", true);
        let from_local = login_target(None, Some(local), None, None, false).unwrap();
        assert_eq!(from_local.backend_url, "http://127.0.0.1:3290");
        assert_eq!(from_local.site_url, "http://editor.localhost:6310");
    }

    #[test]
    fn login_with_no_address_and_nothing_saved_asks_for_one() {
        let err = login_target(None, None, None, None, false).unwrap_err().to_string();
        assert!(err.contains("statecraft login https://editor.example.com"), "{err}");
        assert!(err.contains("statecraft local start"), "{err}");

        let dev = login_target(None, None, None, None, true).unwrap();
        assert_eq!(dev.backend_url, statecraft_sync_core::build_info::DEFAULT_BACKEND_URL);
        assert_eq!(dev.site_url, statecraft_sync_core::build_info::DEFAULT_SITE_URL);
    }

    #[test]
    fn password_sign_in_for_an_unknown_email_points_at_the_browser() {
        let err = password_sign_in_error(
            anyhow::anyhow!("Backend auth:signIn error: Uncaught Error: InvalidAccountId"),
            "https://editor.example.com",
        )
        .to_string();
        assert!(err.contains("Create an account in your browser at https://editor.example.com"), "{err}");

        let other = password_sign_in_error(anyhow::anyhow!("InvalidSecret"), "https://editor.example.com");
        assert_eq!(other.to_string(), "InvalidSecret");
    }

    #[test]
    fn journey_import_refuses_a_folder_and_a_repo_together() {
        // The two arms are mutually exclusive at the mutation too: a folder run
        // carrying a repo is a server-side validation error, so clap has to
        // make the combination unconstructable.
        let err = Cli::try_parse_from([
            "statecraft",
            "journey",
            "import",
            "acme/app",
            "--folder",
            "/tmp/work",
            "--workspace",
            "acme",
            "--design-system",
            "acme-ui",
            "--journey",
            "J",
            "--summary",
            "S",
        ]);
        assert!(err.is_err(), "repo + --folder must be refused");
    }

    fn survey_args(extra: &[&str]) -> Vec<String> {
        ["statecraft", "journey", "survey", "acme/app", "--design-system", "acme-ui"]
            .iter()
            .chain(extra)
            .map(|s| s.to_string())
            .collect()
    }

    #[test]
    fn journey_survey_pick_needs_wait() {
        // Without --wait the command exits before the list exists, so there is
        // nothing to pick from.
        assert!(Cli::try_parse_from(survey_args(&["--pick", "all"])).is_err());
        let cli = Cli::try_parse_from(survey_args(&["--wait", "--pick", "j-checkout-00,j-signup-01"])).unwrap();
        match cli.command {
            Cmd::Journey {
                command: JourneyCmd::Survey { pick, wait, .. },
            } => {
                assert!(wait);
                assert_eq!(pick.unwrap(), vec!["j-checkout-00", "j-signup-01"]);
            }
            _ => panic!("expected journey survey"),
        }
    }

    /// `journey import`, `survey`, `pick` and `refine` take `--agent` and
    /// `--timeout`, as `export` does.
    #[test]
    fn journey_commands_take_an_agent_and_a_timeout() {
        let import = [
            "journey", "import", "acme/app", "--design-system", "acme-ui", "--journey", "Checkout",
            "--summary", "Pay.", "--agent", "codex", "--timeout", "60",
        ];
        match parses(&import) {
            Cmd::Journey { command: JourneyCmd::Import { agent, timeout, wait, .. } } => {
                assert_eq!(agent.as_deref(), Some("codex"));
                assert_eq!(timeout, Some(60));
                assert!(!wait, "the command turns on waiting only when an agent runs");
            }
            _ => panic!("expected journey import"),
        }
        match Cli::try_parse_from(survey_args(&["--agent", "claude-code", "--wait", "--pick", "all"])).unwrap().command {
            Cmd::Journey { command: JourneyCmd::Survey { agent, timeout, .. } } => {
                assert_eq!(agent.as_deref(), Some("claude-code"));
                assert_eq!(timeout, None);
            }
            _ => panic!("expected journey survey"),
        }
        match parses(&["journey", "pick", "run1", "j1", "j2", "--agent", "codex", "--timeout", "0"]) {
            Cmd::Journey { command: JourneyCmd::Pick { journey_ids, agent, timeout, .. } } => {
                assert_eq!(journey_ids, ["j1", "j2"]);
                assert_eq!(agent.as_deref(), Some("codex"));
                assert_eq!(timeout, Some(0));
            }
            _ => panic!("expected journey pick"),
        }
        match parses(&["journey", "refine", "run1", "Add an error state", "--agent", "codex"]) {
            Cmd::Journey { command: JourneyCmd::Refine { text, agent, timeout, .. } } => {
                assert_eq!(text, "Add an error state");
                assert_eq!(agent.as_deref(), Some("codex"));
                assert_eq!(timeout, None);
            }
            _ => panic!("expected journey refine"),
        }
        let help = long_help(&Cli::command(), &["journey"]).split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(
            help.contains("These use Statecraft's Anthropic key if it has one. Otherwise your coding agent does the work."),
            "{help}"
        );
        assert!(!help.contains("These need an Anthropic key"), "{help}");
    }

    /// A server on loopback that answers each function by its path, and keeps
    /// each request's JSON body.
    async fn routed_server(
        routes: &'static [(&'static str, &'static str)],
    ) -> (String, std::sync::Arc<std::sync::Mutex<Vec<serde_json::Value>>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let kept = seen.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let mut req = Vec::new();
                let mut buf = [0u8; 4096];
                let body = loop {
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        break String::new();
                    }
                    req.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&req).to_string();
                    if let Some(end) = text.find("\r\n\r\n") {
                        let len = text[..end]
                            .lines()
                            .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().to_string()))
                            .and_then(|v| v.parse::<usize>().ok())
                            .unwrap_or(0);
                        if req.len() >= end + 4 + len {
                            break text[end + 4..].to_string();
                        }
                    }
                };
                let sent: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
                let path = sent["path"].as_str().unwrap_or_default().to_string();
                statecraft_sync_core::locks::lock_recover(&kept).push(sent);
                let value = routes.iter().find(|(p, _)| *p == path).map(|(_, v)| *v).unwrap_or("null");
                let res_body = format!(r#"{{"status":"success","value":{value}}}"#);
                let res = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\
                     Content-Length: {}\r\nConnection: close\r\n\r\n{res_body}",
                    res_body.len(),
                );
                let _ = sock.write_all(res.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });
        (format!("http://{addr}"), seen)
    }

    /// Commands that work in a workspace, such as `journey survey` and
    /// `project create`, accept a design system as an ID, a slug or
    /// `workspace/slug`. `design-system list` prints the last form.
    #[tokio::test]
    async fn a_design_system_in_a_workspace_accepts_every_reference_form() {
        let (url, _) = routed_server(&[
            (
                "workspaces:list",
                r#"[{"_id":"w1","name":"My workspace","slug":"my-workspace","role":"owner"},
                    {"_id":"w2","name":"Other","slug":"other","role":"owner"}]"#,
            ),
            (
                "designSystems:listForWorkspace",
                r#"[{"_id":"ds1","workspaceId":"w1","name":"Twenty","slug":"twenty","yaml":"","updatedAt":0}]"#,
            ),
        ])
        .await;
        let client = BackendHttpClient::new(url).with_token("jwt");
        for hint in ["ds1", "twenty", "my-workspace/twenty", "w1/twenty", " my-workspace/twenty "] {
            let row = resolve_design_system_row(&client, "w1", hint)
                .await
                .unwrap_or_else(|e| panic!("{hint}: {e:#}"));
            assert_eq!(row.id, "ds1", "{hint}");
        }
        let err = resolve_design_system_row(&client, "w1", "other/twenty")
            .await
            .expect_err("a design system in another workspace");
        assert!(err.to_string().contains("other"), "{err:#}");

        // The workspace in `workspace/slug` stands in for `--workspace`.
        assert_eq!(workspace_for_design_system(None, "my-workspace/twenty"), Some("my-workspace"));
        assert_eq!(workspace_for_design_system(Some("w1"), "my-workspace/twenty"), Some("w1"));
        assert_eq!(workspace_for_design_system(None, "twenty"), None);
    }

    /// The run is handed to the coding agent only when Statecraft has no key.
    #[tokio::test]
    async fn a_journey_run_names_the_coding_agent_only_when_there_is_no_key() {
        let source = AgentImportSource::Repo { repo_path: "acme/app", host: None, git_ref: None };
        let pick = |wanted: Option<&str>| Ok((wanted.unwrap_or("claude-code").to_string(), "Claude Code".to_string()));

        let (url, seen) = routed_server(&[
            ("agentKeys:getAnthropicKeyInfo", r#"{"hasKey":false,"platformKeyConfigured":false}"#),
            ("journeyImports:create", r#"{"runId":"r1"}"#),
        ])
        .await;
        let client = BackendHttpClient::new(url).with_token("jwt");
        let (run, agent) = create_journey_run(&client, "w1", "ds1", "react", &source, None, Some("codex"), pick)
            .await
            .unwrap();
        assert_eq!(run, "r1");
        assert_eq!(agent, Some(("codex".to_string(), "Claude Code".to_string())));
        let create = statecraft_sync_core::locks::lock_recover(&seen)
            .iter()
            .find(|b| b["path"] == "journeyImports:create")
            .cloned()
            .expect("the run was created");
        assert_eq!(create["args"][0]["codingAgent"], "Claude Code");

        let (url, seen) = routed_server(&[
            ("agentKeys:getAnthropicKeyInfo", r#"{"hasKey":true}"#),
            ("journeyImports:create", r#"{"runId":"r2"}"#),
        ])
        .await;
        let client = BackendHttpClient::new(url).with_token("jwt");
        let never = |_: Option<&str>| -> Result<(String, String)> { panic!("no agent is needed with a key") };
        let (run, agent) = create_journey_run(&client, "w1", "ds1", "react", &source, None, Some("codex"), never)
            .await
            .unwrap();
        assert_eq!((run.as_str(), agent), ("r2", None));
        let create = statecraft_sync_core::locks::lock_recover(&seen)
            .iter()
            .find(|b| b["path"] == "journeyImports:create")
            .cloned()
            .expect("the run was created");
        assert!(create["args"][0].get("codingAgent").is_none(), "{create}");
    }

    /// Picks and refinements need an agent only when the run was handed to
    /// one. Then the usual rule chooses it.
    #[test]
    fn picks_and_refinements_start_an_agent_only_on_a_handed_off_run() {
        let never = |_: Option<&str>| -> Result<(String, String)> { panic!("the run uses Statecraft's key") };
        assert_eq!(agent_for_journey_run(None, Some("codex"), never).unwrap(), None);
        let handoff = ("survey1".to_string(), "Claude Code".to_string());
        let pick = |wanted: Option<&str>| Ok((wanted.unwrap_or("claude-code").to_string(), "Codex".to_string()));
        assert_eq!(
            agent_for_journey_run(Some(&handoff), Some("codex"), pick).unwrap(),
            Some(("codex".to_string(), "Codex".to_string()))
        );
        let none_installed = |_: Option<&str>| -> Result<(String, String)> { anyhow::bail!("no coding agent") };
        assert!(agent_for_journey_run(Some(&handoff), None, none_installed).is_err());
    }

    /// On a timeout the command stops the agent and tells the server why, so
    /// the run does not wait for an agent that is no longer there.
    #[tokio::test]
    async fn a_journey_wait_that_times_out_stops_the_agent_and_tells_the_server() {
        let (url, seen) = routed_server(&[(
            "journeyImports:getById",
            r#"{"_id":"run1","status":"building","framework":"react","workspaceId":"w1","repoSource":{"kind":"github","repo":"acme/app"},"updatedAt":1}"#,
        )])
        .await;
        let client = BackendHttpClient::new(url).with_token("jwt");
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let tx = std::sync::Mutex::new(Some(tx));
        let agent = coding_agent::watch_agent(
            &client,
            "survey1",
            move || {
                if let Some(tx) = statecraft_sync_core::locks::lock_recover(&tx).take() {
                    let _ = tx.send(());
                }
            },
            async move {
                // The agent works until it is cancelled.
                let _ = rx.await;
                coding_agent::tests::snapshot("cancelled", "Cancelled.")
            },
        );
        let end = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            wait_journey_runs(
                &client,
                &["run1".to_string()],
                true,
                Some(1),
                Some(agent),
                "statecraft journey pick",
                std::future::pending(),
            ),
        )
        .await
        .expect("the wait did not end");
        assert!(matches!(end, Ok(JourneyWaitEnd::TimedOut(_))));
        let seen = statecraft_sync_core::locks::lock_recover(&seen);
        let report = seen
            .iter()
            .find(|b| b["path"] == "localAgentTasks:reportAgentStopped")
            .expect("the server was told the agent stopped");
        assert_eq!(report["args"][0]["runId"], "survey1");
        assert_eq!(
            report["args"][0]["error"],
            "`statecraft journey pick` stopped waiting after 1 seconds, so it stopped the coding agent."
        );
    }

    #[test]
    fn journey_survey_pick_takes_all_or_ids() {
        let v = |xs: &[&str]| xs.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(parse_journey_pick(&v(&["all"])).unwrap(), JourneyPick::All);
        assert_eq!(
            parse_journey_pick(&v(&[" j-a ", "j-b"])).unwrap(),
            JourneyPick::Ids(v(&["j-a", "j-b"]))
        );
        assert!(parse_journey_pick(&v(&["all", "j-a"])).is_err());
        assert!(parse_journey_pick(&v(&["", " "])).is_err());
    }

    #[test]
    fn journey_survey_takes_a_folder_instead_of_a_repo() {
        let args = ["statecraft", "journey", "survey", "--folder", ".", "--design-system", "acme-ui"];
        match Cli::try_parse_from(args).unwrap().command {
            Cmd::Journey {
                command: JourneyCmd::Survey { repo, folder, .. },
            } => {
                assert_eq!(repo, None);
                assert_eq!(folder, Some(PathBuf::from(".")));
            }
            _ => panic!("expected journey survey"),
        }
        assert!(Cli::try_parse_from(survey_args(&["--folder", "."])).is_err());
    }

    fn ws(slug: &str) -> WorkspaceSummary {
        WorkspaceSummary {
            id: format!("id-{slug}"),
            name: slug.to_string(),
            slug: slug.to_string(),
            role: "owner".to_string(),
        }
    }

    #[test]
    fn a_workspace_ref_splits_on_the_first_slash() {
        assert_eq!(
            parse_workspace_ref("acme/acme-ui"),
            WorkspaceRef::Full { workspace: "acme", name: "acme-ui" }
        );
        assert_eq!(parse_workspace_ref(" acme-ui "), WorkspaceRef::Bare("acme-ui"));
    }

    #[test]
    fn a_bare_name_needs_exactly_one_workspace() {
        let one = [ws("acme")];
        assert_eq!(sole_workspace(&one).map(|w| w.slug.as_str()), Some("acme"));
        assert!(sole_workspace(&[]).is_none());
        assert!(sole_workspace(&[ws("acme"), ws("demos")]).is_none());
    }

    #[test]
    fn a_bare_name_in_several_workspaces_fails_with_the_full_names() {
        let full = vec!["acme/ui".to_string(), "demos/ui".to_string()];
        let err = bare_name_error("design system", "ui", 2, &full, "statecraft design-system list")
            .to_string();
        assert!(err.contains("acme/ui or demos/ui"), "{err}");
        assert!(err.contains("you belong to 2"), "{err}");

        // A match in only 1 of several workspaces still fails, so adding the
        // name to another workspace later cannot change what a command does.
        let err = bare_name_error("project", "home", 3, &["acme/home".to_string()], "x").to_string();
        assert!(err.contains("`workspace/name`: acme/home"), "{err}");

        let err = bare_name_error("project", "home", 2, &[], "statecraft project list").to_string();
        assert!(err.contains("No project called 'home'"), "{err}");
        assert!(err.contains("statecraft project list"), "{err}");

        let err = bare_name_error("project", "home", 0, &[], "x").to_string();
        assert!(err.contains("statecraft workspace create"), "{err}");
    }

    #[test]
    fn local_mode_defaults_to_the_only_workspace() {
        let one = [ws("my-workspace")];
        let chosen = choose_workspace(&one, None, true).unwrap();
        assert_eq!(chosen.slug, "my-workspace");
        // A blank flag counts as no flag.
        assert_eq!(choose_workspace(&one, Some("  "), true).unwrap().slug, "my-workspace");
    }

    #[test]
    fn local_mode_with_no_workspace_says_how_to_create_one() {
        let err = choose_workspace(&[], None, true).unwrap_err().to_string();
        assert_eq!(err, NO_WORKSPACE_MESSAGE);
    }

    #[test]
    fn local_mode_with_several_workspaces_lists_them_and_never_picks() {
        let many = [ws("acme"), ws("demos")];
        let err = choose_workspace(&many, None, true).unwrap_err().to_string();
        assert!(err.contains("You belong to 2 workspaces"), "{err}");
        assert!(err.contains("`--workspace`: acme, demos."), "{err}");
    }

    #[test]
    fn a_team_server_needs_the_workspace_named_even_with_one() {
        for workspaces in [vec![], vec![ws("acme")], vec![ws("acme"), ws("demos")]] {
            let err = choose_workspace(&workspaces, None, false).unwrap_err().to_string();
            assert!(err.contains("`--workspace <workspace>`"), "{err}");
            assert!(err.contains("team server"), "{err}");
        }
    }

    #[test]
    fn a_named_workspace_is_used_in_either_mode() {
        let many = [ws("acme"), ws("demos")];
        for local in [true, false] {
            assert_eq!(choose_workspace(&many, Some("demos"), local).unwrap().slug, "demos");
            assert_eq!(choose_workspace(&many, Some("id-acme"), local).unwrap().slug, "acme");
            let err = choose_workspace(&many, Some("nope"), local).unwrap_err().to_string();
            assert!(err.contains("Your workspaces: acme, demos."), "{err}");
        }
        let err = choose_workspace(&[], Some("acme"), true).unwrap_err().to_string();
        assert!(err.contains(NO_WORKSPACE_MESSAGE), "{err}");
    }

    #[test]
    fn the_default_workspace_names_the_flag_the_caller_uses() {
        let many = [ws("acme"), ws("demos")];
        let err = default_workspace(&many, "workspaceId").unwrap_err().to_string();
        assert!(err.contains("`workspaceId`"), "{err}");
        assert_eq!(default_workspace(&[ws("acme")], "workspaceId").unwrap().slug, "acme");
        assert_eq!(
            default_workspace(&[], "workspaceId").unwrap_err().to_string(),
            NO_WORKSPACE_MESSAGE
        );
    }

    #[test]
    fn creating_commands_accept_no_workspace_flag() {
        for args in [
            vec!["statecraft", "project", "create", "--name", "Checkout", "--design-system", "ui"],
            vec!["statecraft", "design-system", "create", "--name", "UI", "--from", "css", "--stylesheet", "https://x.test/a.css"],
            vec!["statecraft", "design-system", "import", "start", "acme/ui"],
            vec!["statecraft", "journey", "import", "acme/app", "--design-system", "ui", "--journey", "J", "--summary", "S"],
            vec!["statecraft", "journey", "survey", "acme/app", "--design-system", "ui"],
        ] {
            assert!(Cli::try_parse_from(&args).is_ok(), "{args:?} should parse");
        }
        // `project create` parses without `--design-system`, so the command
        // can list the design systems to choose from.
        assert!(Cli::try_parse_from(["statecraft", "project", "create", "--name", "Checkout"]).is_ok());
    }

    #[test]
    fn token_commands_still_need_the_workspace_flag() {
        for args in [
            vec!["statecraft", "tokens", "create", "--name", "ci"],
            vec!["statecraft", "tokens", "list"],
            vec!["statecraft", "tokens", "revoke", "ci"],
        ] {
            let err = Cli::try_parse_from(&args).err().unwrap_or_else(|| panic!("{args:?} parsed"));
            assert!(err.to_string().contains("--workspace"), "{args:?}: {err}");
        }
    }

    #[test]
    fn a_project_without_a_design_system_lists_them_or_says_how_to_add_one() {
        assert_eq!(
            missing_design_system_message(&[]),
            "Add a design system first: `statecraft design-system add <folder>`."
        );
        let rows: Vec<DesignSystemRow> = serde_json::from_value(serde_json::json!([
            { "_id": "d1", "workspaceId": "w", "slug": "acme-ui", "name": "Acme UI", "yaml": "", "updatedAt": 0 },
            { "_id": "d2", "workspaceId": "w", "slug": "marketing", "name": "Marketing", "yaml": "", "updatedAt": 0 },
        ]))
        .unwrap();
        let msg = missing_design_system_message(&rows);
        assert!(msg.contains("`--design-system`"), "{msg}");
        assert!(msg.contains("acme-ui, marketing."), "{msg}");
    }

    #[test]
    fn write_manifest_refuses_an_existing_file_without_force() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("statecraft.yaml");
        assert!(check_manifest_target(&path, false).is_ok(), "a new file is fine");
        std::fs::write(&path, "name: Mine\n").unwrap();
        let err = check_manifest_target(&path, false).unwrap_err().to_string();
        assert!(err.contains(&path.display().to_string()), "{err}");
        assert!(err.contains("`--force`"), "{err}");
        assert!(check_manifest_target(&path, true).is_ok());

        let cli = Cli::try_parse_from([
            "statecraft", "design-system", "import", "accept", "run1",
            "--write-manifest", "statecraft.yaml", "--force",
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Cmd::DesignSystem {
                command: DesignSystemCmd::Import { command: DsImportCmd::Accept { force: true, .. } }
            }
        ));
        assert!(
            Cli::try_parse_from(["statecraft", "design-system", "import", "accept", "run1", "--force"])
                .is_err(),
            "--force only applies to --write-manifest"
        );
    }

    fn live_entry(workspace_id: &str, slug: &str) -> registry::RegistryEntry {
        registry::RegistryEntry {
            workspace_id: workspace_id.to_string(),
            slug: slug.to_string(),
            repo_root: PathBuf::from("/r"),
            manifest_path: None,
            created_at: None,
            old_file_mentioned: false,
        }
    }

    #[test]
    fn a_named_workspace_that_cannot_be_resolved_never_matches_every_workspace() {
        let entries = [live_entry("ws_beta_id", "foo")];
        let ws = |id: &str, slug: &str| WorkspaceSummary {
            id: id.into(),
            name: slug.into(),
            slug: slug.into(),
            role: "owner".into(),
        };
        let mine = WorkspaceLookup::Found(vec![ws("ws_beta_id", "beta")]);
        // An ID stored on this computer needs no lookup.
        assert_eq!(
            resolve_registry_workspace("ws_beta_id", &entries, &WorkspaceLookup::SignedOut).unwrap(),
            "ws_beta_id"
        );
        assert_eq!(resolve_registry_workspace("beta", &entries, &mine).unwrap(), "ws_beta_id");
        // A typo or a workspace the user is not in fails.
        let err = resolve_registry_workspace("acme", &entries, &mine).unwrap_err().to_string();
        assert!(err.contains("Workspace 'acme' not found"), "{err}");
        assert!(err.contains("beta"), "{err}");
        // Signed out, a slug cannot be checked.
        let err = resolve_registry_workspace("acme", &entries, &WorkspaceLookup::SignedOut)
            .unwrap_err()
            .to_string();
        assert!(err.contains("not signed in"), "{err}");
        let err = resolve_registry_workspace(
            "acme",
            &entries,
            &WorkspaceLookup::Failed("offline".into()),
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("could not be listed: offline"), "{err}");
    }

    #[test]
    fn signed_out_a_bare_live_name_needs_one_workspace_on_this_computer() {
        let entries = [live_entry("w1", "a"), live_entry("w1", "b")];
        assert_eq!(
            live_bare_name_offline("b", &entries).unwrap(),
            (Some("w1".to_string()), "b".to_string())
        );
        let entries = [live_entry("w1", "a"), live_entry("w2", "a")];
        let err = live_bare_name_offline("a", &entries).unwrap_err().to_string();
        assert!(err.contains("w1/a or w2/a"), "{err}");
        assert!(live_bare_name_offline("a", &[]).is_err());
    }

    fn live_ref(args: &[&str]) -> Result<LiveDesignSystemRef, clap::Error> {
        let mut all = vec!["statecraft", "live", args[0]];
        all.extend_from_slice(&args[1..]);
        Cli::try_parse_from(all).map(|cli| match cli.command {
            Cmd::Live {
                command:
                    LiveCmd::Build(RebuildArgs { design_system, .. })
                    | LiveCmd::Status(BuildStatusArgs { design_system, .. })
                    | LiveCmd::Rm { design_system },
            } => design_system,
            _ => panic!("wrong command"),
        })
    }

    fn ds_ref(args: &[&str]) -> Result<LiveDesignSystemRef, clap::Error> {
        let mut all = vec!["statecraft", "design-system", args[0]];
        all.extend_from_slice(&args[1..]);
        Cli::try_parse_from(all).map(|cli| match cli.command {
            Cmd::DesignSystem {
                command:
                    DesignSystemCmd::Rebuild(RebuildArgs { design_system, .. })
                    | DesignSystemCmd::Status(BuildStatusArgs { design_system, .. })
                    | DesignSystemCmd::StopBuilding { design_system },
            } => design_system,
            _ => panic!("wrong command"),
        })
    }

    #[test]
    fn design_system_rebuild_status_and_stop_building_take_the_same_reference_as_live() {
        for verb in ["rebuild", "status", "stop-building"] {
            let r = ds_ref(&[verb, "acme/acme-ui"]).expect("should parse");
            assert_eq!(r.design_system.as_deref(), Some("acme/acme-ui"));
            let r = ds_ref(&[verb, "--slug", "acme-ui", "--workspace", "acme"]).expect("hidden form");
            assert_eq!(r.slug.as_deref(), Some("acme-ui"));
            assert!(ds_ref(&[verb]).is_err(), "a design system is required");
        }
        for verb in ["rebuild", "status"] {
            let parse = |extra: &[&'static str]| {
                let mut all = vec!["statecraft", "design-system", verb, "acme/acme-ui"];
                all.extend_from_slice(extra);
                Cli::try_parse_from(all)
            };
            assert!(parse(&["--wait", "--timeout", "0", "--json"]).is_ok());
        }
    }

    fn parses(args: &[&str]) -> Cmd {
        let mut all = vec!["statecraft"];
        all.extend_from_slice(args);
        Cli::try_parse_from(&all)
            .unwrap_or_else(|e| panic!("{args:?} should parse: {e}"))
            .command
    }

    #[test]
    fn every_old_design_system_command_still_parses() {
        assert!(matches!(
            parses(&["live", "register", "--slug", "acme-ui", "--entry", "src/index.ts", "--tailwind", "v4"]),
            Cmd::Live { command: LiveCmd::Register(_) }
        ));
        assert!(matches!(
            parses(&["import", "--slug", "acme-ui", "--manifest", "statecraft.yaml"]),
            Cmd::Import(_)
        ));
        assert!(matches!(parses(&["live", "list", "--json"]), Cmd::Live { command: LiveCmd::List { json: true } }));
        assert!(matches!(parses(&["live", "build", "acme/a", "--wait"]), Cmd::Live { command: LiveCmd::Build(_) }));
        assert!(matches!(parses(&["live", "status", "acme/a"]), Cmd::Live { command: LiveCmd::Status(_) }));
        assert!(matches!(parses(&["live", "rm", "acme/a"]), Cmd::Live { command: LiveCmd::Rm { .. } }));
        assert!(matches!(
            parses(&["publish", "--manifest", "statecraft.yaml", "--dry-run"]),
            Cmd::Publish(_)
        ));
        assert!(matches!(
            parses(&["design-system", "import", "publish", "run1", "--wait"]),
            Cmd::DesignSystem { command: DesignSystemCmd::Import { command: DsImportCmd::Accept { .. } } }
        ));
        assert!(matches!(
            parses(&["design-system", "preview", "status", "acme/a"]),
            Cmd::DesignSystem { command: DesignSystemCmd::Preview { .. } }
        ));
    }

    #[test]
    fn new_design_system_commands_parse() {
        match parses(&["design-system", "publish", "--manifest", "statecraft.yaml", "--slug", "acme-ui"]) {
            Cmd::DesignSystem { command: DesignSystemCmd::Publish(a) } => {
                assert_eq!(a.slug.as_deref(), Some("acme-ui"));
                assert_eq!(a.manifest, PathBuf::from("statecraft.yaml"));
            }
            _ => panic!("wrong command"),
        }
        match parses(&["ds", "import", "accept", "run1", "--wait", "--write-manifest", "statecraft.yaml"]) {
            Cmd::DesignSystem {
                command: DesignSystemCmd::Import { command: DsImportCmd::Accept { run_id, write_manifest, .. } },
            } => {
                assert_eq!(run_id, "run1");
                assert_eq!(write_manifest, Some(PathBuf::from("statecraft.yaml")));
            }
            _ => panic!("wrong command"),
        }
        assert!(matches!(
            parses(&["design-system", "list", "--this-computer", "--json"]),
            Cmd::DesignSystem { command: DesignSystemCmd::List { this_computer: true, json: true, .. } }
        ));
        assert!(
            Cli::try_parse_from(["statecraft", "design-system", "list", "--this-computer", "--workspace", "acme"]).is_err(),
            "--this-computer lists every workspace on this computer"
        );
    }

    #[test]
    fn old_names_are_hidden_from_help() {
        use clap::CommandFactory;
        let mut cmd = Cli::command();
        let top = cmd.render_help().to_string();
        for hidden in ["live ", "publish ", "import "] {
            assert!(!top.contains(&format!("  {hidden}")), "{hidden} shows in {top}");
        }
        let ds = cmd.find_subcommand_mut("design-system").unwrap().render_help().to_string();
        assert!(!ds.contains("preview"), "{ds}");
        for shown in ["add", "rebuild", "status", "stop-building", "publish"] {
            assert!(ds.contains(&format!("  {shown} ")), "{shown} missing from {ds}");
        }
    }

    fn add_args(extra: &[&str]) -> Result<AddArgs, clap::Error> {
        let mut all = vec!["statecraft", "design-system", "add"];
        all.extend_from_slice(extra);
        Cli::try_parse_from(all).map(|cli| match cli.command {
            Cmd::DesignSystem { command: DesignSystemCmd::Add(a) } => a,
            _ => panic!("wrong command"),
        })
    }

    #[test]
    fn add_needs_a_folder_and_keeps_old_bundler_flags_off() {
        assert!(add_args(&[]).is_err(), "the folder is never guessed");
        let a = add_args(&[".", "--manifest", "statecraft.yaml", "--workspace", "acme", "--wait", "--json"])
            .expect("should parse");
        assert_eq!(a.folder, PathBuf::from("."));
        assert_eq!(a.manifest, Some(PathBuf::from("statecraft.yaml")));
        assert!(add_args(&[".", "--manifest", "statecraft.yaml", "--entry", "src/index.ts"]).is_err());
        assert!(add_args(&[".", "--manifest", "statecraft.yaml", "--slug", "acme-ui"]).is_ok());
        for flag in ["--tailwind", "--css-engine", "--unocss-config", "--panda-config", "--scss-shared", "--resolve-condition"] {
            assert!(add_args(&[".", flag, "x"]).is_err(), "{flag} belongs to the built-in bundler only");
        }
        assert!(add_args(&[".", "--bundler", "parcel"]).is_err());
        assert!(add_args(&[".", "--bundler", "none"]).is_ok());
        assert!(add_args(&[".", "--bundler", "rsbuild", "--bundler-config", "rsbuild.config.ts"]).is_ok());
    }

    #[test]
    fn add_without_a_terminal_needs_a_manifest_or_every_required_flag() {
        let parsed = |extra: &[&str]| add_args(extra).unwrap();
        let err = check_add_can_run(&parsed(&["."]), false).unwrap_err().to_string();
        assert_eq!(
            err,
            "Give `--manifest statecraft.yaml`, or give `--slug`, `--framework`, `--entry`, \
             `--bundler`. Or run this in a terminal to answer questions."
        );
        assert!(check_add_can_run(&parsed(&[".", "--manifest", "statecraft.yaml"]), false).is_ok());
        assert!(check_add_can_run(&parsed(&["."]), true).is_ok());
        let all = [".", "--slug", "acme-ui", "--framework", "react", "--entry", "src/index.ts"];
        let mut flags = all.to_vec();
        flags.extend(["--bundler", "none"]);
        assert!(check_add_can_run(&parsed(&flags), false).is_ok());
        // A bundler that finds its config only from its command line needs
        // `--bundler-config`.
        let mut flags = all.to_vec();
        flags.extend(["--bundler", "webpack"]);
        let err = check_add_can_run(&parsed(&flags), false).unwrap_err().to_string();
        assert!(err.contains("`--bundler-config`"), "{err}");
        flags.extend(["--bundler-config", "webpack.config.js"]);
        assert!(check_add_can_run(&parsed(&flags), false).is_ok());
    }

    #[test]
    fn add_with_a_manifest_reads_its_slug() {
        let tmp = tempfile::tempdir().unwrap();
        let with = tmp.path().join("with.yaml");
        std::fs::write(&with, "name: Acme UI\nslug: acme-ui\nbuild:\n  framework: react\n  entry: x.ts\n").unwrap();
        assert_eq!(add_manifest_slug(&with, None).unwrap(), "acme-ui");
        assert_eq!(add_manifest_slug(&with, Some("acme-ui")).unwrap(), "acme-ui");
        let err = add_manifest_slug(&with, Some("other")).unwrap_err().to_string();
        assert!(err.contains("slug: acme-ui") && err.contains("other"), "{err}");

        let without = tmp.path().join("without.yaml");
        std::fs::write(&without, "name: Acme UI\nbuild:\n  framework: react\n  entry: x.ts\n").unwrap();
        assert_eq!(add_manifest_slug(&without, Some("acme-ui")).unwrap(), "acme-ui");
        let err = add_manifest_slug(&without, None).unwrap_err().to_string();
        assert!(err.contains("has no `slug:`"), "{err}");
    }

    #[test]
    fn add_on_a_terminal_writes_a_manifest_with_the_bundler() {
        use statecraft_sync_core::importer::native_build::BundlerChoice;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("src/index.ts"), "export const Button = 1;\n").unwrap();
        std::fs::write(root.join("vite.config.ts"), "export default {};\n").unwrap();
        std::fs::write(root.join("package.json"), "{\"packageManager\":\"pnpm@9.15.0\"}\n").unwrap();
        let answers = AddAnswers {
            slug: "acme-ui".into(),
            name: Some("Acme UI".into()),
            framework: "react".into(),
            entry: PathBuf::from("src/index.ts"),
            bundler: Some("vite".into()),
            bundler_config: Some(PathBuf::from("vite.config.ts")),
            frame_component: None,
            frame_install: None,
            vue_version: None,
            install: statecraft_sync_core::live_source::init::InstallConfig {
                package_manager: Some("pnpm".into()),
                ..Default::default()
            },
            aliases: vec![],
            defines: vec![],
            built_in_css: None,
            force: false,
        };
        let path = statecraft_sync_core::live_source::init::write_generated_manifest(
            &root,
            "acme-ui",
            answers.into_generate_args(&root),
        )
        .expect("writes the manifest");
        assert_eq!(path, root.join("statecraft.yaml"));
        let yaml = std::fs::read_to_string(&path).unwrap();
        assert!(yaml.contains("slug: acme-ui\n"), "{yaml}");
        assert!(yaml.contains("  bundler: vite\n"), "{yaml}");
        assert!(yaml.contains("  bundlerConfig: "), "{yaml}");
        assert!(!yaml.contains("tailwind"), "{yaml}");
        let m = statecraft_sync_core::live_source::manifest::load_manifest(&path).unwrap();
        let native = m.build.native.expect("build.bundler is set");
        assert_eq!(native.bundler, BundlerChoice::Vite);
        assert_eq!(native.config_file, Some(root.join("vite.config.ts")));
        assert_eq!(m.slug.as_deref(), Some("acme-ui"));
    }

    #[test]
    fn a_saved_import_manifest_gets_the_slug_once() {
        let yaml = "# Generated by Statecraft\n\nname: Acme UI\nsource:\n  live: true\n";
        let out = manifest_with_slug(yaml, "acme-ui");
        assert_eq!(out, "# Generated by Statecraft\n\nslug: acme-ui\nname: Acme UI\nsource:\n  live: true\n");
        assert_eq!(manifest_with_slug(&out, "other"), out, "an existing slug is kept");
        let no_name = "# header\nsource:\n  live: true\n";
        assert_eq!(manifest_with_slug(no_name, "a-b"), "# header\nslug: a-b\nsource:\n  live: true\n");
    }

    #[test]
    fn live_commands_take_a_positional_design_system() {
        for verb in ["build", "status", "rm"] {
            let r = live_ref(&[verb, "acme/acme-ui"]).expect("should parse");
            assert_eq!(r.design_system.as_deref(), Some("acme/acme-ui"));
            assert!(r.slug.is_none() && r.workspace.is_none());
        }
    }

    #[test]
    fn live_commands_keep_the_hidden_slug_and_workspace_flags() {
        for verb in ["build", "status", "rm"] {
            let r = live_ref(&[verb, "--slug", "acme-ui", "--workspace", "acme"])
                .expect("the older form keeps working");
            assert_eq!(r.slug.as_deref(), Some("acme-ui"));
            assert_eq!(r.workspace.as_deref(), Some("acme"));
            assert!(r.design_system.is_none());
            assert!(live_ref(&[verb, "--slug", "acme-ui"]).is_ok());
            assert!(live_ref(&[verb]).is_err(), "a design system is required");
            assert!(live_ref(&[verb, "acme/a", "--slug", "a"]).is_err(), "not both forms");
            assert!(live_ref(&[verb, "--workspace", "acme"]).is_err(), "a workspace needs a slug");
        }
    }

    #[test]
    fn export_and_propose_take_a_positional_project_or_the_hidden_flags() {
        for verb in ["export", "propose"] {
            let parse = |extra: &[&'static str]| {
                let mut args = vec!["statecraft", verb, "--repo", "acme/app"];
                args.extend_from_slice(extra);
                Cli::try_parse_from(args)
            };
            assert!(parse(&["acme/checkout"]).is_ok());
            assert!(parse(&["--project", "checkout", "--workspace", "acme"]).is_ok());
            assert!(parse(&["--project", "checkout", "--ws", "acme"]).is_ok());
            assert!(parse(&[]).is_err(), "a project is required");
            assert!(parse(&["--project", "checkout"]).is_err(), "--project needs --workspace");
            assert!(
                parse(&["acme/checkout", "--project", "checkout", "--workspace", "acme"]).is_err(),
                "not both forms"
            );
        }
    }

    #[test]
    fn export_takes_repeated_states_and_as_route_or_file() {
        let parse = |extra: &[&str]| {
            let mut args = vec!["export", "acme/checkout", "--repo", "acme/app"];
            args.extend_from_slice(extra);
            match parses(&args) {
                Cmd::Export { states, export_as, agent, .. } => (states, export_as, agent),
                _ => panic!("wrong command"),
            }
        };
        let (states, export_as, agent) = parse(&[]);
        assert!(states.is_empty(), "without --state, every state is used");
        assert_eq!(export_as, None, "no --as means route");
        assert!(agent.is_none());

        let (states, export_as, agent) =
            parse(&["--state", "Checkout form", "--state", "receipt", "--agent", "codex"]);
        assert_eq!(states, ["Checkout form", "receipt"]);
        assert_eq!(export_as, None);
        assert_eq!(agent.as_deref(), Some("codex"));

        assert_eq!(parse(&["--as", "file", "--state", "s1"]).1, Some(ExportAs::File));
        assert_eq!(parse(&["--as", "route"]).1, Some(ExportAs::Route));
        // `component` is the name of a component project's handoff, not a value of --as.
        assert!(Cli::try_parse_from(["statecraft", "export", "acme/c", "--repo", "a/b", "--as", "component"]).is_err());
        // The hidden --unit keeps its old values and maps them to --as.
        assert_eq!(parse(&["--unit", "single", "--state", "s1"]).1, Some(ExportAs::File));
        assert_eq!(parse(&["--unit", "feature"]).1, Some(ExportAs::Route));
        assert_eq!(ExportAs::Route.server_unit(), "feature");
        assert_eq!(ExportAs::File.server_unit(), "single");
        assert!(Cli::try_parse_from(["statecraft", "export", "acme/c", "--repo", "a/b", "--as", "page"]).is_err());

        let mut cmd = <Cli as clap::CommandFactory>::command();
        let help = cmd.find_subcommand_mut("export").unwrap().render_long_help().to_string();
        assert!(help.contains("--as"), "{help}");
        assert!(help.contains("`file` writes 1 state as a new component file"), "{help}");
        assert!(!help.contains("--unit"), "--unit is hidden:\n{help}");
        assert!(!help.contains("feature") && !help.contains("single"), "{help}");
    }

    #[test]
    fn export_as_file_needs_exactly_one_state() {
        let one = vec!["s1".to_string()];
        let two = vec!["s1".to_string(), "s2".to_string()];
        assert_eq!(export_server_unit(false, Some(ExportAs::File), &one).unwrap(), "single");
        assert!(export_server_unit(false, Some(ExportAs::File), &[]).is_err());
        let err = export_server_unit(false, Some(ExportAs::File), &two).unwrap_err().to_string();
        assert!(err.contains("exactly 1 --state"), "{err}");
        assert_eq!(export_server_unit(false, None, &[]).unwrap(), "feature");
        assert_eq!(export_server_unit(false, Some(ExportAs::Route), &two).unwrap(), "feature");
    }

    #[test]
    fn export_of_a_component_project_refuses_as_and_state() {
        let one = vec!["s1".to_string()];
        assert_eq!(export_server_unit(true, None, &[]).unwrap(), "component");
        for (export_as, states) in [
            (Some(ExportAs::File), &one[..]),
            (Some(ExportAs::Route), &[][..]),
            (None, &one[..]),
        ] {
            let err = export_server_unit(true, export_as, states).unwrap_err().to_string();
            assert!(err.contains("This is a component's pending edit"), "{err}");
            assert!(err.contains("`--as` and `--state` do not apply"), "{err}");
        }
    }

    #[test]
    fn export_refuses_a_folder_target() {
        let err = export_repo(None, Some("folder")).unwrap_err().to_string();
        assert!(err.starts_with("Statecraft cannot write into a folder from the command line."), "{err}");
        assert!(err.contains("Pass `--repo`"), "{err}");
        let err = export_repo(None, Some("github")).unwrap_err().to_string();
        assert!(err.contains("--repo <owner/name>"), "{err}");
        assert!(export_repo(None, None).is_err());
        // A pull request from a design system added from a folder still works.
        assert_eq!(export_repo(Some("acme/ui"), Some("folder")).unwrap(), "acme/ui");
    }

    #[test]
    fn component_help_lists_the_3_ways_to_hand_off() {
        assert!(COMPONENT_HELP.contains("statecraft export <workspace>/<component-project> --repo <owner/name>"));
        assert!(COMPONENT_HELP.contains("Hand off in the editor."));
        assert!(COMPONENT_HELP.contains("`list_pending_component_edits`"));
    }

    #[test]
    fn propose_takes_one_state_and_keeps_the_hidden_unit() {
        let parse = |extra: &[&str]| {
            let mut args = vec!["propose", "acme/checkout", "--repo", "acme/app"];
            args.extend_from_slice(extra);
            match parses(&args) {
                Cmd::Propose { states, unit, .. } => proposal_state(&states, unit.as_deref()),
                _ => panic!("wrong command"),
            }
        };
        assert_eq!(parse(&[]).unwrap(), None);
        assert_eq!(parse(&["--state", "Receipt"]).unwrap().as_deref(), Some("Receipt"));
        assert!(parse(&["--state", "a", "--state", "b"]).is_err(), "a plan covers 1 state at most");
        assert_eq!(parse(&["--unit", "state", "--state", "s1"]).unwrap().as_deref(), Some("s1"));
        assert!(parse(&["--unit", "state"]).is_err());
        assert_eq!(parse(&["--unit", "project"]).unwrap(), None);
        assert!(parse(&["--unit", "project", "--state", "s1"]).is_err());
        assert!(Cli::try_parse_from(["statecraft", "propose", "a/b", "--repo", "a/b", "--unit", "x"]).is_err());

        let mut cmd = <Cli as clap::CommandFactory>::command();
        let help = cmd.find_subcommand_mut("propose").unwrap().render_long_help().to_string();
        assert!(help.contains("--agent") && help.contains("--state"), "{help}");
        assert!(!help.contains("--unit"), "--unit is hidden:\n{help}");
    }

    /// `--state` takes what people see: the name or the `_order.json` slug,
    /// as well as the ID the server needs.
    #[test]
    fn handoff_states_match_by_name_slug_or_id() {
        use statecraft_sync_core::state_status::{match_state, StateMatch};
        let labels = vec![
            StateLabel { id: "k57abc".into(), slug: "checkout-form".into(), name: "Checkout form".into() },
            StateLabel { id: "k57def".into(), slug: "receipt".into(), name: "Receipt".into() },
        ];
        let ids: Vec<_> = ["checkout FORM", "receipt", "k57abc"]
            .iter()
            .map(|w| match match_state(&labels, w) {
                StateMatch::Found(l) => l.id.clone(),
                other => panic!("{w}: {other:?}"),
            })
            .collect();
        assert_eq!(ids, ["k57abc", "k57def", "k57abc"]);
    }

    #[test]
    fn project_arg_keeps_the_form_it_was_given() {
        assert!(matches!(
            ProjectArg::new(Some("acme/checkout".into()), None, None),
            ProjectArg::Ref(r) if r == "acme/checkout"
        ));
        assert!(matches!(
            ProjectArg::new(None, Some("checkout".into()), Some("acme".into())),
            ProjectArg::Flags { project, workspace } if project == "checkout" && workspace == "acme"
        ));
    }

    #[test]
    fn list_commands_accept_json() {
        for args in [
            &["workspace", "list", "--json"][..],
            &["project", "list", "--json"],
            &["design-system", "list", "--json"],
            &["ds", "ls", "--json"],
            &["live", "list", "--json"],
            &["tokens", "list", "--workspace", "acme", "--json"],
            &["config", "list", "--json"],
        ] {
            let mut all = vec!["statecraft"];
            all.extend_from_slice(args);
            assert!(Cli::try_parse_from(&all).is_ok(), "{args:?}");
        }
    }

    #[test]
    fn non_interactive_is_hidden_from_command_help_but_still_works() {
        use clap::CommandFactory;
        let mut cmd = Cli::command();
        let top = cmd.render_help().to_string();
        assert!(top.contains("--non-interactive: fail instead of asking questions"), "{top}");
        let login = cmd
            .find_subcommand_mut("login")
            .expect("login exists")
            .render_long_help()
            .to_string();
        assert!(!login.contains("--non-interactive"), "{login}");
        let cli = Cli::try_parse_from(["statecraft", "logout", "--non-interactive"])
            .expect("the flag still parses on any command");
        assert!(cli.non_interactive);
    }

    #[test]
    fn token_status_names_the_state() {
        assert_eq!(token_status(Some(1.0), None, 10.0), "revoked");
        assert_eq!(token_status(None, Some(5.0), 10.0), "expired");
        assert_eq!(token_status(None, Some(50.0), 10.0), "active");
        assert_eq!(token_status(None, None, 10.0), "active");
    }

    #[test]
    fn sync_status_parses_as_a_subcommand_not_a_folder() {
        let cli = Cli::try_parse_from(["statecraft", "sync", "status"]).expect("should parse");
        match cli.command {
            Cmd::Sync { folder, command, .. } => {
                assert!(folder.is_none(), "`status` must not be read as a folder");
                assert!(matches!(command, Some(SyncCmd::Status { json: false })));
            }
            _ => panic!("expected Cmd::Sync"),
        }
    }

    #[test]
    fn sync_with_a_folder_still_parses() {
        let cli = Cli::try_parse_from(["statecraft", "sync", "/tmp/work"]).expect("should parse");
        match cli.command {
            Cmd::Sync { folder, command, .. } => {
                assert_eq!(folder.as_deref(), Some(std::path::Path::new("/tmp/work")));
                assert!(command.is_none());
            }
            _ => panic!("expected Cmd::Sync"),
        }
    }

    /// The documented escape hatch for a folder actually named `status`.
    #[test]
    fn a_folder_named_status_is_reachable_via_a_path() {
        let cli = Cli::try_parse_from(["statecraft", "sync", "./status"]).expect("should parse");
        match cli.command {
            Cmd::Sync { folder, command, .. } => {
                assert_eq!(folder.as_deref(), Some(std::path::Path::new("./status")));
                assert!(command.is_none());
            }
            _ => panic!("expected Cmd::Sync"),
        }
    }

    #[test]
    fn sync_now_parses_as_a_subcommand_not_a_folder() {
        let cli = Cli::try_parse_from(["statecraft", "sync", "now"]).expect("should parse");
        match cli.command {
            Cmd::Sync { folder, command, .. } => {
                assert!(folder.is_none(), "`now` must not be read as a folder");
                assert!(matches!(command, Some(SyncCmd::Now)));
            }
            _ => panic!("expected Cmd::Sync"),
        }
    }

    /// The escape hatch the `sync` help gives for a folder named `now`.
    #[test]
    fn a_folder_named_now_is_reachable_via_a_path() {
        let cli = Cli::try_parse_from(["statecraft", "sync", "./now"]).expect("should parse");
        match cli.command {
            Cmd::Sync { folder, command, .. } => {
                assert_eq!(folder.as_deref(), Some(std::path::Path::new("./now")));
                assert!(command.is_none());
            }
            _ => panic!("expected Cmd::Sync"),
        }
    }

    #[test]
    fn sync_now_is_listed_in_help() {
        let mut cmd = Cli::command();
        let sync = cmd.find_subcommand_mut("sync").expect("sync");
        let now = sync.find_subcommand("now").expect("sync now");
        assert!(!now.is_hide_set());
        assert_eq!(
            now.get_about().map(|s| s.to_string()).as_deref(),
            Some("Ask the running sync to send and fetch changes now"),
        );
    }

    /// `scripts/local/lib/localApi.mjs` calls `local sync-now` and reads its
    /// JSON, so the hidden spelling must keep parsing.
    #[test]
    fn local_sync_now_still_parses_and_stays_hidden() {
        let cli =
            Cli::try_parse_from(["statecraft", "local", "sync-now"]).expect("should parse");
        assert!(matches!(cli.command, Cmd::Local { command: LocalCmd::SyncNow, .. }));
        let mut cmd = Cli::command();
        let local = cmd.find_subcommand_mut("local").expect("local");
        assert!(local.find_subcommand("sync-now").expect("sync-now").is_hide_set());
    }

    /// `project resync` shows warnings, which give the reason an edit was not
    /// sent, but not the sync engine's INFO lines. `--verbose` shows them.
    #[test]
    fn project_resync_hides_info_log_lines_unless_verbose() {
        let filter = |args: &[&str]| {
            let cli = Cli::try_parse_from(args).expect("should parse");
            default_log_filter(&cli)
        };
        assert_eq!(filter(&["statecraft", "project", "resync", "acme/checkout", "--json"]), "warn");
        assert_eq!(filter(&["statecraft", "project", "resync", "acme/checkout"]), "warn");
        let verbose = filter(&["statecraft", "project", "resync", "acme/checkout", "--verbose"]);
        assert!(verbose.starts_with("info"), "{verbose}");
        // `statecraft sync` runs for a long time and keeps its INFO lines.
        assert!(filter(&["statecraft", "sync"]).starts_with("info"));
    }

    #[test]
    fn project_resync_takes_a_project_and_is_visible() {
        let cli = Cli::try_parse_from(["statecraft", "project", "resync", "acme/checkout", "--json"])
            .expect("should parse");
        assert!(matches!(
            cli.command,
            Cmd::Project { command: ProjectCmd::Resync { ref project, json: true } }
                if project == "acme/checkout"
        ));
        let mut cmd = Cli::command();
        let project = cmd.find_subcommand_mut("project").expect("project");
        assert!(!project.find_subcommand("resync").expect("resync").is_hide_set());
    }

    #[test]
    fn sync_status_accepts_json() {
        let cli =
            Cli::try_parse_from(["statecraft", "sync", "status", "--json"]).expect("should parse");
        assert!(matches!(
            cli.command,
            Cmd::Sync { command: Some(SyncCmd::Status { json: true }), .. },
        ));
    }

    // Issue #248, registry row A2. `auth status` read the `expired` marker on
    // its own and told the user to re-authenticate — while, three lines above,
    // reporting a token valid for 23 hours and a refresh token present, and
    // while the CLI demonstrably worked. Wrong advice, on exactly the machines
    // the #248 fix exists to rescue, recommending the one action it exists to
    // avoid. The rule this pins is that the marker is terminal only when
    // there's nothing left to refresh with.
    #[test]
    fn a_stale_expired_marker_never_demands_a_login() {
        // The A2 case: poisoned flag, live refresh token. Must not say `login`.
        let line = expired_marker_line(true, true).expect("the flag is still reported");
        assert!(
            !line.contains("statecraft login"),
            "a recoverable session must not be told to re-authenticate: {line}",
        );
        // Still surfaced, though — `auth status` is a diagnostic verb, and
        // silently hiding the flag would make a poisoned file undiagnosable.
        assert!(line.contains("Marked expired"));

        // Genuinely terminal: nothing to refresh with, so the advice is right.
        assert_eq!(
            expired_marker_line(true, false),
            Some("  Marked expired yes — run `statecraft login`"),
        );

        // No marker, no line, either way.
        assert_eq!(expired_marker_line(false, true), None);
        assert_eq!(expired_marker_line(false, false), None);
    }

    // Issue #207. The repo-path assumption lived in eleven places and the whole
    // risk was half-fixing it, so the Rust copy gets the same assertions the TS
    // one does (`scripts/check-repo-guards.ts`).
    #[test]
    fn github_repos_stay_strictly_two_segments() {
        assert!(validate_repo_spec("vercel/next.js", None).is_ok());
        assert!(validate_repo_spec("acme/web-ui", None).is_ok());
        // The point of keeping GitHub strict: this path is unaddressable by the
        // GitHub API, so accepting it here would fail much later as a 404.
        assert!(validate_repo_spec("group/subgroup/project", None).is_err());
        assert!(validate_repo_spec("acme", None).is_err());
        assert!(validate_repo_spec("acme/", None).is_err());
    }

    #[test]
    fn other_hosts_accept_nested_groups() {
        assert!(validate_repo_spec("group/subgroup/project", Some("gitlab.com")).is_ok());
        assert!(validate_repo_spec("group/project", Some("gitlab.com")).is_ok());
        assert!(validate_repo_spec("a/b/c/d/e", Some("gitlab.com")).is_ok());
        assert!(validate_repo_spec("project", Some("gitlab.com")).is_err());
    }

    #[test]
    fn repo_paths_reject_traversal_and_shell_metacharacters() {
        for host in [None, Some("gitlab.com")] {
            assert!(validate_repo_spec("acme/../etc", host).is_err());
            assert!(validate_repo_spec("../etc", host).is_err());
            assert!(validate_repo_spec("acme//web", host).is_err());
            assert!(validate_repo_spec("acme/we b", host).is_err());
            assert!(validate_repo_spec("acme/web;rm -rf /", host).is_err());
            assert!(validate_repo_spec("acme/$(whoami)", host).is_err());
        }
    }

    #[test]
    fn host_flag_takes_any_git_host_the_server_might_accept() {
        assert!(validate_host(None).is_ok());
        for ok in [
            "gitlab.com",
            "git.acme.co.uk",
            "https://gitlab.com",
            "git.acme.com:8443",
            "http://git.corp:8080",
            "http://192.168.1.20:3000",
            "ssh://git@git.corp",
        ] {
            assert!(validate_host(Some(ok)).is_ok(), "{ok}");
        }
        for bad in [
            "gitlab.com/group",
            "user@gitlab.com",
            "git lab.com",
            "",
            "ftp://gitlab.com",
            "http://169.254.169.254",
        ] {
            assert!(validate_host(Some(bad)).is_err(), "{bad}");
        }
    }

    #[test]
    fn format_age_ms_scales_appropriately() {
        assert_eq!(format_age_ms(0.0), "just now");
        assert_eq!(format_age_ms(30_000.0), "just now");
        assert_eq!(format_age_ms(60_000.0), "1 minute ago");
        assert_eq!(format_age_ms(2.0 * 60_000.0), "2 minutes ago");
        assert_eq!(format_age_ms(60.0 * 60_000.0), "1 hour ago");
        assert_eq!(format_age_ms(3.0 * 60.0 * 60_000.0), "3 hours ago");
        assert_eq!(format_age_ms(24.0 * 60.0 * 60_000.0), "1 day ago");
        assert_eq!(format_age_ms(72.0 * 60.0 * 60_000.0), "3 days ago");
    }

    /// `components:` is a sequence of maps keyed by `label`. This shipped
    /// reading it as a mapping, which parses fine and returns nothing, so
    /// `component list` reported "declares no components" for every real
    /// design system and `component edit`'s unknown-name guard — which is
    /// skipped when the list is empty — never ran at all.
    #[test]
    fn declared_components_reads_the_sequence_schema() {
        let yaml = r#"
slug: bazaar-244
components:
  - label: AppShell
    tagName: AppShell
    category: Layout
    snippet: "<AppShell />"
  - label: Auth notice
    tagName: AuthNotice
    category: Feedback
    snippet: "<AuthNotice />"
"#;
        assert_eq!(
            declared_components(yaml),
            vec![
                DeclaredComponent { name: "AppShell".into(), labels: vec!["AppShell".into()] },
                DeclaredComponent { name: "AuthNotice".into(), labels: vec!["Auth notice".into()] },
            ]
        );
    }

    #[test]
    fn declared_components_is_empty_without_a_components_block() {
        assert!(declared_components("slug: x\n").is_empty());
        assert!(declared_components("{{ not yaml").is_empty());
    }

    fn memos_components() -> Vec<DeclaredComponent> {
        declared_components(
            r#"
components:
  - name: AuthNotice
    label: Auth notice
    tagName: AuthNotice
  - name: ConfirmDialog
    label: Confirm dialog
    tagName: ConfirmDialog
  - label: Button
    tagName: Button
"#,
        )
    }

    /// The design system page's Edit action keys a component project by the
    /// name, so `component edit AuthNotice` and the label must both reach the
    /// same project.
    #[test]
    fn a_component_is_found_by_its_name_or_its_exact_label() {
        let declared = memos_components();
        for input in ["AuthNotice", "Auth notice"] {
            let found = resolve_declared_component(&declared, input, "ws/memos").unwrap();
            assert_eq!(found.name, "AuthNotice", "input {input:?}");
        }
    }

    #[test]
    fn an_unknown_component_is_refused_with_the_names_to_use() {
        let declared = memos_components();
        for input in ["authnotice", "Auth", "auth notice"] {
            let err = resolve_declared_component(&declared, input, "ws/memos").unwrap_err().to_string();
            assert_eq!(
                err,
                format!(
                    "'{input}' is not a component of ws/memos. Use one of these names: \
                     AuthNotice (\"Auth notice\"), Button, ConfirmDialog (\"Confirm dialog\")."
                )
            );
        }
    }

    #[test]
    fn a_name_wins_over_another_components_label() {
        let declared = declared_components(
            "components:\n  - label: Card\n    tagName: Panel\n  - label: Plain card\n    tagName: Card\n",
        );
        assert_eq!(resolve_declared_component(&declared, "Card", "ws/ds").unwrap().name, "Card");
    }

    #[test]
    fn an_input_that_matches_several_components_is_refused() {
        let declared = declared_components(
            "components:\n  - label: Card\n    tagName: CardA\n  - label: Card\n    tagName: CardB\n",
        );
        let err = resolve_declared_component(&declared, "Card", "ws/ds").unwrap_err().to_string();
        assert!(
            err.starts_with("'Card' matches more than one component of ws/ds: CardA (\"Card\"), CardB (\"Card\")."),
            "{err}"
        );
    }

    /// The three `Button` entries of `apps.yaml` in the manifest corpus.
    fn apps_buttons() -> Vec<DeclaredComponent> {
        let yaml = std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../core/tests/fixtures/manifest_corpus/apps.yaml"),
        )
        .unwrap();
        declared_components(&yaml)
    }

    #[test]
    fn entries_that_share_a_name_are_one_component() {
        let declared = apps_buttons();
        let buttons: Vec<_> = declared.iter().filter(|c| c.name == "Button").collect();
        assert_eq!(buttons.len(), 1, "{declared:?}");
        assert_eq!(buttons[0].labels, vec!["Button", "Icon button", "Button with icon"]);
        assert_eq!(buttons[0].describe(), "Button (\"Icon button\", \"Button with icon\")");
        for input in ["Button", "Icon button", "Button with icon", " Button "] {
            assert_eq!(resolve_declared_component(&declared, input, "ws/apps").unwrap().name, "Button");
        }
    }

    fn edit(key: &str, id: &str) -> ComponentEditRow {
        ComponentEditRow {
            component_name: key.into(),
            component_source_path: format!("src/{key}.tsx"),
            project_id: id.into(),
            project_slug: format!("{id}-slug"),
            updated_at: 1.0,
            changed_at: None,
        }
    }

    #[test]
    fn list_shows_one_row_per_name_and_edits_saved_under_a_label_or_no_longer_declared() {
        let declared = memos_components();
        let edits = vec![edit("Auth notice", "p1"), edit("Button", "p2"), edit("SignInNotice", "p3")];
        let rows = component_list_rows(&declared, &edits);
        let summary: Vec<(Option<&str>, Option<&str>)> = rows
            .iter()
            .map(|r| (r.component.map(|c| c.name.as_str()), r.edit.map(|e| e.component_name.as_str())))
            .collect();
        assert_eq!(
            summary,
            vec![
                (Some("AuthNotice"), Some("Auth notice")),
                (Some("Button"), Some("Button")),
                (Some("ConfirmDialog"), None),
                (None, Some("SignInNotice")),
            ]
        );
        let buttons = apps_buttons();
        let rows = component_list_rows(&buttons, &[]);
        assert_eq!(rows.iter().filter(|r| r.component.is_some_and(|c| c.name == "Button")).count(), 1);
    }

    #[test]
    fn a_label_that_is_another_components_name_never_reaches_that_components_edit() {
        let declared = declared_components(
            "components:\n  - label: Card\n    tagName: Panel\n  - label: Plain card\n    tagName: Card\n",
        );
        let edits = vec![edit("Card", "p1")];
        assert_eq!(revert_target(&declared, &edits, "Panel", "ws/ds").unwrap(), None);
        assert_eq!(revert_target(&declared, &edits, "Card", "ws/ds").unwrap().as_deref(), Some("Card"));
        let panel = declared.iter().find(|c| c.name == "Panel").unwrap();
        assert!(pending_edit_for(&edits, panel, &declared).is_none());
        let rows = component_list_rows(&declared, &edits);
        let with_edit: Vec<&str> =
            rows.iter().filter(|r| r.edit.is_some()).filter_map(|r| r.component.map(|c| c.name.as_str())).collect();
        assert_eq!(with_edit, ["Card"]);
    }

    #[test]
    fn revert_reaches_an_edit_for_a_removed_component_or_saved_under_a_label() {
        let declared = memos_components();
        let edits = vec![edit("Auth notice", "p1"), edit("SignInNotice", "p2")];
        let target = |input: &str| revert_target(&declared, &edits, input, "ws/memos");
        // Not in the YAML any more, but the edit's key matches exactly.
        assert_eq!(target("SignInNotice").unwrap().as_deref(), Some("SignInNotice"));
        // Saved under the label, reached by the name or the label.
        assert_eq!(target("AuthNotice").unwrap().as_deref(), Some("Auth notice"));
        assert_eq!(target("Auth notice").unwrap().as_deref(), Some("Auth notice"));
        assert_eq!(target("ConfirmDialog").unwrap(), None);
        assert!(target("Nothing").is_err());
    }

    /// A preview status as the server sends it. `covered` lists edit keys;
    /// `None` means no preview is built.
    fn preview_status(covered: Option<&[&str]>, building: bool) -> PreviewStatus {
        serde_json::from_value(serde_json::json!({
            "pendingComponentCount": 2,
            "activeRun": building.then(|| serde_json::json!({"status": "building"})),
            "preview": covered.map(|c| serde_json::json!({
                "builtAt": 1_000_000.0,
                "coveredComponents": c,
            })),
        }))
        .unwrap()
    }

    #[test]
    fn component_list_json_keeps_its_fields_and_adds_the_preview() {
        let declared = memos_components();
        let edits = vec![edit("AuthNotice", "p1"), edit("ConfirmDialog", "p2")];
        let rows = component_list_rows(&declared, &edits);
        let status = preview_status(Some(&["AuthNotice"]), true);
        let out = component_list_json(&rows, &status);
        let records = out.as_array().unwrap();
        assert_eq!(records.len(), 3);
        let by_name = |n: &str| records.iter().find(|r| r["component"] == n).unwrap().clone();

        let auth = by_name("AuthNotice");
        for field in ["component", "labels", "declared", "pending", "editKey", "projectSlug", "sourcePath"] {
            assert!(auth.get(field).is_some(), "missing {field}");
        }
        assert_eq!(auth["pending"], true);
        assert_eq!(auth["inPreview"], true);
        assert_eq!(auth["preview"]["builtAt"], 1_000_000.0);
        assert_eq!(auth["preview"]["building"], true);
        assert_eq!(by_name("ConfirmDialog")["inPreview"], false);
        assert_eq!(by_name("Button")["inPreview"], false);

        let none = component_list_json(&rows, &preview_status(None, false));
        let first = &none.as_array().unwrap()[0];
        assert!(first["preview"]["builtAt"].is_null());
        assert_eq!(first["preview"]["building"], false);
        assert_eq!(first["inPreview"], false);
    }

    #[test]
    fn component_list_text_marks_each_pending_edit_against_the_preview() {
        let declared = memos_components();
        let edits = vec![edit("AuthNotice", "p1"), edit("ConfirmDialog", "p2")];
        let rows = component_list_rows(&declared, &edits);
        let status = preview_status(Some(&["AuthNotice"]), true);
        let now = 1_000_000.0 + 3.0 * 3_600_000.0;
        let lines = component_list_text("ws/memos", &rows, &status, false, now);
        let line = |n: &str| lines.iter().find(|l| l.starts_with(n)).unwrap().clone();
        assert!(line("AuthNotice").contains("pending edit  in preview "), "{lines:#?}");
        assert!(line("ConfirmDialog").contains("pending edit  waiting for preview"), "{lines:#?}");
        assert!(line("Button").ends_with("  live"), "{lines:#?}");
        assert!(lines.contains(&"Preview built 3 hours ago. It shows the pending edits as they were then.".to_string()));
        assert!(lines.contains(&"A new preview is being built.".to_string()));
        assert!(lines.iter().all(|l| !l.contains("Everyone")), "{lines:#?}");

        let team = component_list_text("ws/memos", &rows, &status, true, now);
        assert!(team.iter().any(|l| l.ends_with("Everyone in this workspace sees them.")));
    }

    #[test]
    fn component_list_text_without_a_preview_leaves_rows_unmarked() {
        let declared = memos_components();
        let edits = vec![edit("AuthNotice", "p1")];
        let rows = component_list_rows(&declared, &edits);
        let lines = component_list_text("ws/memos", &rows, &preview_status(None, false), false, 0.0);
        assert!(lines.iter().all(|l| !l.contains("preview  ")), "{lines:#?}");
        assert!(lines.contains(&"No preview built. Build one in the editor.".to_string()));
        assert!(!lines.iter().any(|l| l.contains("being built")));

        let empty = component_list_text("ws/memos", &[], &preview_status(None, false), false, 0.0);
        assert_eq!(empty.len(), 1);
        assert!(empty[0].contains("declares no components"));
    }

    #[test]
    fn design_system_status_shows_the_build_warnings() {
        let meta: statecraft_sync_core::backend_client::DesignSystemMetaSlim = serde_json::from_value(serde_json::json!({
            "_id": "ds1",
            "slug": "vben-admin",
            "warnings": [{ "code": "rebuild_loop_stopped", "message": "Statecraft stopped rebuilding." }],
        }))
        .unwrap();
        let json = status_snapshot_json(&meta, "ws1");
        assert_eq!(json["warnings"][0]["code"], "rebuild_loop_stopped");
        assert_eq!(json["warnings"][0]["message"], "Statecraft stopped rebuilding.");
        assert_eq!(status_warnings_text(&meta), "  Warning: Statecraft stopped rebuilding.\n");

        // A server that sends no warnings gives an empty list.
        let meta: statecraft_sync_core::backend_client::DesignSystemMetaSlim =
            serde_json::from_value(serde_json::json!({ "_id": "ds1", "slug": "twenty" })).unwrap();
        assert_eq!(status_snapshot_json(&meta, "ws1")["warnings"], serde_json::json!([]));
        assert_eq!(status_warnings_text(&meta), "");
    }

    #[test]
    fn design_system_status_counts_unknown_and_ambiguous_names_as_not_found() {
        let is_not_found = |e: &anyhow::Error| e.downcast_ref::<NotFound>().is_some();
        let full = vec!["acme/ui".to_string(), "demos/ui".to_string()];
        assert!(is_not_found(&bare_name_error("design system", "ui", 2, &full, "x")));
        assert!(is_not_found(&bare_name_error("design system", "ui", 2, &[], "x")));
        assert!(is_not_found(&bare_name_error("design system", "ui", 0, &[], "x")));
        let mine = [WorkspaceSummary {
            id: "ws_acme".into(),
            name: "Acme".into(),
            slug: "acme".into(),
            role: "owner".into(),
        }];
        assert_eq!(status_workspace_id(&mine, "acme").unwrap(), "ws_acme");
        let err = status_workspace_id(&mine, "nope").unwrap_err();
        assert!(is_not_found(&err), "{err}");
        assert!(err.to_string().contains("Workspace 'nope' not found"), "{err}");

        let help = long_help(&Cli::command(), &["design-system", "status"]);
        assert!(help.contains("3    the design system or its workspace was not found"), "{help}");
    }

    #[test]
    fn live_design_system_commands_show_the_name_as_required() {
        for sub in ["rebuild", "status", "stop-building"] {
            let help = long_help(&Cli::command(), &["design-system", sub]);
            let usage = help.lines().find(|l| l.starts_with("Usage:")).unwrap();
            assert!(usage.ends_with("<WORKSPACE/NAME>"), "{sub}: {usage}");
            assert!(usage.starts_with(&format!("Usage: statecraft design-system {sub} ")), "{usage}");
        }
        // The hidden older form still parses, and the name is still required.
        assert!(Cli::try_parse_from(["statecraft", "design-system", "status", "--slug", "ui"]).is_ok());
        assert!(Cli::try_parse_from(["statecraft", "design-system", "status"]).is_err());
    }

    #[test]
    fn json_help_says_a_record_is_printed_when_the_run_starts() {
        for path in [&["export"][..], &["propose"], &["journey", "import"]] {
            let help = long_help(&Cli::command(), path).replace('\n', " ");
            let help = help.split_whitespace().collect::<Vec<_>>().join(" ");
            assert!(help.contains("1 when the run starts and, with --wait, 1 more when it ends"), "{path:?}: {help}");
            assert!(!help.contains("1 JSON record when the run ends"), "{path:?}");
        }
    }

    #[test]
    fn visible_help_has_no_internal_terms() {
        fn walk(cmd: &mut clap::Command, path: String, found: &mut Vec<String>) {
            let help = cmd.render_long_help().to_string();
            for line in help.lines() {
                let lower = line.to_lowercase();
                let words: Vec<&str> = lower
                    .split(|c: char| !c.is_alphanumeric() && c != '-')
                    .collect();
                for term in ["daemon", "registry", "row", "rows", "backend"] {
                    // `rows` is a key in the `project errors --json` record.
                    if words.contains(&term) && !line.contains("`rows`") {
                        found.push(format!("{path}: {line}"));
                    }
                }
            }
            let names: Vec<String> = cmd
                .get_subcommands()
                .filter(|c| !c.is_hide_set())
                .map(|c| c.get_name().to_string())
                .collect();
            for name in names {
                let sub = cmd.find_subcommand_mut(&name).unwrap();
                walk(sub, format!("{path} {name}"), found);
            }
        }
        let mut found = Vec::new();
        let mut cmd = Cli::command();
        cmd.build();
        walk(&mut cmd, "statecraft".into(), &mut found);
        assert!(found.is_empty(), "internal terms in help:\n{}", found.join("\n"));
    }

    #[test]
    fn workspace_rm_says_the_folder_stays() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("scratch");
        std::fs::create_dir_all(&folder).unwrap();
        let note = workspace_rm_folder_note(&folder);
        assert!(note.contains("stays"), "{note}");
        assert!(note.contains(&folder.display().to_string()), "{note}");
        assert!(!note.to_lowercase().contains("sync removes"), "{note}");
    }

    #[test]
    fn sync_progress_and_status_lines_say_sync() {
        use statecraft_sync_core::daemon_status::DaemonState;
        let lines = [
            sync_status_headline(DaemonState::NotRunning, None),
            WAITING_FOR_SYNC_LINE.to_string(),
            sync_starting_line("starting up"),
            REBUILD_LIST_READ.to_string(),
        ];
        for line in &lines {
            assert!(!line.to_lowercase().contains("daemon"), "{line}");
            assert!(!line.to_lowercase().contains("registry"), "{line}");
        }
        assert_eq!(lines[0], "Sync: not running (it has not reported a status)");
    }

    #[test]
    fn config_help_explains_the_deployment_key() {
        let help = long_help(&Cli::command(), &["config", "list"]);
        let help = help.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(help.contains("`deployment` is the server this computer uses"), "{help}");
        for verb in ["get", "unset"] {
            assert!(
                Cli::try_parse_from(["statecraft", "config", verb, "deployment"]).is_ok(),
                "config {verb} deployment must keep working"
            );
        }
    }

    fn long_help(cli: &clap::Command, path: &[&str]) -> String {
        let mut cmd = cli.clone();
        for name in path {
            cmd = cmd.find_subcommand_mut(name).unwrap().clone();
        }
        cmd.render_long_help().to_string()
    }

    /// Help names the current commands. `live`, top-level `import` and
    /// top-level `publish` still work as hidden older names, but help must
    /// not send people to them.
    #[test]
    fn help_names_only_current_commands() {
        fn walk(cmd: &clap::Command, path: String, out: &mut Vec<(String, String)>) {
            let mut cmd = cmd.clone();
            out.push((path.clone(), cmd.render_long_help().to_string()));
            for sub in cmd.get_subcommands().filter(|s| !s.is_hide_set()) {
                walk(sub, format!("{path} {}", sub.get_name()), out);
            }
        }
        for team in [false, true] {
            let mut helps = Vec::new();
            walk(&with_team_help(Cli::command(), team), "statecraft".into(), &mut helps);
            for (path, help) in helps {
                let flat = help.split_whitespace().collect::<Vec<_>>().join(" ");
                for old in ["`live", "statecraft live", "statecraft import ", "statecraft publish", "A `publish`"] {
                    assert!(!flat.contains(old), "`{path} --help` names the old command {old:?}: {flat}");
                }
            }
        }
    }

    /// The local stack needs Node 22.13 or later for `node:sqlite`, so help
    /// and errors give that version.
    #[test]
    fn local_help_gives_the_real_node_minimum() {
        let help = long_help(&Cli::command(), &["local"]).split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(help.contains("Node.js 22.13 or later"), "{help}");
        assert!(statecraft_sync_core::local_stack::NODE_NOT_FOUND.contains("Node.js 22.13 or later"));
    }

    #[test]
    fn component_help_adds_the_team_sentences_only_on_a_team_server() {
        let local = with_team_help(Cli::command(), false);
        let team = with_team_help(Cli::command(), true);
        let shared = "This deletes it for everyone in the workspace.";

        let revert = long_help(&local, &["component", "revert"]);
        assert!(revert.contains("cannot be\nundone."));
        assert!(!revert.contains(shared));
        assert!(long_help(&team, &["component", "revert"]).contains(shared));

        let group = long_help(&local, &["component"]);
        assert!(!group.contains("everyone") && !group.contains("Everyone"), "{group}");
        let group = long_help(&team, &["component"]);
        assert!(group.contains(TEAM_PENDING_EDITS_NOTE), "{group}");
        assert!(group.contains("Live for everyone in the workspace."), "{group}");
    }

    #[test]
    fn revert_prompt_names_everyone_only_on_a_team_server() {
        let shared = "everyone in the workspace";
        assert!(!revert_prompt("Button", "ws/ds", false).contains(shared));
        assert!(revert_prompt("Button", "ws/ds", true).contains(shared));
    }

    #[test]
    fn package_manager_flag_accepts_optional_version_pins() {
        assert_eq!(parse_package_manager_flag("pnpm").unwrap(), "pnpm");
        assert_eq!(parse_package_manager_flag("PNPM@9.15.0").unwrap(), "pnpm@9.15.0");
        assert_eq!(parse_package_manager_flag("yarn@4.5.0-rc.1").unwrap(), "yarn@4.5.0-rc.1");
        assert_eq!(parse_package_manager_flag("bun@1.1.38").unwrap(), "bun@1.1.38");
        assert!(parse_package_manager_flag("pnpm@").is_err());
        assert!(parse_package_manager_flag("pip@1.0").is_err());
        assert!(parse_package_manager_flag("pnpm@9.15.0;rm").is_err());
    }
    /// A server on loopback that answers every request with `body`, standing
    /// in for an editor's `/config.json` or a backend query.
    async fn json_server(body: &'static str) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf).await;
                let res = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\
                     Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len(),
                );
                let _ = sock.write_all(res.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });
        format!("http://{addr}")
    }

    /// While the user's coding agent works on an `export` or `propose` run,
    /// the command waits with no limit unless `--timeout` sets one. Without
    /// an agent, the default is still 15 minutes.
    #[test]
    fn an_outbound_run_with_a_coding_agent_waits_with_no_default_limit() {
        use std::time::Duration;
        assert_eq!(outbound_wait_limit(None, true), None);
        assert_eq!(outbound_wait_limit(None, false), Some(Duration::from_secs(900)));
        assert_eq!(outbound_wait_limit(Some(60), true), Some(Duration::from_secs(60)));
        assert_eq!(outbound_wait_limit(Some(0), false), None);
    }

    /// A timeout or a stop signal ends the wait with a result, so the caller
    /// can stop the coding agent before it exits.
    #[tokio::test]
    async fn an_outbound_wait_returns_on_a_timeout_or_a_stop_signal() {
        let url = json_server(r#"{"status":"success","value":{"_id":"run-1","status":"running"}}"#).await;
        let client = BackendHttpClient::new(url).with_token("jwt");
        let end = poll_outbound_run(
            &client,
            "run-1",
            "export",
            true,
            Some(std::time::Duration::from_millis(300)),
            std::future::pending(),
        )
        .await
        .unwrap();
        assert!(matches!(end, OutboundWaitEnd::TimedOut(_)));

        let end = poll_outbound_run(&client, "run-1", "proposal", true, None, async {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            130
        })
        .await
        .unwrap();
        assert!(matches!(end, OutboundWaitEnd::Stopped(130)));
    }

    fn publish_address() -> PublishAddress {
        PublishAddress {
            server: None,
            env_server: None,
            url: None,
            env_backend_url: None,
            saved: "http://saved.example".to_string(),
        }
    }

    #[tokio::test]
    async fn publish_takes_the_address_in_order() {
        const CONFIG: &str = r#"{"backendUrl":"http://api.from-config.example","editorOrigin":"http://editor.example","canvasOrigin":"http://canvas.example"}"#;
        let editor = json_server(CONFIG).await;

        let all = PublishAddress {
            server: Some(editor.clone()),
            env_server: Some("http://unreachable.invalid".to_string()),
            url: Some("http://url-flag.example".to_string()),
            env_backend_url: Some("http://vite.example".to_string()),
            ..publish_address()
        };
        assert_eq!(publish_backend_url(all).await.unwrap(), "http://api.from-config.example");

        let env_server = PublishAddress {
            env_server: Some(editor),
            url: Some("http://url-flag.example".to_string()),
            env_backend_url: Some("http://vite.example".to_string()),
            ..publish_address()
        };
        assert_eq!(publish_backend_url(env_server).await.unwrap(), "http://api.from-config.example");

        let url = PublishAddress {
            url: Some("http://url-flag.example".to_string()),
            env_backend_url: Some("http://vite.example".to_string()),
            ..publish_address()
        };
        assert_eq!(publish_backend_url(url).await.unwrap(), "http://url-flag.example");

        let vite = PublishAddress {
            env_backend_url: Some("http://vite.example".to_string()),
            ..publish_address()
        };
        assert_eq!(publish_backend_url(vite).await.unwrap(), "http://vite.example");

        assert_eq!(publish_backend_url(publish_address()).await.unwrap(), "http://saved.example");
    }

    #[tokio::test]
    async fn publish_server_that_is_not_a_url_fails_with_the_lookup_error() {
        let bad = PublishAddress {
            server: Some("editor.example.com".to_string()),
            url: Some("http://url-flag.example".to_string()),
            ..publish_address()
        };
        let err = publish_backend_url(bad).await.unwrap_err().to_string();
        assert!(err.contains("is not a URL"), "{err}");
    }

    #[test]
    fn publish_server_flag_parses_and_url_stays_as_a_hidden_flag() {
        match parses(&["design-system", "publish", "--manifest", "s.yaml", "--server", "https://editor.example.com"]) {
            Cmd::DesignSystem { command: DesignSystemCmd::Publish(a) } => {
                assert_eq!(a.server.as_deref(), Some("https://editor.example.com"));
            }
            _ => panic!("wrong command"),
        }
        match parses(&["publish", "--manifest", "s.yaml", "--url", "https://api.example.com"]) {
            Cmd::Publish(a) => assert_eq!(a.url.as_deref(), Some("https://api.example.com")),
            _ => panic!("wrong command"),
        }
    }

    #[test]
    fn the_worker_only_publish_flags_still_parse_and_are_hidden() {
        // The forms `services/journey-worker` runs.
        assert!(matches!(
            parses(&[
                "publish", "--manifest", "s.yaml", "--build-only", "--emit-bundle", "b.js",
                "--emit-css", "b.css", "--repo-root", "repo", "--scratch-dir", "scratch",
                "--leave-repo-unchanged", "--skip-install",
            ]),
            Cmd::Publish(_)
        ));
        assert!(matches!(
            parses(&[
                "publish", "--manifest", "s.yaml", "--slug", "acme-ui", "--token", "t",
                "--yaml-for-row", "row.yaml", "--statecraft-clone",
            ]),
            Cmd::Publish(_)
        ));

        let mut cmd = <Cli as clap::CommandFactory>::command();
        let publish = cmd
            .find_subcommand_mut("design-system")
            .and_then(|ds| ds.find_subcommand_mut("publish"))
            .expect("design-system publish");
        let help = publish.render_long_help().to_string();
        for hidden in [
            "--emit-bundle", "--emit-css", "--yaml-for-row", "--statecraft-clone",
            "--scratch-dir", "--leave-repo-unchanged", "--url",
        ] {
            assert!(!help.contains(hidden), "{hidden} should be hidden:\n{help}");
        }
        for shown in ["--build-only", "--repo-root", "--skip-install", "--server"] {
            assert!(help.contains(shown), "{shown} should be shown:\n{help}");
        }
    }

    #[test]
    fn a_publish_without_a_token_points_to_the_ways_that_need_none() {
        assert!(PUBLISH_NEEDS_TOKEN.contains("statecraft design-system add"));
        assert!(PUBLISH_NEEDS_TOKEN.contains("publish_local_design_system"));
    }

    #[tokio::test]
    async fn tokens_create_notes_that_a_local_mode_token_stays_on_this_computer() {
        let local = json_server(r#"{"status":"success","value":{"localSingleUser":true}}"#).await;
        let note = local_mode_token_note(&BackendHttpClient::new(local)).await.unwrap();
        assert_eq!(note, Some(LOCAL_MODE_TOKEN_NOTE));

        let team = json_server(r#"{"status":"success","value":{"localSingleUser":false}}"#).await;
        let note = local_mode_token_note(&BackendHttpClient::new(team)).await.unwrap();
        assert_eq!(note, None);
    }

    #[tokio::test]
    async fn journey_survey_reads_a_folder_only_in_local_mode() {
        let local = json_server(r#"{"status":"success","value":{"localSingleUser":true}}"#).await;
        assert!(check_survey_folder_allowed(&BackendHttpClient::new(local)).await.is_ok());

        let team = json_server(r#"{"status":"success","value":{"localSingleUser":false}}"#).await;
        let err = check_survey_folder_allowed(&BackendHttpClient::new(team)).await.unwrap_err();
        assert_eq!(err.to_string(), SURVEY_FOLDER_NEEDS_LOCAL_MODE);
    }
