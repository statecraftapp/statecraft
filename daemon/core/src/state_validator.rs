//! State JSX validator — Rust side.
//!
//! Layer 1 of the agent-feedback loop (see plan
//! `let-s-think-a-little-iridescent-sonnet.md`). The heavy lifting
//! (Babel parse + identifier cross-check against the project's design
//! system scope) lives in a Node bundle produced by
//! `npm run build:state-validator`. The .mjs output is `include_str!`-ed
//! here so the daemon ships as a single binary; at runtime we spill the
//! bundle to `$TMPDIR/statecraft-state-validator-<hash>.mjs` (content-
//! addressed so we don't rewrite on every call) and talk to a lazy
//! persistent `node <path> --ndjson` worker process.
//!
//! Mirrors `validator.rs`'s shape: the same Outcome / InfraError split,
//! the same content-addressed tmp-bundle pattern. Differences:
//! - No esm.sh loader: the bundle is pure Babel parse, no network.
//! - Shorter deadline: parse + walk is ~milliseconds; 5s is generous.
//! - Different result shape: per-error `class`, `line`, `column`, hints.
//! - Persistent NDJSON worker + bounded SHA-256 LRU cache so unchanged
//!   states skip Node entirely and cache misses avoid cold V8 startup.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex as AsyncMutex;
use tokio::time::timeout;

use crate::locks::lock_recover;

/// The Node validator bundle, produced by `npm run build:state-validator`.
/// If this fails to resolve at `cargo build` time, you haven't built the
/// bundle yet; run the npm command in the repo root and retry.
const STATE_VALIDATOR_BUNDLE: &str =
    include_str!("state_validator_embedded/state_validator.mjs");

/// How long we wait for the persistent `node` worker to answer one request
/// before killing it and returning `Outcome::InfraError`. The validator is
/// pure parse + AST walk on a single state's JSX/Vue source, and completes
/// in a few milliseconds once V8 is warm. 5s catches truly wedged workers.
const STATE_VALIDATOR_TIMEOUT: Duration = Duration::from_secs(5);

/// Maximum number of `(framework, code, sorted scope, sorted namespaces)`
/// validation outcomes held in memory. Only `Outcome::Ok` is cached.
const VALIDATION_CACHE_CAPACITY: usize = 2_048;

/// Recycle the persistent Node worker if it sits idle longer than this so
/// an idle daemon doesn't hold a Node process indefinitely.
const WORKER_IDLE_TTL: Duration = Duration::from_secs(60);

/// Recycle the persistent Node worker after this many requests so V8 heap
/// stays bounded across long daemon lifetimes.
const WORKER_MAX_REQUESTS: usize = 5_000;

/// Class of error the static validator can emit. `Runtime` is reserved
/// for Layer 2 (frontend → Backend → daemon) and is never produced by
/// this validator directly; it appears in the merged status output.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ErrorClass {
    /// State code referenced a disallowed browser global or member pattern
    /// (see `BANNED_GLOBALS` / `BANNED_MEMBER_PATTERNS` in
    /// `scripts/stateValidatorCore.ts`). Sorts highest priority in `_status.md`
    /// so policy errors appear before downstream parse/scope noise.
    BannedIdentifier,
    Parse,
    UnresolvedIdentifier,
    Runtime,
}

impl ErrorClass {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::BannedIdentifier => "banned-identifier",
            Self::Parse => "parse",
            Self::UnresolvedIdentifier => "unresolved-identifier",
            Self::Runtime => "runtime",
        }
    }
}

/// One error reported against a state. `line`/`column` are 1-based to
/// match what editors and the runtime error card surface to the user.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateError {
    pub class: ErrorClass,
    pub line: u32,
    pub column: u32,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identifier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint_suggestion: Option<String>,
}

/// Input to a single validation call.
#[derive(Debug, Clone)]
pub struct StateValidateInput<'a> {
    pub code: &'a str,
    /// Identifier names in the project's DS scope (top-level + every
    /// `additionalModules[].scope`, deduplicated). Empty when the
    /// project has no DS; the validator treats empty as "no DS, skip
    /// the unresolved-identifier check entirely."
    pub scope: &'a [String],
    /// Namespace aliases (e.g. "Icons" from `additionalModules[].scopeNamespace`).
    /// Used to allow `<Icons.HeartIcon />` references when only the
    /// namespace is in scope.
    pub scope_namespaces: &'a [String],
    /// Project framework — selects the parser path (`react` → Babel JSX,
    /// `vue` → `@vue/compiler-dom` for the template + Babel for embedded
    /// expressions). Defaults to React for back-compat with older
    /// callers.
    pub framework: Framework,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Framework {
    React,
    Vue,
}

