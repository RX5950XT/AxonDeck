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
    use proptest::prelude::*;

    /// 一直講同樣大聲，最後那一格的音量
    fn settle(amplitude: f32) -> f32 {
        let mut leveler = Leveler::default();
        let mut last = [0.0; HOP];
        for h in 0..3_000 {
            last = std::array::from_fn(|i| ((h * HOP + i) as f32 * 0.05).sin() * amplitude);
            leveler.process(&mut last, true);
        }
        rms_db(&last)
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(16))]
        /// 講話小聲大聲最後都一樣大；沒在講話時的底噪不會被拉大
        #[test]
        fn speech_is_levelled_and_noise_is_not(speech in 0.02f32..0.5, noise in 0.0005f32..0.005) {
            let loud = settle(speech);
            prop_assert!((loud - TARGET_DB).abs() < 1.5, "{loud}");
            prop_assert!(settle(noise) <= 20.0 * (noise / 2f32.sqrt()).log10() + 0.1);
        }

        /// 再大聲的爆音也不會超過上限
        #[test]
        fn never_clips(hops in prop::collection::vec((0.0f32..5.0, 0.0f32..3.0), 1..200), auto: bool) {
            let mut leveler = Leveler::default();
            for (amplitude, pitch) in hops {
                let mut hop = std::array::from_fn(|i| (i as f32 * pitch).cos() * amplitude);
                leveler.process(&mut hop, auto);
                prop_assert!(hop.iter().all(|s| s.abs() <= CEILING + 1e-4));
            }
        }
    }
}
