//! 把人跟新背景合在一起。
//!
//! 模糊背景只拿「不是人」的像素去模糊（人的顏色不會暈出一圈光暈），
//! 髮絲邊緣先扣掉原本背景的顏色再疊上去（換背景時不會有一圈舊房間的色邊）。

use super::image::Image;

/// 背景估計在 1/4 解析度做：模糊看不出差別，運算量只剩 1/16
const STEP: usize = 4;

pub enum Backdrop<'a> {
    /// 模糊半徑（1/4 解析度的像素）
    Blur(usize),
    Picture(&'a Image),
    Color([u8; 3]),
}

#[derive(Default)]
pub struct Composer {
    sums: Vec<[f32; 4]>,
    scratch: Vec<[f32; 4]>,
    wide: Vec<[f32; 4]>,
    tight: Vec<[f32; 4]>,
}

impl Composer {
    /// `alpha` 是跟 `frame` 一樣大的人像遮罩（0–255）。
    pub fn apply(&mut self, frame: &mut Image, alpha: &[u8], backdrop: &Backdrop) {
        let (cols, rows) = (frame.width / STEP, frame.height / STEP);
        self.collect(frame, alpha, cols, rows);
        // 原背景在髮絲附近的顏色：輕輕模糊一次就夠
        box_blur(&mut self.sums, &mut self.scratch, cols, rows, 3);
        normalize(&self.sums, &mut self.tight);
        if let Backdrop::Blur(radius) = backdrop {
            for _ in 0..2 {
                box_blur(&mut self.sums, &mut self.scratch, cols, rows, (*radius).max(1));
            }
            normalize(&self.sums, &mut self.wide);
        }
        let mut tight_row = vec![[0.0; 4]; frame.width];
        let mut new_row = vec![[0.0; 4]; frame.width];
        for (y, (line, mask)) in frame.data.chunks_exact_mut(frame.width).zip(alpha.chunks_exact(frame.width)).enumerate() {
            if mask.iter().all(|&a| a >= 253) {
                continue;
            }
            match backdrop {
                Backdrop::Blur(_) => upsample_row(&self.wide, cols, rows, y, &mut new_row),
                Backdrop::Color([r, g, b]) => new_row.fill([*b as f32, *g as f32, *r as f32, 255.0]),
                Backdrop::Picture(picture) => {
                    let start = y * picture.width;
                    for (out, p) in new_row.iter_mut().zip(&picture.data[start..start + picture.width]) {
                        *out = p.map(|v| v as f32);
                    }
                }
            }
            if mask.iter().any(|&a| a > 2 && a < 253) {
                upsample_row(&self.tight, cols, rows, y, &mut tight_row);
            }
            for (((pixel, &a), new), old) in line.iter_mut().zip(mask).zip(&new_row).zip(&tight_row) {
                *pixel = blend(*pixel, a, new, old);
            }
        }
    }

    fn collect(&mut self, frame: &Image, alpha: &[u8], cols: usize, rows: usize) {
        self.sums.resize(cols * rows, [0.0; 4]);
        for (cy, out_row) in self.sums.chunks_exact_mut(cols).enumerate() {
            for (cx, out) in out_row.iter_mut().enumerate() {
                let mut sum = [0u32; 4];
                // 每格取兩列就夠代表，省一半
                for line in [0, 2] {
                    let start = (cy * STEP + line) * frame.width + cx * STEP;
                    for (p, &a) in frame.data[start..start + STEP].iter().zip(&alpha[start..start + STEP]) {
                        let weight = 255 - a as u32;
                        sum = [sum[0] + p[0] as u32 * weight, sum[1] + p[1] as u32 * weight, sum[2] + p[2] as u32 * weight, sum[3] + weight];
                    }
                }
                *out = sum.map(|v| v as f32);
            }
        }
    }
}

fn blend(pixel: [u8; 4], alpha: u8, new: &[f32; 4], old: &[f32; 4]) -> [u8; 4] {
    if alpha >= 253 {
        return pixel;
    }
    if alpha <= 2 {
        return new.map(to_byte);
    }
    let a = alpha as f32 / 255.0;
    std::array::from_fn(|i| {
        let person = ((pixel[i] as f32 - (1.0 - a) * old[i]) / a).clamp(0.0, 255.0);
        to_byte(a * person + (1.0 - a) * new[i])
    })
}

fn to_byte(value: f32) -> u8 {
    // `as u8` 的飽和檢查擋住向量化；先轉 i32 就會一次算四個
    (value + 0.5) as i32 as u8
}

fn normalize(sums: &[[f32; 4]], out: &mut Vec<[f32; 4]>) {
    out.clear();
    out.extend(sums.iter().map(|s| {
        let scale = 1.0 / s[3].max(1e-3);
        [s[0] * scale, s[1] * scale, s[2] * scale, 255.0]
    }));
}

/// 橫、直各一次滑動平均。權重跟顏色一起模糊，最後相除就是「只看背景」的平均。
/// 每格都留一點點全域平均，整片都是人的地方才不會除以零變黑。
fn box_blur(data: &mut [[f32; 4]], scratch: &mut Vec<[f32; 4]>, cols: usize, rows: usize, radius: usize) {
    scratch.resize(data.len(), [0.0; 4]);
    let total = data.iter().fold([0.0f32; 4], |sum, v| std::array::from_fn(|i| sum[i] + v[i]));
    let floor = total.map(|v| v / data.len() as f32 * 1e-4);
    let norm = 1.0 / (radius * 2 + 1) as f32;
    for (source, target) in data.chunks_exact(cols).zip(scratch.chunks_exact_mut(cols)) {
        slide(cols, radius, |i| source[i], |i, v| target[i] = std::array::from_fn(|c| v[c] * norm + floor[c]));
    }
    // 直向：整列一起加減，比逐欄跳著讀快很多
    let mut sum = vec![[0.0f32; 4]; cols];
    let row = |y: isize| {
        let y = y.clamp(0, rows as isize - 1) as usize;
        y * cols..(y + 1) * cols
    };
    for y in -(radius as isize)..=radius as isize {
        add(&mut sum, &scratch[row(y)], 1.0);
    }
    for y in 0..rows as isize {
        for (out, s) in data[row(y)].iter_mut().zip(&sum) {
            *out = s.map(|v| v * norm);
        }
        add(&mut sum, &scratch[row(y + radius as isize + 1)], 1.0);
        add(&mut sum, &scratch[row(y - radius as isize)], -1.0);
    }
}

