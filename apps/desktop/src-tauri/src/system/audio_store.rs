use std::collections::HashSet;
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use tauri::Manager;

use hound::{SampleFormat, WavReader, WavSpec, WavWriter};

use crate::domain::TranscriptionAudioSnapshot;

const AUDIO_DIR_NAME: &str = "transcription-audio";

fn map_hound_error(err: hound::Error) -> io::Error {
    io::Error::other(err.to_string())
}

fn sanitize_id(id: &str) -> String {
    let mut sanitized = id
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '-' || *ch == '_')
        .collect::<String>();

    if sanitized.is_empty() {
        sanitized = "transcription".to_string();
    }

    sanitized
}

fn app_data_dir(app: &tauri::AppHandle) -> io::Result<PathBuf> {
    app.path()
        .app_data_dir()
        .map_err(|err| io::Error::other(err.to_string()))
}

pub fn audio_dir(app: &tauri::AppHandle) -> io::Result<PathBuf> {
    let path = app_data_dir(app)?.join(AUDIO_DIR_NAME);
    fs::create_dir_all(&path)?;
    Ok(path)
}

/// Deletes saved clips that no transcription references. Clips written at or
/// after `written_before` are kept: their row may not be inserted yet.
pub fn delete_unreferenced_audio(
    app: &tauri::AppHandle,
    referenced: &HashSet<OsString>,
    written_before: Option<SystemTime>,
) -> io::Result<usize> {
    delete_unreferenced_in(
        &app_data_dir(app)?.join(AUDIO_DIR_NAME),
        referenced,
        written_before,
    )
}

fn delete_unreferenced_in(
    dir: &Path,
    referenced: &HashSet<OsString>,
    written_before: Option<SystemTime>,
) -> io::Result<usize> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(err) => return Err(err),
    };

    let mut deleted = 0;
    for entry in entries {
        let entry = entry?;
        let is_clip = Path::new(&entry.file_name()).extension() == Some("wav".as_ref());
        if !is_clip || referenced.contains(&entry.file_name()) || !entry.file_type()?.is_file() {
            continue;
        }
        if let Some(cutoff) = written_before {
            if entry.metadata()?.modified()? >= cutoff {
                continue;
            }
        }
        match fs::remove_file(entry.path()) {
            Ok(()) => deleted += 1,
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => return Err(err),
        }
    }
    Ok(deleted)
}

pub fn audio_path_for(app: &tauri::AppHandle, transcription_id: &str) -> io::Result<PathBuf> {
    let mut path = audio_dir(app)?;
    path.push(format!("{}.wav", sanitize_id(transcription_id)));
    Ok(path)
}

pub fn save_transcription_audio(
    app: &tauri::AppHandle,
    transcription_id: &str,
    samples: &[f32],
    sample_rate: u32,
) -> io::Result<TranscriptionAudioSnapshot> {
    if samples.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Cannot persist empty audio buffer",
        ));
    }

    if sample_rate == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Audio sample rate must be greater than zero",
        ));
    }

    let path = audio_path_for(app, transcription_id)?;

    let spec = WavSpec {
        channels: 1,
        sample_rate,
        bits_per_sample: 16,
        sample_format: SampleFormat::Int,
    };

    let mut writer = WavWriter::create(&path, spec).map_err(map_hound_error)?;
    for sample in samples {
        let normalized = sample.clamp(-1.0, 1.0);
        let quantized = (normalized * i16::MAX as f32).round() as i16;
        writer.write_sample(quantized).map_err(map_hound_error)?;
    }
    writer.finalize().map_err(map_hound_error)?;

    let duration_ms = ((samples.len() as f64 / sample_rate as f64) * 1_000.0).round() as i64;

    Ok(TranscriptionAudioSnapshot {
        file_path: path.to_string_lossy().to_string(),
        duration_ms,
    })
}

