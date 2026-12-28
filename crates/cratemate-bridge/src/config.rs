use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BridgeConfig {
    #[serde(default)]
    pub server: ServerConfig,
    #[serde(default)]
    pub book: BookConfig,
    #[serde(default)]
    pub syzygy: SyzygyConfig,
    #[serde(default)]
    pub engines: Vec<EngineEntry>,
}

impl Default for BridgeConfig {
    fn default() -> Self {
        let base = cratemate_home();
        let ext = if cfg!(windows) { ".exe" } else { "" };
        Self {
            server: ServerConfig::default(),
            book: BookConfig::default(),
            syzygy: SyzygyConfig::default(),
            engines: [
                EngineEntry {
                    id: "stockfish".into(),
                    name: "Stockfish".into(),
                    path: base.join("engines").join(format!("stockfish{ext}")),
                    threads: default_threads(),
                    hash_mb: 256,
                    uci_options: BTreeMap::new(),
                },
                EngineEntry {
                    id: "drawfish".into(),
                    name: "Drawfish".into(),
                    path: base.join("engines").join(format!("drawfish{ext}")),
                    threads: default_threads(),
                    hash_mb: 256,
                    uci_options: BTreeMap::new(),
                },
            ]
            .into_iter()
            .chain(default_maia3_engines())
            .collect(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerConfig {
    #[serde(default = "default_host")]
    pub host: String,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default)]
    pub auth_token: Option<String>,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            host: default_host(),
            port: default_port(),
            auth_token: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BookConfig {
    #[serde(default)]
    pub polyglot_path: Option<PathBuf>,
    #[serde(default = "default_book_max_ply")]
    pub max_ply: u16,
}

impl Default for BookConfig {
    fn default() -> Self {
        Self {
            polyglot_path: None,
            max_ply: default_book_max_ply(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SyzygyConfig {
    #[serde(default)]
    pub paths: Vec<PathBuf>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EngineEntry {
    pub id: String,
    pub name: String,
    pub path: PathBuf,
    #[serde(default = "default_threads")]
    pub threads: u16,
    #[serde(default = "default_hash_mb")]
    pub hash_mb: u32,
    #[serde(default)]
    pub uci_options: BTreeMap<String, String>,
}

fn default_host() -> String {
    "127.0.0.1".into()
}

fn default_port() -> u16 {
    27182
}

fn default_book_max_ply() -> u16 {
    20
}

fn default_threads() -> u16 {
    std::thread::available_parallelism()
        .map(|n| (n.get() / 2).clamp(1, 8) as u16)
        .unwrap_or(2)
}

fn default_hash_mb() -> u32 {
    256
}

pub fn cratemate_home() -> PathBuf {
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".cratemate")
}

pub fn default_config_path() -> PathBuf {
    cratemate_home().join("engines.toml")
}

pub fn maia3_venv_dir() -> PathBuf {
    cratemate_home().join("venvs").join("maia3")
}

pub fn maia3_engine_binary(size: &str) -> PathBuf {
    if cfg!(windows) {
        maia3_venv_dir()
            .join("Scripts")
            .join(format!("maia3-{size}.exe"))
    } else {
        maia3_venv_dir().join("bin").join(format!("maia3-{size}"))
    }
}

pub fn default_maia3_engines() -> Vec<EngineEntry> {
    [("5m", "5M"), ("23m", "23M"), ("79m", "79M")]
        .into_iter()
        .map(|(size, label)| EngineEntry {
            id: format!("maia3-{size}"),
            name: format!("Maia-3 ({label})"),
            path: maia3_engine_binary(size),
            threads: default_threads(),
            hash_mb: 256,
            uci_options: BTreeMap::new(),
        })
        .collect()
}

pub fn expand_tilde(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    } else if raw == "~" {
        if let Some(home) = dirs::home_dir() {
            return home;
        }
    }
    path.to_path_buf()
}

impl BridgeConfig {
    pub fn load(path: &Path) -> Result<Self> {
        let content = std::fs::read_to_string(path)
            .with_context(|| format!("failed to read config at {}", path.display()))?;
        let mut cfg: BridgeConfig = toml::from_str(&content)
            .with_context(|| format!("failed to parse TOML config at {}", path.display()))?;
        cfg.normalize_paths();
        Ok(cfg)
    }

    pub fn load_or_default(path: &Path) -> Result<Self> {
        if path.exists() {
            Self::load(path)
        } else {
            let mut cfg = Self::default();
            cfg.normalize_paths();
            Ok(cfg)
        }
    }

    pub fn save(&self, path: &Path) -> Result<()> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("failed to create config dir {}", parent.display()))?;
        }
        let encoded = toml::to_string_pretty(self).context("failed to serialize engines.toml")?;
        std::fs::write(path, encoded)
            .with_context(|| format!("failed to write config at {}", path.display()))?;
        Ok(())
    }

    pub fn normalize_paths(&mut self) {
        if let Some(ref p) = self.book.polyglot_path {
            let s = p.to_string_lossy();
            if s.trim().is_empty() {
                self.book.polyglot_path = None;
            } else {
                self.book.polyglot_path = Some(expand_tilde(p));
            }
        }
        self.syzygy.paths = self
            .syzygy
            .paths
            .iter()
            .filter(|p| !p.to_string_lossy().trim().is_empty())
            .map(|p| expand_tilde(p))
            .collect();
        for eng in &mut self.engines {
            eng.path = expand_tilde(&eng.path);
        }
    }

    pub fn find_engine(&self, id: &str) -> Option<&EngineEntry> {
        self.engines.iter().find(|e| e.id == id)
    }

    pub fn effective_auth_token(&self) -> Option<&str> {
        self.server
            .auth_token
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_config_includes_maia3_engines() {
        let cfg = BridgeConfig::default();
        assert_eq!(cfg.engines[0].id, "stockfish");
        assert_eq!(cfg.engines[1].id, "drawfish");

        let (bin_dir, ext) = if cfg!(windows) {
            ("Scripts", ".exe")
        } else {
            ("bin", "")
        };
        let expected_dir = cratemate_home().join("venvs").join("maia3").join(bin_dir);
        for (index, (id, name)) in [
            ("maia3-5m", "Maia-3 (5M)"),
            ("maia3-23m", "Maia-3 (23M)"),
            ("maia3-79m", "Maia-3 (79M)"),
        ]
        .into_iter()
        .enumerate()
        {
            let entry = &cfg.engines[index + 2];
            assert_eq!(entry.id, id);
            assert_eq!(entry.name, name);
            assert_eq!(entry.path, expected_dir.join(format!("{id}{ext}")));
            assert_eq!(entry.threads, default_threads());
            assert_eq!(entry.hash_mb, 256);
            assert!(entry.uci_options.is_empty());
        }
    }

    #[test]
    fn parses_sample_toml_and_normalizes_paths() {
        let raw = r#"
[server]
host = "127.0.0.1"
port = 27190
auth_token = "   "

[book]
polyglot_path = ""
max_ply = 16

[syzygy]
paths = [""]

[[engines]]
id = "stockfish"
name = "Stockfish"
path = "~/engines/stockfish"
threads = 2
hash_mb = 128
"#;
        let mut cfg: BridgeConfig = toml::from_str(raw).unwrap();
        cfg.normalize_paths();
        assert_eq!(cfg.server.port, 27190);
        assert!(cfg.effective_auth_token().is_none());
        assert!(cfg.book.polyglot_path.is_none());
        assert!(cfg.syzygy.paths.is_empty());
        assert_eq!(cfg.book.max_ply, 16);
        assert!(cfg.find_engine("stockfish").is_some());
    }
}