impl Framework {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::React => "react",
            Self::Vue => "vue",
        }
    }
}

impl Default for Framework {
    fn default() -> Self {
        Self::React
    }
}

/// Outcome of invoking the state validator. Mirrors `validator::Outcome`:
/// `Ok` = Node ran and returned JSON; `InfraError` = Node didn't run or
/// returned junk. We deliberately keep the two distinct so callers can
/// avoid replacing a real status with a transient infra blip.
#[derive(Debug)]
pub enum Outcome {
    Ok { errors: Vec<StateError> },
    InfraError { reason: String },
}

#[derive(Debug, Deserialize)]
struct ValidationResultJson {
    #[allow(dead_code)]
    ok: bool,
    errors: Vec<StateError>,
}

/// Bounded LRU cache keyed by SHA-256 of the canonical validation input.
struct ValidationCache {
    entries: HashMap<[u8; 32], CacheEntry>,
    order: VecDeque<([u8; 32], u64)>,
    clock: u64,
    capacity: usize,
}

struct CacheEntry {
    errors: Vec<StateError>,
    tick: u64,
}

impl ValidationCache {
    fn new(capacity: usize) -> Self {
        Self {
            entries: HashMap::new(),
            order: VecDeque::new(),
            clock: 0,
            capacity: capacity.max(1),
        }
    }

    fn get(&mut self, key: &[u8; 32]) -> Option<Vec<StateError>> {
        let entry = self.entries.get_mut(key)?;
        self.clock = self.clock.wrapping_add(1);
        entry.tick = self.clock;
        self.order.push_back((*key, self.clock));
        let errors = entry.errors.clone();
        self.compact_order_if_needed();
        Some(errors)
    }

    fn insert(&mut self, key: [u8; 32], errors: Vec<StateError>) {
        self.clock = self.clock.wrapping_add(1);
        self.entries.insert(
            key,
            CacheEntry {
                errors,
                tick: self.clock,
            },
        );
        self.order.push_back((key, self.clock));
        while self.entries.len() > self.capacity {
            let Some((old_key, old_tick)) = self.order.pop_front() else {
                break;
            };
            if self
                .entries
                .get(&old_key)
                .is_some_and(|e| e.tick == old_tick)
            {
                self.entries.remove(&old_key);
            }
        }
        self.compact_order_if_needed();
    }

    fn compact_order_if_needed(&mut self) {
        if self.order.len() <= self.capacity.saturating_mul(4) {
            return;
        }
        let entries = &self.entries;
        self.order
            .retain(|(k, tick)| entries.get(k).is_some_and(|e| e.tick == *tick));
    }
}

fn compute_cache_key(input: &StateValidateInput<'_>) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(b"state-validator-v1\0");
    let fw = input.framework.as_str().as_bytes();
    hasher.update((fw.len() as u64).to_le_bytes());
    hasher.update(fw);
    hasher.update((input.code.len() as u64).to_le_bytes());
    hasher.update(input.code.as_bytes());

    let mut sorted_scope: Vec<&str> = input.scope.iter().map(|s| s.as_str()).collect();
    sorted_scope.sort_unstable();
    sorted_scope.dedup();
    hasher.update((sorted_scope.len() as u64).to_le_bytes());
    for item in sorted_scope {
        hasher.update((item.len() as u64).to_le_bytes());
        hasher.update(item.as_bytes());
    }

    let mut sorted_namespaces: Vec<&str> =
        input.scope_namespaces.iter().map(|s| s.as_str()).collect();
    sorted_namespaces.sort_unstable();
    sorted_namespaces.dedup();
    hasher.update((sorted_namespaces.len() as u64).to_le_bytes());
    for item in sorted_namespaces {
        hasher.update((item.len() as u64).to_le_bytes());
        hasher.update(item.as_bytes());
    }

    hasher.finalize().into()
}

struct PersistentValidator {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    bundle_path: PathBuf,
    runtime_id: tokio::runtime::Id,
    last_used: Instant,
    requests_served: usize,
    generation: u64,
    #[allow(dead_code)]
    pid: Option<u32>,
}

