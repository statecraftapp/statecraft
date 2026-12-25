use std::path::PathBuf;

use anyhow::{bail, Context, Result};

use super::*;

/// Names of every setting `statecraft config` knows about. Add new keys here
/// and in the four dispatch helpers below. The `list` verb iterates this slice,
/// so the surface stays consistent across `get`, `set`, `unset` and `list`.
pub(crate) const KNOWN_CONFIG_KEYS: &[&str] = &["sync-folder", "deployment"];

pub(crate) fn unknown_config_key(key: &str) -> ! {
    eprintln!(
        "unknown setting key '{key}'. Supported keys: {}",
        KNOWN_CONFIG_KEYS.join(", ")
    );
    std::process::exit(2);
}

pub(crate) fn cmd_config_get(key: &str) -> Result<()> {
    match key {
        "sync-folder" => match statecraft_sync_core::settings::load_sync_folder() {
            Some(p) => {
                println!("{}", p.display());
                Ok(())
            }
            None => {
                eprintln!("sync-folder is not set");
                std::process::exit(1);
            }
        },
        "deployment" => match statecraft_sync_core::deployment::load_override() {
            Some(o) => {
                println!("{}", serde_json::to_string_pretty(&o)?);
                Ok(())
            }
            None => {
                eprintln!("deployment is not set (using {})", statecraft_sync_core::deployment::backend_url());
                std::process::exit(1);
            }
        },
        _ => unknown_config_key(key),
    }
}

pub(crate) fn cmd_config_set(key: &str, value: &str) -> Result<()> {
    match key {
        "sync-folder" => {
            let raw = PathBuf::from(value);
            let folder = raw
                .canonicalize()
                .or_else(|_| -> std::io::Result<PathBuf> {
                    std::fs::create_dir_all(&raw)?;
                    raw.canonicalize()
                })
                .with_context(|| format!("resolving {}", raw.display()))?;
            statecraft_sync_core::settings::choose_sync_folder(&folder)?;
            println!("sync-folder = {}", folder.display());
            Ok(())
        }
        "deployment" => {
            let _ = value;
            bail!("`deployment` is set by `statecraft local start`. Use `statecraft login <editor URL>` to use a team server, or `statecraft local start` for this machine.");
        }
        _ => unknown_config_key(key),
    }
}

pub(crate) fn cmd_config_unset(key: &str) -> Result<()> {
    match key {
        "sync-folder" => {
            statecraft_sync_core::settings::clear_sync_folder()?;
            println!("sync-folder unset");
            Ok(())
        }
        "deployment" => {
            statecraft_sync_core::deployment::clear_override()?;
            if cfg!(feature = "dev") {
                println!(
                    "deployment unset (now {}). Run `statecraft login` to sign in there.",
                    statecraft_sync_core::deployment::backend_url()
                );
            } else {
                println!("deployment unset. {LOGIN_NEEDS_ADDRESS}");
            }
            Ok(())
        }
        _ => unknown_config_key(key),
    }
}

pub(crate) fn cmd_config_list(json: bool) -> Result<()> {
    if json {
        let rows: Vec<serde_json::Value> = KNOWN_CONFIG_KEYS
            .iter()
            .map(|key| {
                let value = match *key {
                    "sync-folder" => statecraft_sync_core::settings::load_sync_folder()
                        .map(|p| p.display().to_string()),
                    "deployment" => statecraft_sync_core::deployment::load_override()
                        .map(|o| o.backend_url),
                    _ => None,
                };
                serde_json::json!({ "key": key, "value": value })
            })
            .collect();
        println!("{}", serde_json::Value::Array(rows));
        return Ok(());
    }
    for key in KNOWN_CONFIG_KEYS {
        match *key {
            "sync-folder" => match statecraft_sync_core::settings::load_sync_folder() {
                Some(p) => println!("sync-folder = {}", p.display()),
                None => println!("sync-folder = (not set)"),
            },
            "deployment" => match statecraft_sync_core::deployment::load_override() {
                Some(o) => println!("deployment = {}", o.backend_url),
                None => println!("deployment = (not set)"),
            },
            other => {
                // Defensive — if a key joins the KNOWN list but isn't wired
                // here, surface it loudly instead of silently skipping.
                println!("{other} = (no reader wired)");
            }
        }
    }
    Ok(())
}

