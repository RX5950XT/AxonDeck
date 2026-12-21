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

    /// 左半紅色是人、右半藍色是背景：模糊後背景不能染到紅色，人不能變
    #[test]
    fn blur_does_not_bleed_the_person_into_the_background() {
        let (w, h) = (64, 32);
        let person = |i: usize| i % w < w / 2;
        let mut frame = Image { width: w, height: h, data: (0..w * h).map(|i| if person(i) { [0, 0, 255, 0] } else { [255, 0, 0, 0] }).collect() };
        let alpha: Vec<u8> = (0..w * h).map(|i| if person(i) { 255 } else { 0 }).collect();
        Composer::default().apply(&mut frame, &alpha, &Backdrop::Blur(6));
        for (i, p) in frame.data.iter().enumerate() {
            if person(i) { assert_eq!(p[2], 255) } else { assert!(p[2] <= 1 && p[0] >= 253, "{i} {p:?}") }
        }
    }

    /// 半透明的髮絲：換成綠色背景後，原本的藍背景要消失
    #[test]
    fn hair_edges_lose_the_old_background_colour() {
        let (w, h) = (64, 32);
        let mut frame = Image { width: w, height: h, data: vec![[255, 0, 0, 0]; w * h] };
        let mut alpha = vec![0u8; w * h];
        for y in 0..h {
            (frame.data[y * w + 30], alpha[y * w + 30]) = ([128, 0, 127, 0], 127);
        }
        Composer::default().apply(&mut frame, &alpha, &Backdrop::Color([0, 255, 0]));
        let hair = frame.data[16 * w + 30];
        assert!(hair[0] < 12 && hair[1] > 115 && hair[2] > 115, "{hair:?}");
    }
}
