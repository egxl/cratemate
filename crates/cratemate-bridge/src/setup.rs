//! Automated engine & asset installer + health checker (`cratemate setup` / `cratemate doctor`).
//! - Downloads official Stockfish release binary matching host OS/CPU (en-croissant pattern).
//! - Clones and compiles `nmrugg/Drawfish` using local `git`, `g++`, and `mingw32-make`/`make`.
//! - Installs Maia-3 in a Python virtual environment and caches its model weights.
//! - Downloads a default Polyglot opening book and 3-4 (optionally 5) piece Syzygy tablebases.

use std::collections::HashSet;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{anyhow, Context, Result};
use futures_util::stream::{self, StreamExt};
use serde::Deserialize;
use tracing::{info, warn};

use crate::book::PolyglotBook;
use crate::config::{
    BridgeConfig, EngineEntry, cratemate_home, default_config_path, default_maia3_engines,
    maia3_engine_binary, maia3_venv_dir,
};
use crate::syzygy::SyzygyProber;
use crate::uci::process::probe_engine;

const DEFAULT_BOOK_URLS: &[&str] = &[
    "https://raw.githubusercontent.com/gmcheems-org/free-opening-books/main/books/bin/rodent.bin",
    "https://raw.githubusercontent.com/gmcheems-org/free-opening-books/main/books/bin/gm2001.bin",
];

const SYZYGY_WDL_URL: &str = "https://tablebase.lichess.ovh/tables/standard/3-4-5-wdl/";
const SYZYGY_DTZ_URL: &str = "https://tablebase.lichess.ovh/tables/standard/3-4-5-dtz/";
const SYZYGY_DOWNLOAD_CONCURRENCY: usize = 6;
const MAIA3_PACKAGE: &str =
    "maia3 @ git+https://github.com/CSSLab/maia3.git@1e13597c42d4858b7cfd7cfdae01e297263364b2";
const MAIA3_MODELS: &[&str] = &["maia3-5m", "maia3-23m", "maia3-79m"];

#[derive(Debug, Clone, Default)]
pub struct SetupOptions {
    pub skip_stockfish: bool,
    pub skip_drawfish: bool,
    pub skip_maia3: bool,
    pub skip_book: bool,
    pub skip_syzygy: bool,
    pub syzygy_5: bool,
    pub force: bool,
    pub if_missing: bool,
}

#[derive(Debug, Deserialize)]
struct GithubRelease {
    tag_name: String,
    assets: Vec<GithubAsset>,
}

#[derive(Debug, Deserialize)]
struct GithubAsset {
    name: String,
    browser_download_url: String,
}

fn engines_dir() -> PathBuf {
    cratemate_home().join("engines")
}

fn src_dir() -> PathBuf {
    cratemate_home().join("src")
}

fn default_book_path() -> PathBuf {
    cratemate_home().join("books").join("default.bin")
}

fn syzygy_dir() -> PathBuf {
    cratemate_home().join("syzygy")
}

fn part_path_for(target: &Path) -> PathBuf {
    let mut part = target.as_os_str().to_os_string();
    part.push(".part");
    PathBuf::from(part)
}

async fn write_file_atomic(target: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = target.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    let part = part_path_for(target);
    tokio::fs::write(&part, bytes)
        .await
        .with_context(|| format!("failed to write temporary file {}", part.display()))?;

    #[cfg(windows)]
    if target.exists() {
        let _ = tokio::fs::remove_file(target).await;
    }

    if let Err(err) = tokio::fs::rename(&part, target).await {
        let _ = tokio::fs::remove_file(&part).await;
        return Err(err).with_context(|| {
            format!(
                "failed to rename {} to {}",
                part.display(),
                target.display()
            )
        });
    }
    Ok(())
}

pub async fn install_default_book(target_path: &Path) -> Result<PathBuf> {
    if let Some(parent) = target_path.parent() {
        std::fs::create_dir_all(parent)?;
    }

    let client = reqwest::Client::builder()
        .user_agent("cratemate-setup/0.1")
        .build()?;

    let mut last_err: Option<anyhow::Error> = None;

    for url in DEFAULT_BOOK_URLS {
        info!(url, "downloading default Polyglot opening book...");
        let attempt: Result<()> = async {
            let bytes = client
                .get(*url)
                .send()
                .await?
                .error_for_status()?
                .bytes()
                .await?;

            if bytes.is_empty() || bytes.len() % 16 != 0 {
                return Err(anyhow!(
                    "invalid Polyglot book size ({} bytes, expected non-zero multiple of 16)",
                    bytes.len()
                ));
            }

            write_file_atomic(target_path, &bytes).await?;

            let book = PolyglotBook::open(target_path)?;
            if book.entry_count() == 0 {
                return Err(anyhow!("downloaded Polyglot book has 0 entries"));
            }

            info!(
                path = %target_path.display(),
                entries = book.entry_count(),
                "Polyglot opening book installed"
            );
            Ok(())
        }
        .await;

        match attempt {
            Ok(()) => return Ok(target_path.to_path_buf()),
            Err(err) => {
                warn!(url, error = %err, "Polyglot book download attempt failed");
                last_err = Some(err);
            }
        }
    }

    Err(last_err.unwrap_or_else(|| anyhow!("all Polyglot opening book downloads failed")))
}