impl PersistentValidator {
    fn spawn(bundle_path: &Path, generation: u64) -> Result<Self> {
        let mut cmd = Command::new("node");
        crate::process_registry::configure_no_window(&mut cmd);
        cmd.arg(bundle_path)
            .arg("--ndjson")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            // On Windows, Tokio drains piped ChildStderr on a `spawn_blocking`
            // thread calling blocking `ReadFile`, which blocks `Runtime::drop`
            // forever while the static `PersistentValidator` keeps `node.exe`
            // alive across `#[tokio::test]` runtimes.
            .stderr(if cfg!(windows) { Stdio::null() } else { Stdio::piped() })
            .kill_on_drop(true);

        let mut child = cmd
            .spawn()
            .with_context(|| format!("spawning `node {} --ndjson`", bundle_path.display()))?;
        let pid = child.id();
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| anyhow::anyhow!("state-validator child missing stdin pipe"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| anyhow::anyhow!("state-validator child missing stdout pipe"))?;
        // Drain stderr in the background on Unix so diagnostic output can never
        // fill the OS pipe buffer and deadlock the persistent worker.
        if let Some(stderr) = child.stderr.take() {
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr);
                let mut line = String::new();
                while let Ok(n) = reader.read_line(&mut line).await {
                    if n == 0 {
                        break;
                    }
                    let trimmed = line.trim_end();
                    if !trimmed.is_empty() {
                        tracing::debug!("[state-validator stderr] {trimmed}");
                    }
                    line.clear();
                }
            });
        }

        Ok(Self {
            child,
            stdin,
            stdout: BufReader::new(stdout),
            bundle_path: bundle_path.to_path_buf(),
            runtime_id: tokio::runtime::Handle::current().id(),
            last_used: Instant::now(),
            requests_served: 0,
            generation,
            pid,
        })
    }

    fn needs_recycle(
        &mut self,
        bundle_path: &Path,
        idle_ttl: Duration,
        max_requests: usize,
    ) -> bool {
        if self.runtime_id != tokio::runtime::Handle::current().id() {
            return true;
        }
        if self.bundle_path != bundle_path {
            return true;
        }
        if self.last_used.elapsed() > idle_ttl {
            return true;
        }
        if self.requests_served >= max_requests {
            return true;
        }
        matches!(self.child.try_wait(), Ok(Some(_)) | Err(_))
    }

    async fn round_trip(&mut self, request_line: &str) -> Result<Vec<StateError>> {
        self.stdin
            .write_all(request_line.as_bytes())
            .await
            .context("writing NDJSON request to state-validator")?;
        self.stdin
            .flush()
            .await
            .context("flushing NDJSON request to state-validator")?;

        let mut response_line = String::new();
        let n = self
            .stdout
            .read_line(&mut response_line)
            .await
            .context("reading NDJSON response from state-validator")?;
        if n == 0 {
            anyhow::bail!("state-validator closed stdout unexpectedly (EOF)");
        }

        let trimmed = response_line.trim();
        let parsed: ValidationResultJson = serde_json::from_str(trimmed).with_context(|| {
            format!(
                "parsing state-validator stdout as JSON: {}",
                trimmed.chars().take(400).collect::<String>()
            )
        })?;
        Ok(parsed.errors)
    }

    async fn kill_and_reap(&mut self) {
        let _ = self.child.start_kill();
        let _ = timeout(Duration::from_secs(2), self.child.wait()).await;
    }
}

struct ValidatorService {
    cache: StdMutex<ValidationCache>,
    worker: Arc<AsyncMutex<Option<PersistentValidator>>>,
    idle_ttl: Duration,
    max_requests: usize,
    next_generation: AtomicU64,
}

impl ValidatorService {
    fn new(cache_capacity: usize, idle_ttl: Duration, max_requests: usize) -> Self {
        Self {
            cache: StdMutex::new(ValidationCache::new(cache_capacity)),
            worker: Arc::new(AsyncMutex::new(None)),
            idle_ttl,
            max_requests,
            next_generation: AtomicU64::new(1),
        }
    }

