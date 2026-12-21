//! 自動音量：只在有人講話時慢慢調增益，最後過一道限幅，不會爆音也不會把安靜時的底噪拉大。

use super::denoise::HOP;

const TARGET_DB: f32 = -20.0;
const SPEECH_DB: f32 = -48.0;
const MIN_GAIN_DB: f32 = -12.0;
const MAX_GAIN_DB: f32 = 20.0;
/// 每格（10 ms）最多變多少 dB；往下快、往上慢
const UP_STEP_DB: f32 = 0.04;
const DOWN_STEP_DB: f32 = 0.12;
const CEILING: f32 = 0.89;
const RELEASE: f32 = 0.0004;

pub struct Leveler {
    loudness_db: f32,
    gain_db: f32,
    limiter: f32,
}

pub fn rms_db(samples: &[f32]) -> f32 {
    let power = samples.iter().map(|s| s * s).sum::<f32>() / samples.len().max(1) as f32;
    10.0 * power.max(1e-10).log10()
}

impl Default for Leveler {
    fn default() -> Self {
        Self { loudness_db: TARGET_DB, gain_db: 0.0, limiter: 1.0 }
    }
}

impl Leveler {
    pub fn process(&mut self, hop: &mut [f32; HOP], auto: bool) {
        let level = rms_db(hop);
        let wanted = if !auto {
            0.0
        } else {
            if level > SPEECH_DB {
                let speed = if level > self.loudness_db { 0.03 } else { 0.004 };
                self.loudness_db += (level - self.loudness_db) * speed;
                (TARGET_DB - self.loudness_db).clamp(MIN_GAIN_DB, MAX_GAIN_DB)
            } else {
                self.gain_db
            }
        };
        let from = 10f32.powf(self.gain_db / 20.0);
        self.gain_db += (wanted - self.gain_db).clamp(-DOWN_STEP_DB, UP_STEP_DB);
        let to = 10f32.powf(self.gain_db / 20.0);
        for (i, sample) in hop.iter_mut().enumerate() {
            let loud = *sample * (from + (to - from) * i as f32 / HOP as f32);
            let needed = if loud.abs() > CEILING { CEILING / loud.abs() } else { 1.0 };
            self.limiter = if needed < self.limiter { needed } else { self.limiter + (1.0 - self.limiter) * RELEASE };
            *sample = loud * self.limiter.min(needed);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(amplitude: f32, hops: usize) -> Vec<f32> {
        let mut leveler = Leveler::default();
        let mut last = [0.0; HOP];
        for h in 0..hops {
            last = std::array::from_fn(|i| ((h * HOP + i) as f32 * 0.05).sin() * amplitude);
            leveler.process(&mut last, true);
            assert!(last.iter().all(|s| s.abs() <= CEILING + 1e-4));
        }
        last.to_vec()
    }

    #[test]
    fn quiet_and_loud_speech_reach_target_without_clipping() {
        assert!((rms_db(&run(0.02, 3000)) - TARGET_DB).abs() < 1.5);
        assert!((rms_db(&run(0.3, 3000)) - TARGET_DB).abs() < 1.5);
        run(1.5, 300); // 爆音也不能超過上限
    }

    #[test]
    fn background_is_not_boosted() {
        assert!(rms_db(&run(0.002, 2000)) < SPEECH_DB);
    }
}