pub fn parse_syzygy_listing(html: &str, ext: &str) -> Vec<String> {
    let suffix = format!(".{ext}");
    let mut seen = HashSet::new();
    let mut results = Vec::new();
    let bytes = html.as_bytes();
    let mut cursor = 0usize;

    while let Some(rel_idx) = html[cursor..].find("href=") {
        let idx = cursor + rel_idx;
        cursor = idx + 5;

        // Avoid matching attributes like `data-href=`.
        if idx > 0 && !bytes[idx - 1].is_ascii_whitespace() {
            continue;
        }

        let rest = &html[cursor..];
        let quote = match rest.as_bytes().first().copied() {
            Some(b'"') => '"',
            Some(b'\'') => '\'',
            _ => continue,
        };
        let after_quote = &rest[1..];
        let Some(end) = after_quote.find(quote) else {
            break;
        };
        let candidate = &after_quote[..end];
        cursor += 1 + end + 1;

        let Some(stem) = candidate.strip_suffix(&suffix) else {
            continue;
        };
        if !stem.is_empty()
            && stem.contains('v')
            && stem.bytes().all(|b| b.is_ascii_alphabetic())
            && seen.insert(candidate.to_string())
        {
            results.push(candidate.to_string());
        }
    }

    results
}

pub fn syzygy_piece_count(filename: &str) -> Option<usize> {
    let stem = match filename.rsplit_once('.') {
        Some((s, _)) => s,
        None => filename,
    };
    if stem.is_empty()
        || !stem.bytes().all(|b| b.is_ascii_alphabetic())
        || !stem.bytes().any(|b| b == b'v' || b == b'V')
    {
        return None;
    }
    let count = stem
        .bytes()
        .filter(|b| *b != b'v' && *b != b'V')
        .count();
    (count > 0).then_some(count)
}

pub fn filter_syzygy_files(files: Vec<String>, max_pieces: usize) -> Vec<String> {
    files
        .into_iter()
        .filter(|f| syzygy_piece_count(f).is_some_and(|n| n <= max_pieces))
        .collect()
}

pub async fn install_syzygy(
    target_dir: &Path,
    include_5_piece: bool,
    force: bool,
) -> Result<(PathBuf, usize)> {
    std::fs::create_dir_all(target_dir)?;
    let max_pieces = if include_5_piece { 5 } else { 4 };

    let client = reqwest::Client::builder()
        .user_agent("cratemate-setup/0.1")
        .build()?;

    let mut all_targets: Vec<(String, String)> = Vec::new();
    for (base_url, ext) in [(SYZYGY_WDL_URL, "rtbw"), (SYZYGY_DTZ_URL, "rtbz")] {
        info!(url = base_url, ext, max_pieces, "fetching Syzygy directory listing...");
        let html = client
            .get(base_url)
            .send()
            .await?
            .error_for_status()?
            .text()
            .await?;
        let files = filter_syzygy_files(parse_syzygy_listing(&html, ext), max_pieces);
        for file in files {
            all_targets.push((format!("{base_url}{file}"), file));
        }
    }

    let total_files = all_targets.len();
    if total_files == 0 {
        return Err(anyhow!(
            "no Syzygy tablebase files matched max_pieces={max_pieces} from Lichess listing"
        ));
    }

    let to_download: Vec<(String, String)> = all_targets
        .into_iter()
        .filter(|(_, fname)| {
            if force {
                return true;
            }
            let dest = target_dir.join(fname);
            !std::fs::metadata(&dest)
                .map(|m| m.is_file() && m.len() > 0)
                .unwrap_or(false)
        })
        .collect();

    let missing_count = to_download.len();
    info!(
        total = total_files,
        to_download = missing_count,
        max_pieces,
        "downloading Syzygy tablebases..."
    );

    let target_dir_owned = target_dir.to_path_buf();
    let results: Vec<Result<()>> = stream::iter(to_download)
        .map(|(url, fname)| {
            let client = client.clone();
            let dest = target_dir_owned.join(&fname);
            async move {
                let bytes = client
                    .get(&url)
                    .send()
                    .await
                    .with_context(|| format!("request failed for {url}"))?
                    .error_for_status()
                    .with_context(|| format!("HTTP error for {url}"))?
                    .bytes()
                    .await
                    .with_context(|| format!("failed reading body for {url}"))?;

                if bytes.is_empty() {
                    return Err(anyhow!("empty Syzygy file downloaded from {url}"));
                }

                write_file_atomic(&dest, &bytes).await?;
                Ok(())
            }
        })
        .buffer_unordered(SYZYGY_DOWNLOAD_CONCURRENCY)
        .collect()
        .await;

    let mut failures = Vec::new();
    let mut downloaded = 0usize;
    for res in results {
        match res {
            Ok(()) => downloaded += 1,
            Err(err) => failures.push(err),
        }
    }

    if !failures.is_empty() {
        return Err(anyhow!(
            "{} of {} Syzygy file downloads failed (first error: {})",
            failures.len(),
            missing_count,
            failures[0]
        ));
    }

    let prober = SyzygyProber::load(&[target_dir.to_path_buf()]).ok_or_else(|| {
        anyhow!(
            "Syzygy tablebases in {} failed verification after download",
            target_dir.display()
        )
    })?;

    info!(
        path = %target_dir.display(),
        downloaded,
        total = total_files,
        max_pieces = prober.max_pieces(),
        "Syzygy tablebases verified"
    );

    Ok((target_dir.to_path_buf(), total_files))
}

