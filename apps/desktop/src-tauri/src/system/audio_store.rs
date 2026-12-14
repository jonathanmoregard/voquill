use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use tauri::Manager;

use hound::{SampleFormat, WavReader, WavSpec, WavWriter};

use crate::domain::TranscriptionAudioSnapshot;

const AUDIO_DIR_NAME: &str = "transcription-audio";
const AUDIO_TRASH_DIR_NAME: &str = "transcription-audio.cleared";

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

/// The audio directory renamed aside, so it can be put back if the rest of a
/// clear fails, or deleted once the clear has committed.
pub struct StagedAudioRemoval {
    dir: PathBuf,
    trash: PathBuf,
    staged: bool,
}

impl StagedAudioRemoval {
    fn stage(base: &Path) -> io::Result<Self> {
        let dir = base.join(AUDIO_DIR_NAME);
        let trash = base.join(AUDIO_TRASH_DIR_NAME);
        remove_dir_if_present(&trash)?;
        let staged = match fs::rename(&dir, &trash) {
            Ok(()) => true,
            Err(err) if err.kind() == io::ErrorKind::NotFound => false,
            Err(err) => return Err(err),
        };
        Ok(Self { dir, trash, staged })
    }

    pub fn restore(self) -> io::Result<()> {
        if !self.staged {
            return Ok(());
        }
        fs::create_dir_all(&self.dir)?;
        let entries = fs::read_dir(&self.trash)?.collect::<io::Result<Vec<_>>>()?;
        for entry in entries {
            fs::rename(entry.path(), self.dir.join(entry.file_name()))?;
        }
        fs::remove_dir(&self.trash)
    }

    pub fn finish(self) {
        if let Err(err) = remove_dir_if_present(&self.trash) {
            log::warn!("Failed to delete cleared audio, will retry at startup: {err}");
        }
    }
}

pub fn stage_audio_removal(app: &tauri::AppHandle) -> io::Result<StagedAudioRemoval> {
    StagedAudioRemoval::stage(&app_data_dir(app)?)
}

pub fn sweep_cleared_audio(app: &tauri::AppHandle) -> io::Result<()> {
    remove_dir_if_present(&app_data_dir(app)?.join(AUDIO_TRASH_DIR_NAME))
}

fn remove_dir_if_present(dir: &Path) -> io::Result<()> {
    match fs::remove_dir_all(dir) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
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

    fn base_with_clip(name: &str) -> PathBuf {
        let base = std::env::temp_dir().join(format!("voquill-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(base.join(AUDIO_DIR_NAME)).unwrap();
        fs::write(base.join(AUDIO_DIR_NAME).join("clip.wav"), b"RIFF").unwrap();
        base
    }

    #[test]
    fn finished_removal_deletes_every_clip() {
        let base = base_with_clip("finish");

        StagedAudioRemoval::stage(&base).unwrap().finish();

        assert!(!base.join(AUDIO_DIR_NAME).exists());
        assert!(!base.join(AUDIO_TRASH_DIR_NAME).exists());
    }

    #[test]
    fn restored_removal_puts_every_clip_back() {
        let base = base_with_clip("restore");

        let staged = StagedAudioRemoval::stage(&base).unwrap();
        assert!(!base.join(AUDIO_DIR_NAME).exists());
        staged.restore().unwrap();

        assert!(base.join(AUDIO_DIR_NAME).join("clip.wav").exists());
        assert!(!base.join(AUDIO_TRASH_DIR_NAME).exists());
    }

    #[test]
    fn restore_merges_into_a_dir_recreated_during_the_clear() {
        let base = base_with_clip("recreated");

        let staged = StagedAudioRemoval::stage(&base).unwrap();
        fs::create_dir_all(base.join(AUDIO_DIR_NAME)).unwrap();
        fs::write(base.join(AUDIO_DIR_NAME).join("new.wav"), b"RIFF").unwrap();
        staged.restore().unwrap();

        assert!(base.join(AUDIO_DIR_NAME).join("clip.wav").exists());
        assert!(base.join(AUDIO_DIR_NAME).join("new.wav").exists());
        assert!(!base.join(AUDIO_TRASH_DIR_NAME).exists());
    }

    #[test]
    fn staging_replaces_trash_left_by_an_interrupted_clear() {
        let base = base_with_clip("stale");
        fs::create_dir_all(base.join(AUDIO_TRASH_DIR_NAME)).unwrap();
        fs::write(base.join(AUDIO_TRASH_DIR_NAME).join("old.wav"), b"RIFF").unwrap();

        StagedAudioRemoval::stage(&base).unwrap().restore().unwrap();

        assert!(base.join(AUDIO_DIR_NAME).join("clip.wav").exists());
        assert!(!base.join(AUDIO_TRASH_DIR_NAME).exists());
    }

    #[test]
    fn staging_without_an_audio_dir_is_a_no_op() {
        let base = base_with_clip("absent");
        fs::remove_dir_all(base.join(AUDIO_DIR_NAME)).unwrap();

        StagedAudioRemoval::stage(&base).unwrap().restore().unwrap();

        assert!(!base.join(AUDIO_DIR_NAME).exists());
    }
}