fn add(sum: &mut [[f32; 4]], values: &[[f32; 4]], sign: f32) {
    for (s, v) in sum.iter_mut().zip(values) {
        *s = std::array::from_fn(|i| s[i] + v[i] * sign);
    }
}

fn slide(len: usize, radius: usize, get: impl Fn(usize) -> [f32; 4], mut put: impl FnMut(usize, [f32; 4])) {
    let at = |i: isize| get(i.clamp(0, len as isize - 1) as usize);
    let mut sum = (-(radius as isize)..=radius as isize).fold([0.0f32; 4], |s, i| {
        let v = at(i);
        std::array::from_fn(|c| s[c] + v[c])
    });
    for i in 0..len as isize {
        put(i as usize, sum);
        let (enter, leave) = (at(i + radius as isize + 1), at(i - radius as isize));
        sum = std::array::from_fn(|c| sum[c] + enter[c] - leave[c]);
    }
}

/// 放大回原寬度。倍率固定，橫向比重只有四種，照格子一次寫四個像素。
fn upsample_row(small: &[[f32; 4]], cols: usize, rows: usize, y: usize, out: &mut [[f32; 4]]) {
    let fy = ((y as f32 + 0.5) / STEP as f32 - 0.5).clamp(0.0, rows as f32 - 1.0);
    let (top, ty) = (fy as usize, fy.fract());
    let bottom = (top + 1).min(rows - 1);
    let (upper, lower) = (&small[top * cols..(top + 1) * cols], &small[bottom * cols..(bottom + 1) * cols]);
    let at = |x: usize| -> [f32; 4] { std::array::from_fn(|i| upper[x][i] + (lower[x][i] - upper[x][i]) * ty) };
    const HALF: usize = STEP / 2;
    debug_assert_eq!(out.len(), cols * STEP);
    let mut left = at(0);
    out[..HALF].fill(left);
    for (x, cell) in out[HALF..].chunks_mut(STEP).enumerate() {
        let right = at((x + 1).min(cols - 1));
        for (phase, pixel) in cell.iter_mut().enumerate() {
            let tx = (phase as f32 + 0.5) / STEP as f32;
            *pixel = std::array::from_fn(|i| left[i] + (right[i] - left[i]) * tx);
        }
        left = right;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    const SIZE: (usize, usize) = (64, 32);

    fn picture(at: impl Fn(usize) -> [u8; 3]) -> Image {
        Image { width: SIZE.0, height: SIZE.1, data: (0..SIZE.0 * SIZE.1).map(|i| { let [b, g, r] = at(i % SIZE.0); [b, g, r, 0] }).collect() }
    }
    fn near(pixel: [u8; 4], wanted: [f32; 3], off: f32) -> bool {
        pixel.iter().zip(wanted).all(|(got, want)| (f32::from(*got) - want).abs() <= off)
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(48))]
        /// 模糊背景：人一點都不變，背景也不會染到人的顏色
        #[test]
        fn blur_never_mixes_person_and_background(person: [u8; 3], back: [u8; 3], edge in 4usize..60, radius in 1usize..9) {
            let mut frame = picture(|x| if x < edge { person } else { back });
            let before = frame.data.clone();
            let alpha: Vec<u8> = (0..frame.data.len()).map(|i| if i % SIZE.0 < edge { 255 } else { 0 }).collect();
            Composer::default().apply(&mut frame, &alpha, &Backdrop::Blur(radius));
            for (i, pixel) in frame.data.iter().enumerate() {
                let right = if i % SIZE.0 < edge { *pixel == before[i] } else { near(*pixel, back.map(f32::from), 3.0) };
                prop_assert!(right, "{i} {pixel:?}");
            }
        }

        /// 半透明的髮絲換背景：人的顏色留著，舊背景的顏色消失
        #[test]
        fn hair_edges_lose_the_old_background(person: [u8; 3], old: [u8; 3], new: [u8; 3], hair in 8usize..56, clear in 30u8..=225) {
            let part = f32::from(clear) / 255.0;
            let mix = |back: [u8; 3]| std::array::from_fn(|i| f32::from(person[i]) * part + f32::from(back[i]) * (1.0 - part));
            let seen = mix(old).map(|v: f32| v.round() as u8);
            let mut frame = picture(|x| if x == hair { seen } else { old });
            let alpha: Vec<u8> = (0..frame.data.len()).map(|i| if i % SIZE.0 == hair { clear } else { 0 }).collect();
            let [b, g, r] = new;
            Composer::default().apply(&mut frame, &alpha, &Backdrop::Color([r, g, b]));
            for (i, pixel) in frame.data.iter().enumerate() {
                let wanted = if i % SIZE.0 == hair { mix(new) } else { new.map(f32::from) };
                prop_assert!(near(*pixel, wanted, 12.0), "{i} {pixel:?} {wanted:?}");
            }
        }
    }
}