pub fn patch_config_assets(
    cfg: &mut BridgeConfig,
    book_path: Option<PathBuf>,
    syzygy_dir: Option<PathBuf>,
) -> bool {
    let mut changed = false;

    let book_empty = cfg
        .book
        .polyglot_path
        .as_ref()
        .map(|p| p.to_string_lossy().trim().is_empty())
        .unwrap_or(true);
    if book_empty {
        if let Some(p) = book_path {
            cfg.book.polyglot_path = Some(p);
            changed = true;
        }
    }

    let syzygy_empty = cfg
        .syzygy
        .paths
        .iter()
        .all(|p| p.to_string_lossy().trim().is_empty());
    if syzygy_empty {
        if let Some(d) = syzygy_dir {
            cfg.syzygy.paths.clear();
            cfg.syzygy.paths.push(d);
            changed = true;
        }
    }

    changed
}

pub fn patch_config_engines(cfg: &mut BridgeConfig, entries: &[EngineEntry]) -> bool {
    let original_count = cfg.engines.len();
    for entry in entries {
        if cfg.find_engine(&entry.id).is_none() {
            cfg.engines.push(entry.clone());
        }
    }
    cfg.engines.len() != original_count
}

fn select_stockfish_asset(assets: &[GithubAsset]) -> Option<&GithubAsset> {
    let want_keywords: &[&str] = if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        &[
            "windows-x86-64-universal.zip",
            "windows-x86-64-avx2.zip",
            "windows-x86-64-sse41-popcnt.zip",
            "windows-x86-64.zip",
        ]
    } else if cfg!(all(target_os = "windows", target_arch = "aarch64")) {
        &["windows-arm64-universal.zip", "windows-arm64.zip"]
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        &[
            "linux-x86-64-universal.tar.gz",
            "ubuntu-x86-64-avx2.tar",
            "ubuntu-x86-64-sse41-popcnt.tar",
            "ubuntu-x86-64.tar",
        ]
    } else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
        &["linux-arm64-universal.tar.gz"]
    } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        &[
            "macos-universal.tar.gz",
            "macos-m1-apple-silicon.tar",
            "macos-apple-silicon.tar",
        ]
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        &[
            "macos-universal.tar.gz",
            "macos-x86-64-avx2.tar",
            "macos-x86-64.tar",
        ]
    } else {
        &[]
    };

    for kw in want_keywords {
        if let Some(found) = assets.iter().find(|a| a.name.to_lowercase().contains(kw)) {
            return Some(found);
        }
    }
    None
}

