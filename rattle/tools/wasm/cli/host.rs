// Copyright 2026 Anthropic PBC
// SPDX-License-Identifier: Apache-2.0

use std::fs::{self, DirBuilder, File, OpenOptions};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{self, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, FileExt, MetadataExt, OpenOptionsExt};
use std::path::PathBuf;
use std::process::{self, Command, Stdio};

fn cache() -> io::Result<File> {
    let dir = std::env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| std::env::home_dir().map(|home| home.join(".cache")))
        .ok_or(io::ErrorKind::NotFound)?
        .join("rattle_wasm");
    DirBuilder::new().recursive(true).mode(0o700).create(&dir)?;
    let meta = dir.symlink_metadata()?;
    if !meta.is_dir() || meta.uid() != fs::metadata("/proc/self")?.uid() || meta.mode() & 0o077 != 0
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let handle = File::open(dir)?;
    let opened = handle.metadata()?;
    if opened.dev() != meta.dev() || opened.ino() != meta.ino() {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(handle)
}

fn digest(bytes: &[u8]) -> u64 {
    let mut hash = DefaultHasher::new();
    bytes.hash(&mut hash);
    hash.finish()
}

fn executable(module: &[u8], index: usize, image: &[u8]) -> io::Result<Option<File>> {
    let handle = cache()?;
    let dir = PathBuf::from(format!("/proc/self/fd/{}", handle.as_raw_fd()));
    let runner = fs::metadata("/proc/self/exe")?;
    let mut key = module.to_vec();
    for n in [
        index as u64,
        runner.dev(),
        runner.ino(),
        runner.ctime() as u64,
        runner.ctime_nsec() as u64,
        module.len() as u64,
    ] {
        key.extend_from_slice(&n.to_le_bytes());
    }
    let path = dir.join(format!("{:02x}", digest(&key) % 64));
    if !image.is_empty() {
        let temp = dir.join(format!(".{}", process::id()));
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o500)
            .open(&temp)?;
        let publish = || {
            file.write_all(image)?;
            file.write_all(&digest(image).to_le_bytes())?;
            file.write_all(&key)?;
            drop(file);
            fs::rename(&temp, &path)
        };
        if let Err(err) = publish() {
            let _ = fs::remove_file(temp);
            return Err(err);
        }
    }
    let meta = match path.symlink_metadata() {
        Ok(meta) => meta,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    if !meta.is_file() || meta.mode() & 0o7777 != 0o500 || meta.uid() != handle.metadata()?.uid() {
        return Ok(None);
    }
    let file = File::open(path)?;
    let opened = file.metadata()?;
    if opened.dev() != meta.dev() || opened.ino() != meta.ino() {
        return Ok(None);
    }
    let Some(size) = opened.len().checked_sub(key.len() as u64 + 8) else {
        return Ok(None);
    };
    let mut actual = vec![0; key.len()];
    file.read_exact_at(&mut actual, size + 8)?;
    if actual != key {
        return Ok(None);
    }
    let mut checksum = [0; 8];
    file.read_exact_at(&mut checksum, size)?;
    let mut code = vec![0; size as usize];
    file.read_exact_at(&mut code, 0)?;
    Ok((digest(&code) == u64::from_le_bytes(checksum)).then_some(file))
}

fn run(file: &File, inputs: &[u8], output: &mut [u8]) -> io::Result<()> {
    let mut child = Command::new(format!("/proc/self/fd/{}", file.as_raw_fd()))
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let sent = child.stdin.take().unwrap().write_all(inputs);
    let result = child.wait_with_output()?;
    sent?;
    if !result.status.success() || result.stdout.len() != output.len() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    output.copy_from_slice(&result.stdout);
    Ok(())
}

pub fn execute(module: &[u8], index: usize, image: &[u8], inputs: &[u8], output: &mut [u8]) -> i32 {
    match executable(module, index, image) {
        Ok(Some(file)) if run(&file, inputs, output).is_ok() => 0,
        Ok(None) if image.is_empty() => 1,
        _ => 2,
    }
}