pub fn delete_audio_file(app: &tauri::AppHandle, file_path: &Path) -> io::Result<()> {
    let audio_dir = audio_dir(app)?;

    if !file_path.starts_with(&audio_dir) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Refusing to delete audio outside of managed directory",
        ));
    }

    match fs::remove_file(file_path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

pub fn load_audio_samples(path: &Path) -> io::Result<(Vec<f32>, u32)> {
    let mut reader = WavReader::open(path).map_err(map_hound_error)?;
    let spec = reader.spec();

    if spec.sample_rate == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Audio file missing sample rate",
        ));
    }

    if spec.channels == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Audio file missing channel information",
        ));
    }

    let channels = spec.channels as usize;
    let capacity = reader.duration() as usize / channels.max(1);
    let mut samples = Vec::with_capacity(capacity);

    match spec.sample_format {
        SampleFormat::Float => {
            if channels == 1 {
                for sample in reader.samples::<f32>() {
                    let value = sample.map_err(|err| {
                        io::Error::new(io::ErrorKind::InvalidData, err.to_string())
                    })?;
                    if value.is_finite() {
                        samples.push(value);
                    }
                }
            } else {
                let mut frame = Vec::with_capacity(channels);
                let mut iter = reader.samples::<f32>();

                loop {
                    frame.clear();
                    for _ in 0..channels {
                        match iter.next() {
                            Some(Ok(value)) => frame.push(value),
                            Some(Err(err)) => {
                                return Err(io::Error::new(
                                    io::ErrorKind::InvalidData,
                                    err.to_string(),
                                ));
                            }
                            None => {
                                if frame.is_empty() {
                                    break;
                                } else {
                                    return Err(io::Error::new(
                                        io::ErrorKind::UnexpectedEof,
                                        "Audio frame truncated",
                                    ));
                                }
                            }
                        }
                    }

                    if frame.is_empty() {
                        break;
                    }

                    let mut sum = 0.0f32;
                    let mut count = 0usize;
                    for value in &frame {
                        if value.is_finite() {
                            sum += *value;
                            count += 1;
                        }
                    }

                    if count > 0 {
                        samples.push(sum / count as f32);
                    }
                }
            }
        }
        SampleFormat::Int => {
            if spec.bits_per_sample != 16 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("Unsupported PCM bit depth: {}", spec.bits_per_sample),
                ));
            }

            let scale = i16::MAX as f32;

            if channels == 1 {
                for sample in reader.samples::<i16>() {
                    let value = sample.map_err(|err| {
                        io::Error::new(io::ErrorKind::InvalidData, err.to_string())
                    })? as f32
                        / scale;
                    samples.push(value.clamp(-1.0, 1.0));
                }
            } else {
                let mut frame = Vec::with_capacity(channels);
                let mut iter = reader.samples::<i16>();

                loop {
                    frame.clear();
                    for _ in 0..channels {
                        match iter.next() {
                            Some(Ok(value)) => frame.push(value),
                            Some(Err(err)) => {
                                return Err(io::Error::new(
                                    io::ErrorKind::InvalidData,
                                    err.to_string(),
                                ));
                            }
                            None => {
                                if frame.is_empty() {
                                    break;
                                } else {
                                    return Err(io::Error::new(
                                        io::ErrorKind::UnexpectedEof,
                                        "Audio frame truncated",
                                    ));
                                }
                            }
                        }
                    }

                    if frame.is_empty() {
                        break;
                    }

                    let mut sum = 0.0f32;
                    let mut count = 0usize;

                    for value in &frame {
                        sum += (*value as f32) / scale;
                        count += 1;
                    }

                    if count > 0 {
                        samples.push((sum / count as f32).clamp(-1.0, 1.0));
                    }
                }
            }
        }
    }

    if samples.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Audio file did not contain usable samples",
        ));
    }

    Ok((samples, spec.sample_rate))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn dir_with(name: &str, files: &[&str]) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("voquill-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        for file in files {
            fs::write(dir.join(file), b"RIFF").unwrap();
        }
        dir
    }

    fn names(files: &[&str]) -> HashSet<OsString> {
        files.iter().map(OsString::from).collect()
    }

    #[test]
    fn leaves_files_that_are_not_clips() {
        let dir = dir_with("foreign", &["notes.txt", "photo.jpg"]);

        let deleted = delete_unreferenced_in(&dir, &HashSet::new(), None).unwrap();

        assert_eq!(deleted, 0);
        assert!(dir.join("notes.txt").exists());
        assert!(dir.join("photo.jpg").exists());
    }

    #[test]
    fn deletes_only_clips_no_transcription_references() {
        let dir = dir_with("unreferenced", &["kept.wav", "orphan.wav"]);

        let deleted = delete_unreferenced_in(&dir, &names(&["kept.wav"]), None).unwrap();

        assert_eq!(deleted, 1);
        assert!(dir.join("kept.wav").exists());
        assert!(!dir.join("orphan.wav").exists());
    }

    #[test]
    fn keeps_clips_written_since_the_cutoff() {
        let cutoff = SystemTime::now() - Duration::from_secs(60);
        let dir = dir_with("cutoff", &["saving.wav"]);

        let deleted = delete_unreferenced_in(&dir, &HashSet::new(), Some(cutoff)).unwrap();

        assert_eq!(deleted, 0);
        assert!(dir.join("saving.wav").exists());
    }

    #[test]
    fn a_missing_audio_dir_has_nothing_to_delete() {
        let dir = std::env::temp_dir().join(format!("voquill-missing-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);

        assert_eq!(
            delete_unreferenced_in(&dir, &HashSet::new(), None).unwrap(),
            0
        );
    }
}