pub async fn install_stockfish(target_dir: &Path) -> Result<PathBuf> {
    std::fs::create_dir_all(target_dir)?;
    let client = reqwest::Client::builder()
        .user_agent("cratemate-setup/0.1")
        .build()?;

    info!("querying latest official Stockfish release...");
    let release: GithubRelease = client
        .get("https://api.github.com/repos/official-stockfish/Stockfish/releases/latest")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;

    let asset = select_stockfish_asset(&release.assets)
        .ok_or_else(|| anyhow!("no compatible Stockfish asset found in release {}", release.tag_name))?;

    info!(release = %release.tag_name, asset = %asset.name, "downloading Stockfish...");
    let bytes = client
        .get(&asset.browser_download_url)
        .send()
        .await?
        .error_for_status()?
        .bytes()
        .await?;

    let ext = if cfg!(windows) { ".exe" } else { "" };
    let dest = target_dir.join(format!("stockfish{ext}"));

    if asset.name.ends_with(".zip") {
        let mut archive = zip::ZipArchive::new(Cursor::new(bytes))?;
        let mut extracted = false;
        for i in 0..archive.len() {
            let mut file = archive.by_index(i)?;
            let name = file.name().to_lowercase();
            if name.ends_with(".exe") && name.contains("stockfish") {
                let mut out = std::fs::File::create(&dest)?;
                std::io::copy(&mut file, &mut out)?;
                extracted = true;
                break;
            }
        }
        if !extracted {
            return Err(anyhow!("could not locate stockfish binary inside {}", asset.name));
        }
    } else {
        #[cfg(not(windows))]
        {
            let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(Cursor::new(bytes)));
            let mut extracted = false;
            for entry in archive.entries()? {
                let mut entry = entry?;
                let path = entry.path()?.to_path_buf();
                let fname = path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
                    .to_lowercase();
                if fname.starts_with("stockfish") && !fname.contains('.') {
                    entry.unpack(&dest)?;
                    use std::os::unix::fs::PermissionsExt;
                    let mut perms = std::fs::metadata(&dest)?.permissions();
                    perms.set_mode(0o755);
                    std::fs::set_permissions(&dest, perms)?;
                    extracted = true;
                    break;
                }
            }
            if !extracted {
                return Err(anyhow!("could not locate stockfish binary inside {}", asset.name));
            }
        }
        #[cfg(windows)]
        {
            return Err(anyhow!("unexpected non-zip Stockfish archive on Windows: {}", asset.name));
        }
    }

    info!(path = %dest.display(), "Stockfish installed");
    Ok(dest)
}

fn find_make_binary() -> Option<&'static str> {
    let candidates: &[&str] = if cfg!(windows) {
        &["mingw32-make", "make"]
    } else {
        &["make", "gmake"]
    };
    for c in candidates {
        if Command::new(c).arg("--version").output().is_ok() {
            return Some(c);
        }
    }
    None
}

fn find_git_usr_bin() -> Option<PathBuf> {
    if !cfg!(windows) {
        return None;
    }
    let out = Command::new("where").arg("git").output().ok()?;
    let first = String::from_utf8_lossy(&out.stdout)
        .lines()
        .next()?
        .trim()
        .to_string();
    let git_path = Path::new(&first);
    // e.g. ...\Git\cmd\git.exe -> ...\Git\usr\bin
    let usr_bin = git_path.parent()?.parent()?.join("usr").join("bin");
    usr_bin.is_dir().then_some(usr_bin)
}

fn tool_exists(bin: &str) -> bool {
    Command::new(bin).arg("--version").output().is_ok()
}

pub fn build_drawfish(target_dir: &Path) -> Result<PathBuf> {
    if !tool_exists("git") {
        return Err(anyhow!("`git` not found on PATH; install Git to clone nmrugg/Drawfish"));
    }
    if !tool_exists("g++") {
        return Err(anyhow!(
            "`g++` not found on PATH; install MinGW-w64 (Windows) or g++ (Linux/macOS)"
        ));
    }
    let make_bin = find_make_binary().ok_or_else(|| {
        anyhow!("`mingw32-make`/`make` not found on PATH; required to compile nmrugg/Drawfish")
    })?;

    std::fs::create_dir_all(target_dir)?;
    let repo_dir = src_dir().join("drawfish");
    if let Some(parent) = repo_dir.parent() {
        std::fs::create_dir_all(parent)?;
    }

    if !repo_dir.exists() {
        info!("cloning https://github.com/nmrugg/Drawfish...");
        let status = Command::new("git")
            .args([
                "clone",
                "--depth",
                "1",
                "https://github.com/nmrugg/Drawfish.git",
                &repo_dir.to_string_lossy(),
            ])
            .status()
            .context("failed to invoke git clone")?;
        if !status.success() {
            return Err(anyhow!("git clone nmrugg/Drawfish failed with {status}"));
        }
    } else {
        info!(dir = %repo_dir.display(), "Drawfish source already exists; pulling latest");
        let _ = Command::new("git")
            .args(["-C", &repo_dir.to_string_lossy(), "pull", "--ff-only"])
            .status();
    }

    let make_src = repo_dir.join("src");
    let arches = ["x86-64-modern", "x86-64"];
    let mut built = false;
    let git_usr_bin = find_git_usr_bin();
    let base_path = std::env::var_os("PATH").unwrap_or_default();

    for arch in arches {
        info!(arch, make = make_bin, "building Drawfish...");
        let mut cmd = Command::new(make_bin);
        cmd.arg("-C").arg(&make_src).arg("build").arg(format!("ARCH={arch}"));
        if cfg!(windows) {
            cmd.arg("COMP=mingw");
            if let Some(ref usr_bin) = git_usr_bin {
                let mut paths = vec![usr_bin.clone()];
                paths.extend(std::env::split_paths(&base_path));
                if let Ok(joined) = std::env::join_paths(paths) {
                    cmd.env("PATH", joined);
                }
            }
        }
        let status = cmd.status().context("failed to invoke make")?;
        if status.success() {
            built = true;
            break;
        }
    }

    if !built {
        return Err(anyhow!(
            "failed to compile nmrugg/Drawfish (tried x86-64-modern and x86-64)"
        ));
    }

    let ext = if cfg!(windows) { ".exe" } else { "" };
    let built_bin = [
        make_src.join(format!("drawfish{ext}")),
        make_src.join(format!("stockfish{ext}")),
    ]
    .into_iter()
    .find(|p| p.exists())
    .ok_or_else(|| {
        anyhow!(
            "Drawfish build succeeded but expected binary missing in {}",
            make_src.display()
        )
    })?;

    let dest = target_dir.join(format!("drawfish{ext}"));
    std::fs::copy(&built_bin, &dest)?;
    info!(path = %dest.display(), "Drawfish built and installed");
    Ok(dest)
}

