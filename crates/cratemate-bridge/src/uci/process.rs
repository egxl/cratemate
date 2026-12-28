use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::mpsc;
use tracing::{debug, warn};

use crate::uci::codec::{parse_line, ParsedInfo, UciEvent};

#[derive(Debug, Clone)]
pub struct SearchOutcome {
    pub best_move: String,
    pub ponder: Option<String>,
    pub infos: Vec<ParsedInfo>,
}

pub struct UciProcess {
    pub engine_id: String,
    pub engine_name: String,
    pub path: PathBuf,
    child: Child,
    stdin: ChildStdin,
    lines: Lines<BufReader<ChildStdout>>,
    available_options: Vec<String>,
    current_multipv: u16,
    current_limit_strength: Option<bool>,
    current_elo: Option<u16>,
}

impl UciProcess {
    pub async fn spawn(
        engine_id: impl Into<String>,
        path: &Path,
        threads: u16,
        hash_mb: u32,
        syzygy_paths: &[PathBuf],
        extra_options: &BTreeMap<String, String>,
    ) -> Result<Self> {
        let engine_id = engine_id.into();
        if !path.exists() {
            return Err(anyhow!(
                "engine binary '{}' not found at {}",
                engine_id,
                path.display()
            ));
        }

        let mut cmd = Command::new(path);
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);