    async fn validate(&self, input: StateValidateInput<'_>) -> Outcome {
        if input.code.trim().is_empty() {
            return Outcome::Ok { errors: Vec::new() };
        }

        let cache_key = compute_cache_key(&input);
        if let Some(cached) = lock_recover(&self.cache).get(&cache_key) {
            return Outcome::Ok { errors: cached };
        }

        match self.run_via_worker(&input).await {
            Ok(errors) => {
                lock_recover(&self.cache).insert(cache_key, errors.clone());
                Outcome::Ok { errors }
            }
            Err(err) => Outcome::InfraError {
                reason: format!("{err:#}"),
            },
        }
    }

    async fn run_via_worker(&self, input: &StateValidateInput<'_>) -> Result<Vec<StateError>> {
        let bundle_path = ensure_bundle_on_disk().await?;

        let mut request_line = serde_json::to_string(&serde_json::json!({
            "code": input.code,
            "scope": input.scope,
            "scopeNamespaces": input.scope_namespaces,
            "framework": input.framework.as_str(),
        }))
        .context("building state-validator NDJSON request")?;
        request_line.push('\n');

        let mut guard = self.worker.lock().await;
        if let Some(worker) = guard.as_mut() {
            if worker.needs_recycle(&bundle_path, self.idle_ttl, self.max_requests) {
                if let Some(mut old) = guard.take() {
                    old.kill_and_reap().await;
                }
            }
        }

        if guard.is_none() {
            let generation = self.next_generation.fetch_add(1, Ordering::Relaxed);
            let worker = PersistentValidator::spawn(&bundle_path, generation)?;
            *guard = Some(worker);
            self.spawn_idle_reaper(generation);
        }

        let worker = guard
            .as_mut()
            .expect("persistent validator worker was just initialized");

        match timeout(STATE_VALIDATOR_TIMEOUT, worker.round_trip(&request_line)).await {
            Ok(Ok(errors)) => {
                worker.last_used = Instant::now();
                worker.requests_served += 1;
                Ok(errors)
            }
            Ok(Err(err)) => {
                if let Some(mut bad) = guard.take() {
                    bad.kill_and_reap().await;
                }
                Err(err)
            }
            Err(_) => {
                if let Some(mut bad) = guard.take() {
                    bad.kill_and_reap().await;
                }
                anyhow::bail!(
                    "state-validator exceeded {}s deadline",
                    STATE_VALIDATOR_TIMEOUT.as_secs()
                );
            }
        }
    }

    fn spawn_idle_reaper(&self, generation: u64) {
        let worker_slot = Arc::downgrade(&self.worker);
        let idle_ttl = self.idle_ttl;
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(idle_ttl).await;
                let Some(slot) = worker_slot.upgrade() else {
                    break;
                };
                let mut guard = slot.lock().await;
                let Some(worker) = guard.as_ref() else {
                    break;
                };
                if worker.generation != generation {
                    break;
                }
                if worker.last_used.elapsed() >= idle_ttl {
                    if let Some(mut idle) = guard.take() {
                        idle.kill_and_reap().await;
                    }
                    break;
                }
            }
        });
    }
}

fn global_validator() -> &'static ValidatorService {
    static VALIDATOR: OnceLock<ValidatorService> = OnceLock::new();
    VALIDATOR.get_or_init(|| {
        ValidatorService::new(
            VALIDATION_CACHE_CAPACITY,
            WORKER_IDLE_TTL,
            WORKER_MAX_REQUESTS,
        )
    })
}

/// Where the bundle lands, and how it gets there. Shared with
/// [`crate::validator`] and [`crate::bundle_load_check`], which all need the
/// same content-addressed spill. See [`crate::embedded_node`].
async fn ensure_bundle_on_disk() -> Result<PathBuf> {
    crate::embedded_node::ensure_embedded_bundle("state-validator", STATE_VALIDATOR_BUNDLE).await
}

/// Validate a single state's JSX. Returns [`Outcome::InfraError`] if
/// Node couldn't run; [`Outcome::Ok`] with the errors list otherwise.
/// An empty errors list inside `Ok` means "valid"; there is no separate
/// `ok: bool` flag at the Rust level (we trust the JSON's `errors.is_empty()`).
///
/// Code that is empty or only whitespace is valid. A new project's first
/// state has no code, and the editor shows it as an empty state. The Node
/// parser would report "Unexpected token" for it.
pub async fn validate_state(input: StateValidateInput<'_>) -> Outcome {
    global_validator().validate(input).await
}

#[cfg(test)]
mod tests {

    use super::*;