fn engine_binary_name(base: &str) -> String {
    let ext = if cfg!(windows) { ".exe" } else { "" };
    format!("{base}{ext}")
}

fn maia3_venv_executable(venv_dir: &Path, name: &str) -> PathBuf {
    let bin_dir = if cfg!(windows) { "Scripts" } else { "bin" };
    venv_dir.join(bin_dir).join(engine_binary_name(name))
}

fn maia3_launchers() -> impl Iterator<Item = PathBuf> {
    MAIA3_MODELS
        .iter()
        .map(|model| maia3_engine_binary(model.trim_start_matches("maia3-")))
}

fn run_maia3_step(command: &mut Command, action: &str) -> Result<()> {
    let status = command.status().with_context(|| action.to_owned())?;
    if !status.success() {
        return Err(anyhow!("{action}: {status}"));
    }
    Ok(())
}

pub fn install_maia3(force: bool) -> Result<Vec<PathBuf>> {
    let venv_dir = maia3_venv_dir();
    let python = maia3_venv_executable(&venv_dir, "python");
    let use_uv = tool_exists("uv");

    if !python.is_file() || force {
        let mut command = if use_uv {
            let mut uv = Command::new("uv");
            uv.args(["venv", "--python", "3.12"]);
            uv
        } else if cfg!(windows) {
            let mut py = Command::new("py");
            py.args(["-3", "-m", "venv"]);
            py
        } else {
            let mut python3 = Command::new("python3");
            python3.args(["-m", "venv"]);
            python3
        };
        if force {
            command.arg("--clear");
        }
        if let Some(parent) = venv_dir.parent() {
            std::fs::create_dir_all(parent)?;
        }
        run_maia3_step(command.arg(&venv_dir), "create Maia-3 virtual environment")?;
    }

    let pip_install = || {
        if use_uv {
            let mut uv = Command::new("uv");
            uv.args(["pip", "install", "--python"]).arg(&python);
            uv
        } else {
            let mut pip = Command::new(&python);
            pip.args(["-m", "pip", "install"]);
            pip
        }
    };

    let cuda_available = Command::new("nvidia-smi")
        .output()
        .is_ok_and(|output| output.status.success());
    let mut torch = pip_install();
    torch.arg("torch");
    if !cuda_available {
        torch.args(["--index-url", "https://download.pytorch.org/whl/cpu"]);
    }
    run_maia3_step(&mut torch, "install PyTorch for Maia-3")?;

    let mut maia3 = pip_install();
    maia3.arg(MAIA3_PACKAGE);
    run_maia3_step(&mut maia3, "install the Maia-3 package")?;

    let mut cache = Command::new(maia3_venv_executable(&venv_dir, "maia3-cache"));
    for model in MAIA3_MODELS {
        cache.args(["--model", *model]);
    }
    if force {
        cache.arg("--force-download");
    }
    run_maia3_step(&mut cache, "cache Maia-3 model weights")?;

    let launchers: Vec<_> = maia3_launchers().collect();
    for launcher in &launchers {
        if !launcher.is_file() {
            return Err(anyhow!("Maia-3 launcher missing at {}", launcher.display()));
        }
    }
    Ok(launchers)
}

fn find_bundled_binary_in(exe_dir: &Path, base: &str) -> Option<PathBuf> {
    let candidate = exe_dir.join(engine_binary_name(base));
    candidate.is_file().then_some(candidate)
}

pub fn find_bundled_drawfish() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let exe_dir = exe.parent()?;
    find_bundled_binary_in(exe_dir, "drawfish")
}

pub fn install_bundled_binary(src: &Path, target_dir: &Path, base: &str) -> Result<PathBuf> {
    std::fs::create_dir_all(target_dir)?;
    let dest = target_dir.join(engine_binary_name(base));
    std::fs::copy(src, &dest).with_context(|| {
        format!(
            "failed to copy bundled {} from {} to {}",
            base,
            src.display(),
            dest.display()
        )
    })?;
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&dest)?.permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&dest, perms)?;
    }
    Ok(dest)
}