        if let Some(parent) = path.parent() {
            cmd.current_dir(parent);
        }

        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .with_context(|| format!("failed to spawn engine '{}'", path.display()))?;

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| anyhow!("failed to open stdin for engine '{}'", engine_id))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| anyhow!("failed to open stdout for engine '{}'", engine_id))?;

        let mut proc = Self {
            engine_id: engine_id.clone(),
            engine_name: engine_id,
            path: path.to_path_buf(),
            child,
            stdin,
            lines: BufReader::new(stdout).lines(),
            available_options: Vec::new(),
            current_multipv: 1,
            current_limit_strength: None,
            current_elo: None,
        };

        proc.handshake().await?;
        proc.configure(threads, hash_mb, syzygy_paths, extra_options)
            .await?;
        Ok(proc)
    }

    async fn handshake(&mut self) -> Result<()> {
        self.send_line("uci").await?;
        let deadline = tokio::time::sleep(Duration::from_secs(6));
        tokio::pin!(deadline);

        loop {
            tokio::select! {
                _ = &mut deadline => {
                    return Err(anyhow!("timed out waiting for uciok from '{}'", self.engine_id));
                }
                line = self.lines.next_line() => {
                    let Some(line) = line? else {
                        return Err(anyhow!("engine '{}' exited during UCI handshake", self.engine_id));
                    };
                    match parse_line(&line) {
                        UciEvent::IdName(name) => self.engine_name = name,
                        UciEvent::OptionName(name) => self.available_options.push(name),
                        UciEvent::UciOk => return Ok(()),
                        _ => {}
                    }
                }
            }
        }
    }

    pub async fn configure(
        &mut self,
        threads: u16,
        hash_mb: u32,
        syzygy_paths: &[PathBuf],
        extra_options: &BTreeMap<String, String>,
    ) -> Result<()> {
        if self.has_option("Threads") {
            self.set_option("Threads", &threads.max(1).to_string())
                .await?;
        }
        if self.has_option("Hash") {
            self.set_option("Hash", &hash_mb.max(16).to_string())
                .await?;
        }
        if !syzygy_paths.is_empty() && self.has_option("SyzygyPath") {
            let sep = if cfg!(windows) { ";" } else { ":" };
            let joined = syzygy_paths
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join(sep);
            self.set_option("SyzygyPath", &joined).await?;
        }
        for (k, v) in extra_options {
            self.set_option(k, v).await?;
        }
        self.is_ready().await
    }

    pub fn has_option(&self, name: &str) -> bool {
        self.available_options
            .iter()
            .any(|o| o.eq_ignore_ascii_case(name))
    }

    pub async fn set_option(&mut self, name: &str, value: &str) -> Result<()> {
        self.send_line(&format!("setoption name {name} value {value}"))
            .await
    }

    pub async fn set_multipv(&mut self, multipv: u16) -> Result<()> {
        let target = multipv.max(1);
        if self.current_multipv != target && (self.has_option("MultiPV") || self.available_options.is_empty()) {
            self.set_option("MultiPV", &target.to_string()).await?;
            self.current_multipv = target;
        }
        Ok(())
    }

    pub async fn set_elo(&mut self, elo: Option<u16>) -> Result<()> {
        match elo {
            Some(target_elo) => {
                if self.has_option("UCI_LimitStrength") && self.current_limit_strength != Some(true) {
                    self.set_option("UCI_LimitStrength", "true").await?;
                    self.current_limit_strength = Some(true);
                }
                if self.has_option("UCI_Elo") && self.current_elo != Some(target_elo) {
                    self.set_option("UCI_Elo", &target_elo.to_string()).await?;
                    self.current_elo = Some(target_elo);
                }
            }
            None => {
                if self.has_option("UCI_LimitStrength") && self.current_limit_strength != Some(false) {
                    self.set_option("UCI_LimitStrength", "false").await?;
                    self.current_limit_strength = Some(false);
                }
            }
        }
        Ok(())
    }

    pub async fn is_ready(&mut self) -> Result<()> {
        self.send_line("isready").await?;
        let deadline = tokio::time::sleep(Duration::from_secs(5));
        tokio::pin!(deadline);

        loop {
            tokio::select! {
                _ = &mut deadline => {
                    return Err(anyhow!("timed out waiting for readyok from '{}'", self.engine_id));
                }
                line = self.lines.next_line() => {
                    let Some(line) = line? else {
                        return Err(anyhow!("engine '{}' exited while waiting for readyok", self.engine_id));
                    };
                    if matches!(parse_line(&line), UciEvent::ReadyOk) {
                        return Ok(());
                    }
                }
            }
        }
    }

    pub async fn send_line(&mut self, cmd: &str) -> Result<()> {
        debug!(engine = %self.engine_id, cmd, "-> UCI");
        self.stdin
            .write_all(cmd.as_bytes())
            .await
            .with_context(|| format!("failed writing to engine '{}'", self.engine_id))?;
        self.stdin.write_all(b"\n").await?;
        self.stdin.flush().await?;
        Ok(())
    }

    /// Run a search until `bestmove`, cancellation, or `hard_timeout`.
    /// Always drains stale `bestmove` after sending `stop` when cancelled.
    pub async fn search(
        &mut self,
        fen: &str,
        multipv: u16,
        elo: Option<u16>,
        go_cmd: &str,
        hard_timeout: Duration,
        cancel_rx: &mut mpsc::Receiver<()>,
        on_info: impl Fn(ParsedInfo),
    ) -> Result<Option<SearchOutcome>> {
        self.set_multipv(multipv).await?;
        self.set_elo(elo).await?;
        self.send_line(&format!("position fen {fen}")).await?;
        self.send_line(go_cmd).await?;

        let mut infos = Vec::new();
        let deadline = tokio::time::sleep(hard_timeout);
        tokio::pin!(deadline);

        loop {
            tokio::select! {
                biased;
                _ = cancel_rx.recv() => {
                    let _ = self.send_line("stop").await;
                    let _ = self.drain_bestmove(Duration::from_secs(1)).await;
                    return Ok(None);
                }
                _ = &mut deadline => {
                    let _ = self.send_line("stop").await;
                    if let Ok(Some((best_move, ponder))) = self.drain_bestmove(Duration::from_secs(1)).await {
                        return Ok(Some(SearchOutcome { best_move, ponder, infos }));
                    }
                    return Ok(None);
                }
                line = self.lines.next_line() => {
                    let Some(line) = line? else {
                        return Err(anyhow!("engine '{}' terminated during search", self.engine_id));
                    };
                    match parse_line(&line) {
                        UciEvent::Info(info) => {
                            on_info(info.clone());
                            infos.push(info);
                        }
                        UciEvent::BestMove { best_move, ponder } => {
                            return Ok(Some(SearchOutcome { best_move, ponder, infos }));
                        }
                        _ => {}
                    }
                }
            }
        }
    }

    async fn drain_bestmove(&mut self, timeout: Duration) -> Result<Option<(String, Option<String>)>> {
        let deadline = tokio::time::sleep(timeout);
        tokio::pin!(deadline);
        loop {
            tokio::select! {
                _ = &mut deadline => {
                    warn!(engine = %self.engine_id, "timed out draining bestmove after stop");
                    return Ok(None);
                }
                line = self.lines.next_line() => {
                    let Some(line) = line? else {
                        return Ok(None);
                    };
                    if let UciEvent::BestMove { best_move, ponder } = parse_line(&line) {
                        return Ok(Some((best_move, ponder)));
                    }
                }
            }
        }
    }

    pub async fn shutdown(mut self) {
        let _ = self.send_line("quit").await;
        match tokio::time::timeout(Duration::from_millis(500), self.child.wait()).await {
            Ok(_) => {}
            Err(_) => {
                let _ = self.child.kill().await;
            }
        }
    }
}

/// Convenience helper for `cratemate doctor`.
pub async fn probe_engine(path: &Path) -> Result<String> {
    let proc = UciProcess::spawn("probe", path, 1, 16, &[], &BTreeMap::new()).await?;
    let name = proc.engine_name.clone();
    proc.shutdown().await;
    Ok(name)
}