    fn scope(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[tokio::test]
    async fn parses_valid_jsx_returns_ok() {
        let scope_v = scope(&["Button"]);
        let input = StateValidateInput {
            code: "<div><Button /></div>",
            scope: &scope_v,
            scope_namespaces: &[],
            framework: Framework::React,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => assert!(errors.is_empty(), "expected no errors, got {errors:?}"),
            Outcome::InfraError { reason } => panic!("infra failure — is `node` on PATH? {reason}"),
        }
    }

    /// A new project's first state has no code. The editor shows it as an
    /// empty state, so sync must not store a code error for it.
    #[tokio::test]
    async fn an_empty_state_has_no_errors() {
        for framework in [Framework::React, Framework::Vue] {
            for code in ["", "  \n\t\n"] {
                let input = StateValidateInput {
                    code,
                    scope: &[],
                    scope_namespaces: &[],
                    framework,
                };
                match validate_state(input).await {
                    Outcome::Ok { errors } => {
                        assert!(errors.is_empty(), "{framework:?} {code:?}: {errors:?}")
                    }
                    Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
                }
            }
        }
    }

    #[tokio::test]
    async fn reports_syntax_error_with_loc() {
        let input = StateValidateInput {
            code: "<div><Button",
            scope: &[],
            scope_namespaces: &[],
            framework: Framework::React,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => {
                assert_eq!(errors.len(), 1);
                assert_eq!(errors[0].class, ErrorClass::Parse);
                assert_eq!(errors[0].line, 1);
                assert!(errors[0].column > 0);
            }
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    #[tokio::test]
    async fn flags_unresolved_pascalcase_identifier() {
        let scope_v = scope(&["Card"]);
        let input = StateValidateInput {
            code: "<div><Button /></div>",
            scope: &scope_v,
            scope_namespaces: &[],
            framework: Framework::React,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => {
                assert_eq!(errors.len(), 1);
                assert_eq!(errors[0].class, ErrorClass::UnresolvedIdentifier);
                assert_eq!(errors[0].identifier.as_deref(), Some("Button"));
            }
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    #[tokio::test]
    async fn accepts_identifier_in_provided_scope() {
        let scope_v = scope(&["Button", "Card"]);
        let input = StateValidateInput {
            code: "<Card><Button /></Card>",
            scope: &scope_v,
            scope_namespaces: &[],
            framework: Framework::React,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => assert!(errors.is_empty(), "got: {errors:?}"),
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    #[tokio::test]
    async fn accepts_namespaced_member_when_namespace_in_scope() {
        let ns = scope(&["Icons"]);
        let input = StateValidateInput {
            code: "<div><Icons.Heart /></div>",
            scope: &[],
            scope_namespaces: &ns,
            framework: Framework::React,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => assert!(errors.is_empty(), "got: {errors:?}"),
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    #[tokio::test]
    async fn ignores_lowercase_html_tags() {
        let scope_v = scope(&["Button"]);
        let input = StateValidateInput {
            code: "<div><span>hi</span><img src=\"x\" /></div>",
            scope: &scope_v,
            scope_namespaces: &[],
            framework: Framework::React,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => assert!(errors.is_empty(), "got: {errors:?}"),
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    #[tokio::test]
    async fn recognizes_locally_declared_components() {
        let scope_v = scope(&["Button"]);
        let input = StateValidateInput {
            code: "() => { const Foo = () => null; return <Foo />; }",
            scope: &scope_v,
            scope_namespaces: &[],
            framework: Framework::React,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => assert!(errors.is_empty(), "got: {errors:?}"),
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    #[tokio::test]
    async fn suggests_levenshtein_match() {
        let scope_v = scope(&["Button"]);
        let input = StateValidateInput {
            code: "<Buton />",
            scope: &scope_v,
            scope_namespaces: &[],
            framework: Framework::React,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => {
                assert_eq!(errors.len(), 1);
                let hint = errors[0].hint_title.as_deref().unwrap_or("");
                assert!(hint.contains("Button"), "expected Did-you-mean hint, got: {hint}");
            }
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    #[tokio::test]
    async fn skips_identifier_check_when_scope_empty_and_no_ds() {
        let input = StateValidateInput {
            code: "<div><Button /></div>",
            scope: &[],
            scope_namespaces: &[],
            framework: Framework::React,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => assert!(errors.is_empty(), "got: {errors:?}"),
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    // ---- Vue -----------------------------------------------------------
    //
    // Every test above is React, which is how issue #270 shipped: the bundle
    // resolved `@vue/compiler-dom` for a browser, so its entity decoder was
    // `document.createElement('div').innerHTML`, and any `&amp;` in a Vue
    // state came back as `parse: document is not defined` at 1:1, marking a
    // healthy state FAIL in `_status.md` with a message describing nothing an
    // agent could act on. These run `node` against the real embedded bundle,
    // so they cover the shipped bytes rather than a re-import of the source.

    #[tokio::test]
    async fn vue_template_with_html_entities_parses() {
        let input = StateValidateInput {
            code: "<template><div>Tools &amp; toys&nbsp;&#9670;</div></template>",
            scope: &[],
            scope_namespaces: &[],
            framework: Framework::Vue,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => assert!(errors.is_empty(), "got: {errors:?}"),
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    #[tokio::test]
    async fn vue_entity_in_bound_attribute_parses() {
        // The parser decodes attribute values on a separate path from text,
        // so an entity inside a binding is its own case.
        let input = StateValidateInput {
            code: r#"<template><div :title="'Tools &amp; toys'">x</div></template>"#,
            scope: &[],
            scope_namespaces: &[],
            framework: Framework::Vue,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => assert!(errors.is_empty(), "got: {errors:?}"),
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    #[tokio::test]
    async fn vue_syntax_error_still_reports_parse_class() {
        // Without this the two tests above could pass because the Vue parse
        // path went dead rather than because it works.
        let input = StateValidateInput {
            code: "<template><div>oops</template>",
            scope: &[],
            scope_namespaces: &[],
            framework: Framework::Vue,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => {
                assert_eq!(errors.len(), 1, "got: {errors:?}");
                assert_eq!(errors[0].class, ErrorClass::Parse);
                assert!(
                    !errors[0].message.contains("document is not defined"),
                    "browser-only parser path is back: {}",
                    errors[0].message
                );
            }
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    // A state `.vue` file is a single `<template>` block, and both render
    // surfaces reach it through the same `extractTemplate`, which anchors on
    // `^<template`. Neither shape below was reported by anything before
    // 2026-09-08: the first throws on the canvas and was silent headlessly,
    // the second is discarded without an error anywhere. The 4 July import
    // feedback recorded the format as "`<template>` root + optional `<script
    // setup>`" and nothing contradicted it.

    #[tokio::test]
    async fn vue_script_before_the_template_is_a_parse_error() {
        let input = StateValidateInput {
            code: "<script setup>\nconst items = [1, 2]\n</script>\n<template>\n  <div>{{ items }}</div>\n</template>",
            scope: &[],
            scope_namespaces: &[],
            framework: Framework::Vue,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => {
                assert_eq!(errors.len(), 1, "got: {errors:?}");
                assert_eq!(errors[0].class, ErrorClass::Parse);
                assert_eq!(errors[0].line, 1);
                assert!(
                    errors[0].message.contains("has to START with <template>"),
                    "got: {}",
                    errors[0].message
                );
            }
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    #[tokio::test]
    async fn vue_blocks_after_the_template_are_reported_as_dropped() {
        let input = StateValidateInput {
            code: "<template>\n  <div>hi</div>\n</template>\n<style scoped>\n.a { color: red }\n</style>",
            scope: &[],
            scope_namespaces: &[],
            framework: Framework::Vue,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => {
                assert_eq!(errors.len(), 1, "got: {errors:?}");
                assert_eq!(errors[0].class, ErrorClass::Parse);
                assert_eq!(errors[0].line, 4, "should point at the block, not the file");
                assert!(errors[0].message.contains("dropped"), "got: {}", errors[0].message);
            }
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    #[tokio::test]
    async fn vue_nested_templates_are_not_sfc_blocks() {
        // The negative that keeps the check above from being a blanket refusal
        // of the word `template`. `<template v-if>` and `<template #slot>` are
        // ordinary template syntax and appear in most real states; flagging
        // either would fail a healthy project on every save.
        for code in [
            "<template><div><template v-if=\"true\"><span>a</span></template></div></template>",
            "<template><Card><template #icon><Icon /></template>body</Card></template>",
            "<Card><template #icon><Icon /></template>bare fragment</Card>",
            "<!-- a note -->\n<template><div>hi</div></template>",
        ] {
            let input = StateValidateInput {
                code,
                scope: &[],
                scope_namespaces: &[],
                framework: Framework::Vue,
            };
            match validate_state(input).await {
                Outcome::Ok { errors } => {
                    assert!(errors.is_empty(), "{code} → {errors:?}");
                }
                Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
            }
        }
    }

    #[tokio::test]
    async fn vue_unresolved_component_is_flagged() {
        let scope_v = scope(&["Card"]);
        let input = StateValidateInput {
            code: "<template><MyCard /></template>",
            scope: &scope_v,
            scope_namespaces: &[],
            framework: Framework::Vue,
        };
        match validate_state(input).await {
            Outcome::Ok { errors } => {
                assert_eq!(errors.len(), 1, "got: {errors:?}");
                assert_eq!(errors[0].class, ErrorClass::UnresolvedIdentifier);
                assert_eq!(errors[0].identifier.as_deref(), Some("MyCard"));
            }
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
    }

    #[tokio::test]
    async fn cache_hit_skips_worker_round_trip() {
        let svc = ValidatorService::new(64, WORKER_IDLE_TTL, WORKER_MAX_REQUESTS);
        let scope_a = scope(&["Card", "Button"]);
        let scope_b = scope(&["Button", "Card", "Button"]);

        let first = svc
            .validate(StateValidateInput {
                code: "<Card><Button /></Card>",
                scope: &scope_a,
                scope_namespaces: &[],
                framework: Framework::React,
            })
            .await;
        match first {
            Outcome::Ok { errors } => assert!(errors.is_empty(), "got: {errors:?}"),
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
        assert_eq!(
            svc.worker.lock().await.as_ref().map(|w| w.requests_served),
            Some(1),
        );

        // Same content with differently ordered/duplicated scope hits the cache.
        let second = svc
            .validate(StateValidateInput {
                code: "<Card><Button /></Card>",
                scope: &scope_b,
                scope_namespaces: &[],
                framework: Framework::React,
            })
            .await;
        match second {
            Outcome::Ok { errors } => assert!(errors.is_empty(), "got: {errors:?}"),
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
        assert_eq!(
            svc.worker.lock().await.as_ref().map(|w| w.requests_served),
            Some(1),
            "cache hit must not send a second request to the worker",
        );

        // Even with no worker running at all, a cache hit returns Ok without spawning.
        if let Some(mut w) = svc.worker.lock().await.take() {
            w.kill_and_reap().await;
        }
        let third = svc
            .validate(StateValidateInput {
                code: "<Card><Button /></Card>",
                scope: &scope_a,
                scope_namespaces: &[],
                framework: Framework::React,
            })
            .await;
        match third {
            Outcome::Ok { errors } => assert!(errors.is_empty(), "got: {errors:?}"),
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
        assert!(
            svc.worker.lock().await.is_none(),
            "cache hit must not lazily spawn a worker",
        );
    }

    #[tokio::test]
    async fn sequential_react_and_vue_validations_reuse_one_worker_pid() {
        let svc = ValidatorService::new(64, WORKER_IDLE_TTL, WORKER_MAX_REQUESTS);
        let scope_v = scope(&["Button", "Card"]);

        let cases = [
            ("<div><Button /></div>", Framework::React, true),
            ("<template><div><Card /></div></template>", Framework::Vue, true),
            ("<div><MissingComp /></div>", Framework::React, false),
            ("<template><MissingVue /></template>", Framework::Vue, false),
        ];

        let mut pids = Vec::new();
        for (code, framework, expect_clean) in cases {
            match svc
                .validate(StateValidateInput {
                    code,
                    scope: &scope_v,
                    scope_namespaces: &[],
                    framework,
                })
                .await
            {
                Outcome::Ok { errors } => {
                    assert_eq!(
                        errors.is_empty(),
                        expect_clean,
                        "{framework:?} {code} → {errors:?}",
                    );
                }
                Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
            }
            let pid = svc
                .worker
                .lock()
                .await
                .as_ref()
                .and_then(|w| w.pid)
                .expect("worker should be alive with a PID");
            pids.push(pid);
        }

        assert!(
            pids.windows(2).all(|w| w[0] == w[1]),
            "expected all React + Vue validations to reuse one worker PID, got {pids:?}",
        );
        assert_eq!(
            svc.worker.lock().await.as_ref().map(|w| w.requests_served),
            Some(4),
        );
    }

    #[tokio::test]
    async fn recovers_cleanly_after_worker_termination_and_eof() {
        let svc = ValidatorService::new(64, WORKER_IDLE_TTL, WORKER_MAX_REQUESTS);
        let scope_v = scope(&["Button"]);

        // 1. Warm the persistent worker and record its PID.
        match svc
            .validate(StateValidateInput {
                code: "<div><Button /></div>",
                scope: &scope_v,
                scope_namespaces: &[],
                framework: Framework::React,
            })
            .await
        {
            Outcome::Ok { errors } => assert!(errors.is_empty()),
            Outcome::InfraError { reason } => panic!("infra failure: {reason}"),
        }
        let pid1 = svc
            .worker
            .lock()
            .await
            .as_ref()
            .and_then(|w| w.pid)
            .expect("worker should have a PID");

        // 2. Kill the child process externally (leaving the dead entry in the slot).
        {
            let mut guard = svc.worker.lock().await;
            let worker = guard.as_mut().expect("worker should exist");
            worker.kill_and_reap().await;
        }

        // Next uncached validation detects the dead worker and spawns a fresh one.
        match svc
            .validate(StateValidateInput {
                code: "<span><Button /></span>",
                scope: &scope_v,
                scope_namespaces: &[],
                framework: Framework::React,
            })
            .await
        {
            Outcome::Ok { errors } => assert!(errors.is_empty()),
            Outcome::InfraError { reason } => panic!("expected clean respawn, got: {reason}"),
        }
        let pid2 = svc
            .worker
            .lock()
            .await
            .as_ref()
            .and_then(|w| w.pid)
            .expect("respawned worker should have a PID");
        assert_ne!(pid1, pid2, "respawned worker must have a new PID");

        // 3. Simulate unexpected mid-request EOF: replace the slot with a live
        // node child that exits immediately upon receiving a stdin line.
        let bundle_path = ensure_bundle_on_disk().await.expect("bundle on disk");
        {
            let mut cmd = Command::new("node");
            cmd.arg("-e")
                .arg("process.stdin.once('data', () => process.exit(0));")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            let mut child = cmd.spawn().expect("spawn eof child");
            let pid = child.id();
            let stdin = child.stdin.take().unwrap();
            let stdout = child.stdout.take().unwrap();
            let mut guard = svc.worker.lock().await;
            if let Some(mut old) = guard.take() {
                old.kill_and_reap().await;
            }
            *guard = Some(PersistentValidator {
                child,
                stdin,
                stdout: BufReader::new(stdout),
                bundle_path,
                runtime_id: tokio::runtime::Handle::current().id(),
                last_used: Instant::now(),
                requests_served: 0,
                generation: 999,
                pid,
            });
        }

        let eof_input = StateValidateInput {
            code: "<section><Button /></section>",
            scope: &scope_v,
            scope_namespaces: &[],
            framework: Framework::React,
        };
        match svc.validate(eof_input.clone()).await {
            Outcome::InfraError { reason } => {
                assert!(
                    reason.contains("EOF") || reason.contains("closed"),
                    "expected EOF infra error, got: {reason}",
                );
            }
            Outcome::Ok { errors } => panic!("expected InfraError on EOF, got Ok({errors:?})"),
        }
        assert!(
            svc.worker.lock().await.is_none(),
            "failed worker must be dropped after EOF",
        );

        // InfraError must NOT have been cached: retrying the exact same input
        // lazily respawns a healthy worker and succeeds.
        match svc.validate(eof_input).await {
            Outcome::Ok { errors } => assert!(errors.is_empty(), "got: {errors:?}"),
            Outcome::InfraError { reason } => panic!("expected clean recovery, got: {reason}"),
        }
    }

    #[test]
    fn cache_evicts_least_recently_used_entry() {
        let mut cache = ValidationCache::new(2);
        let k1 = [1u8; 32];
        let k2 = [2u8; 32];
        let k3 = [3u8; 32];

        cache.insert(k1, Vec::new());
        cache.insert(k2, Vec::new());
        // Touch k1 so k2 becomes least-recently used.
        assert!(cache.get(&k1).is_some());
        cache.insert(k3, Vec::new());

        assert!(cache.get(&k1).is_some(), "recently used entry must remain");
        assert!(cache.get(&k2).is_none(), "LRU entry must be evicted");
        assert!(cache.get(&k3).is_some(), "newest entry must remain");
    }
}