pub async fn run_setup(config_path: &Path, opts: SetupOptions) -> Result<()> {
    let dir = engines_dir();
    std::fs::create_dir_all(&dir)?;

    let stockfish_dest = dir.join(engine_binary_name("stockfish"));
    if !opts.skip_stockfish {
        if opts.if_missing && !opts.force && stockfish_dest.is_file() {
            println!("[skip] Stockfish already installed at {}", stockfish_dest.display());
        } else {
            match install_stockfish(&dir).await {
                Ok(p) => println!("[ok] Stockfish installed at {}", p.display()),
                Err(err) => println!("[warn] Stockfish install failed: {err}"),
            }
        }
    }

    let drawfish_dest = dir.join(engine_binary_name("drawfish"));
    if !opts.skip_drawfish {
        if opts.if_missing && !opts.force && drawfish_dest.is_file() {
            println!("[skip] Drawfish already installed at {}", drawfish_dest.display());
        } else if let Some(bundled) = find_bundled_drawfish() {
            match install_bundled_binary(&bundled, &dir, "drawfish") {
                Ok(p) => println!(
                    "[ok] Installed bundled Drawfish from {} to {}",
                    bundled.display(),
                    p.display()
                ),
                Err(err) => println!("[warn] Failed to install bundled Drawfish: {err}"),
            }
        } else {
            match build_drawfish(&dir) {
                Ok(p) => println!("[ok] Drawfish built at {}", p.display()),
                Err(err) => println!(
                    "[warn] Drawfish skipped (optional): {err}\n       Download an official release zip to get prebuilt Drawfish without a compiler."
                ),
            }
        }
    }

    if !opts.skip_maia3 {
        let venv_dir = maia3_venv_dir();
        if opts.if_missing && !opts.force && maia3_launchers().all(|path| path.is_file()) {
            println!(
                "[skip] Maia-3 launchers already installed in {}",
                venv_dir.display()
            );
        } else {
            match install_maia3(opts.force) {
                Ok(_) => println!("[ok] Maia-3 installed in {}", venv_dir.display()),
                Err(err) => println!("[warn] Maia-3 install failed: {err:#}"),
            }
        }
    }

    let default_book = default_book_path();
    if !opts.skip_book {
        let valid_existing = opts.if_missing
            && !opts.force
            && default_book.is_file()
            && PolyglotBook::open(&default_book)
                .map(|b| b.entry_count() > 0)
                .unwrap_or(false);
        if valid_existing {
            println!(
                "[skip] Polyglot book already installed at {}",
                default_book.display()
            );
        } else {
            match install_default_book(&default_book).await {
                Ok(p) => println!("[ok] Polyglot book installed at {}", p.display()),
                Err(err) => println!("[warn] Polyglot book install failed: {err}"),
            }
        }
    }

    let syzygy_path = syzygy_dir();
    if !opts.skip_syzygy {
        let valid_existing = opts.if_missing
            && !opts.force
            && !opts.syzygy_5
            && SyzygyProber::load(std::slice::from_ref(&syzygy_path))
                .map(|p| p.max_pieces() >= 4)
                .unwrap_or(false);
        if valid_existing {
            println!(
                "[skip] Syzygy tablebases already installed at {}",
                syzygy_path.display()
            );
        } else {
            match install_syzygy(&syzygy_path, opts.syzygy_5, opts.force).await {
                Ok((p, total)) => println!(
                    "[ok] Syzygy tablebases ready at {} ({total} files)",
                    p.display()
                ),
                Err(err) => println!("[warn] Syzygy tablebase install failed: {err}"),
            }
        }
    }

    let available_book = default_book.is_file().then_some(default_book);
    let available_syzygy =
        SyzygyProber::load(std::slice::from_ref(&syzygy_path)).map(|_| syzygy_path);

    if !config_path.exists() || opts.force {
        let mut cfg = BridgeConfig::default();
        patch_config_assets(&mut cfg, available_book, available_syzygy);
        cfg.save(config_path)?;
        println!("[ok] Wrote default config to {}", config_path.display());
    } else {
        let mut cfg = BridgeConfig::load(config_path)?;
        let assets_changed = patch_config_assets(&mut cfg, available_book, available_syzygy);
        let engines_changed = (!opts.skip_maia3 || maia3_launchers().any(|path| path.is_file()))
            && patch_config_engines(&mut cfg, &default_maia3_engines());
        if assets_changed || engines_changed {
            cfg.save(config_path)?;
            println!("[ok] Updated config at {}", config_path.display());
        } else {
            println!(
                "[skip] Config already exists at {} (pass --force to overwrite)",
                config_path.display()
            );
        }
    }

    Ok(())
}

pub async fn run_doctor(config_path: &Path) -> Result<()> {
    println!("Cratemate Doctor");
    println!("================");

    for tool in ["git", "g++"] {
        if tool_exists(tool) {
            println!("[ok]   {tool} found on PATH");
        } else {
            println!("[miss] {tool} not found on PATH (needed for building Drawfish)");
        }
    }
    match find_make_binary() {
        Some(m) => println!("[ok]   make tool found: {m}"),
        None => println!("[miss] mingw32-make / make not found on PATH"),
    }

    if tool_exists("uv") {
        println!("[ok]   uv found on PATH (optional for Maia-3 setup)");
    } else {
        println!("[info] uv not found on PATH (optional for Maia-3 setup)");
    }
    let venv_dir = maia3_venv_dir();
    if maia3_venv_executable(&venv_dir, "python").is_file() {
        println!("[ok]   Maia-3 virtual environment: {}", venv_dir.display());
    } else {
        println!(
            "[miss] Maia-3 virtual environment Python missing at {}",
            venv_dir.display()
        );
    }

    let actual_cfg_path = if config_path.exists() {
        config_path.to_path_buf()
    } else {
        default_config_path()
    };

    if actual_cfg_path.exists() {
        println!("[ok]   config: {}", actual_cfg_path.display());
    } else {
        println!(
            "[warn] config missing at {} (run `cratemate setup`)",
            actual_cfg_path.display()
        );
    }

    let cfg = BridgeConfig::load_or_default(&actual_cfg_path)?;

    if let Some(ref book) = cfg.book.polyglot_path {
        if book.exists() {
            match PolyglotBook::open(book) {
                Ok(loaded) => println!(
                    "[ok]   Polyglot book: {} ({} entries)",
                    book.display(),
                    loaded.entry_count()
                ),
                Err(err) => println!(
                    "[warn] Polyglot book unreadable: {} ({err}) (run 'cratemate setup --if-missing')",
                    book.display()
                ),
            }
        } else {
            println!(
                "[warn] Polyglot book missing: {} (run 'cratemate setup --if-missing')",
                book.display()
            );
        }
    } else {
        println!("[info] Polyglot book: not configured (run 'cratemate setup --if-missing')");
    }

    if cfg.syzygy.paths.is_empty() {
        println!("[info] Syzygy tablebases: not configured (run 'cratemate setup --if-missing')");
    } else {
        for p in &cfg.syzygy.paths {
            if p.is_dir() {
                println!("[ok]   Syzygy dir: {}", p.display());
            } else {
                println!(
                    "[warn] Syzygy dir missing: {} (run 'cratemate setup --if-missing')",
                    p.display()
                );
            }
        }
        match SyzygyProber::load(&cfg.syzygy.paths) {
            Some(prober) => println!(
                "[ok]   Syzygy tablebases: loaded (up to {} pieces)",
                prober.max_pieces()
            ),
            None => println!(
                "[warn] Syzygy tablebases: no valid tables loaded (run 'cratemate setup --if-missing')"
            ),
        }
    }

    println!("\nEngines:");
    for eng in &cfg.engines {
        if !eng.path.exists() {
            println!(
                "[miss] {} ({}) -> {}",
                eng.id,
                eng.name,
                eng.path.display()
            );
            continue;
        }
        match probe_engine(&eng.path).await {
            Ok(id_name) => {
                println!("[ok]   {} -> UCI OK ({})", eng.id, id_name);
            }
            Err(err) => {
                println!("[fail] {} -> {err}", eng.id);
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_and_installs_bundled_drawfish_binary() {
        let src_dir = tempfile::tempdir().unwrap();
        let target_dir = tempfile::tempdir().unwrap();
        assert!(find_bundled_binary_in(src_dir.path(), "drawfish").is_none());

        let expected_name = engine_binary_name("drawfish");
        let bundled = src_dir.path().join(&expected_name);
        std::fs::write(&bundled, b"fake-drawfish-binary").unwrap();

        let found = find_bundled_binary_in(src_dir.path(), "drawfish").unwrap();
        assert_eq!(found, bundled);

        let dest = install_bundled_binary(&found, target_dir.path(), "drawfish").unwrap();
        assert_eq!(dest, target_dir.path().join(expected_name));
        assert_eq!(std::fs::read(&dest).unwrap(), b"fake-drawfish-binary");
    }

    #[test]
    fn ignores_directory_named_like_bundled_binary() {
        let src_dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(src_dir.path().join(engine_binary_name("drawfish"))).unwrap();
        assert!(find_bundled_binary_in(src_dir.path(), "drawfish").is_none());
    }

    #[test]
    fn parses_counts_and_filters_syzygy_listings() {
        let html = r#"
<html><body>
<a href="../">../</a>
<a href="KPvK.rtbw">KPvK.rtbw</a>
<a href="KBNvK.rtbw">KBNvK.rtbw</a>
<a href="KBNvK.rtbw">KBNvK.rtbw</a>
<a href="KQvKR.rtbw">KQvKR.rtbw</a>
<a href="KQPvKR.rtbw">KQPvKR.rtbw</a>
<a href="KQPvKR.rtbz">KQPvKR.rtbz</a>
<a href="not-a-table.rtbw">not-a-table.rtbw</a>
<a href="README.txt">README.txt</a>
<a data-href="KRvK.rtbw">ignored</a>
</body></html>
"#;

        let wdl_files = parse_syzygy_listing(html, "rtbw");
        assert_eq!(
            wdl_files,
            vec!["KPvK.rtbw", "KBNvK.rtbw", "KQvKR.rtbw", "KQPvKR.rtbw"]
        );

        let dtz_files = parse_syzygy_listing(html, "rtbz");
        assert_eq!(dtz_files, vec!["KQPvKR.rtbz"]);

        assert_eq!(syzygy_piece_count("KPvK.rtbw"), Some(3));
        assert_eq!(syzygy_piece_count("KBNvK.rtbw"), Some(4));
        assert_eq!(syzygy_piece_count("KQvKR.rtbw"), Some(4));
        assert_eq!(syzygy_piece_count("KQPvKR.rtbz"), Some(5));
        assert_eq!(syzygy_piece_count("README.txt"), None);
        assert_eq!(syzygy_piece_count("not-a-table.rtbw"), None);

        let four_piece = filter_syzygy_files(wdl_files.clone(), 4);
        assert_eq!(four_piece, vec!["KPvK.rtbw", "KBNvK.rtbw", "KQvKR.rtbw"]);

        let five_piece = filter_syzygy_files(wdl_files, 5);
        assert_eq!(
            five_piece,
            vec!["KPvK.rtbw", "KBNvK.rtbw", "KQvKR.rtbw", "KQPvKR.rtbw"]
        );
    }

    #[test]
    fn patches_config_engines_without_clobbering_existing_entries() {
        let mut cfg = BridgeConfig::default();
        cfg.engines.truncate(3);
        let existing_maia3 = &mut cfg.engines[2];
        existing_maia3.path = PathBuf::from("custom-maia3");
        existing_maia3
            .uci_options
            .insert("Elo".into(), "1500".into());
        cfg.engines.push(EngineEntry {
            id: "custom".into(),
            name: "Custom Engine".into(),
            path: PathBuf::from("custom-engine"),
            threads: 4,
            hash_mb: 512,
            uci_options: Default::default(),
        });
        let existing: Vec<_> = cfg
            .engines
            .iter()
            .map(|engine| toml::to_string(engine).unwrap())
            .collect();
        let maia3_entries = default_maia3_engines();

        assert!(patch_config_engines(&mut cfg, &maia3_entries));
        assert_eq!(cfg.engines.len(), 6);
        for (entry, original) in cfg.engines.iter().zip(existing) {
            assert_eq!(toml::to_string(entry).unwrap(), original);
        }
        assert_eq!(cfg.engines[4].id, "maia3-23m");
        assert_eq!(cfg.engines[5].id, "maia3-79m");
        assert!(!patch_config_engines(&mut cfg, &maia3_entries));
    }

    #[test]
    fn patches_config_assets_without_clobbering_existing_values() {
        let mut cfg = BridgeConfig::default();
        cfg.engines.push(crate::config::EngineEntry {
            id: "custom".into(),
            name: "Custom Engine".into(),
            path: PathBuf::from("/opt/custom-engine"),
            threads: 4,
            hash_mb: 512,
            uci_options: Default::default(),
        });

        let book = PathBuf::from("/home/user/.cratemate/books/default.bin");
        let syz = PathBuf::from("/home/user/.cratemate/syzygy");

        // Fills empty book and syzygy paths.
        assert!(patch_config_assets(&mut cfg, Some(book.clone()), Some(syz.clone())));
        assert_eq!(cfg.book.polyglot_path.as_ref(), Some(&book));
        assert_eq!(cfg.syzygy.paths, vec![syz.clone()]);
        assert!(cfg.find_engine("custom").is_some());

        // Returns false when nothing changes and preserves existing paths & engines.
        let other_book = PathBuf::from("/other/book.bin");
        let other_syz = PathBuf::from("/other/syzygy");
        assert!(!patch_config_assets(&mut cfg, Some(other_book), Some(other_syz)));
        assert_eq!(cfg.book.polyglot_path.as_ref(), Some(&book));
        assert_eq!(cfg.syzygy.paths, vec![syz]);
        assert!(cfg.find_engine("custom").is_some());

        // Returns false when passing None on an already-empty config.
        let mut empty_cfg = BridgeConfig::default();
        assert!(!patch_config_assets(&mut empty_cfg, None, None));
        assert!(empty_cfg.book.polyglot_path.is_none());
        assert!(empty_cfg.syzygy.paths.is_empty());
    }
}
