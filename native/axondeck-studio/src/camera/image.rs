//! CPU 影像運算：裁切縮放、轉 NV12。全部是 BGRX（每像素 4 位元組）。

#[derive(Clone, Default)]
pub struct Image {
    pub width: usize,
    pub height: usize,
    pub data: Vec<[u8; 4]>,
}

/// 來源座標系的裁切框（像素，可以是小數）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Crop {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

impl Image {
    pub fn new(width: usize, height: usize) -> Self {
        Self { width, height, data: vec![[0; 4]; width * height] }
    }

    pub fn resize(&mut self, width: usize, height: usize) {
        (self.width, self.height) = (width, height);
        self.data.resize(width * height, [0; 4]);
    }

    /// 比例跟輸出一樣、置中、盡量大的裁切框。
    pub fn cover(&self, width: usize, height: usize) -> Crop {
        let scale = (self.width as f32 / width as f32).min(self.height as f32 / height as f32);
        let (w, h) = (width as f32 * scale, height as f32 * scale);
        Crop { x: (self.width as f32 - w) / 2.0, y: (self.height as f32 - h) / 2.0, width: w, height: h }
    }

    /// 裁切＋雙線性縮放到 `out` 的大小。先把上下兩列混成一列（編譯器會向量化），再左右混。
    pub fn crop_into(&self, crop: Crop, mirror: bool, out: &mut Image) {
        let columns: Vec<(u32, u32)> = (0..out.width)
            .map(|x| {
                let x = if mirror { out.width - 1 - x } else { x };
                weight(crop.x, crop.width, x, out.width, self.width)
            })
            .collect();
        let ends = [columns[0].0 as usize, columns[out.width - 1].0 as usize];
        let (first, last) = (ends[0].min(ends[1]), ends[0].max(ends[1]) + 2);
        let mut mixed = vec![[0u16; 4]; last - first];
        for (y, row) in out.data.chunks_exact_mut(out.width).enumerate() {
            let (top, fy) = weight(crop.y, crop.height, y, out.height, self.height);
            let (top, fy) = (top as usize * self.width, fy as u16);
            let upper = self.data[top + first..top + last].as_flattened();
            let lower = self.data[top + self.width + first..top + self.width + last].as_flattened();
            for ((m, &a), &b) in mixed.as_flattened_mut().iter_mut().zip(upper).zip(lower) {
                *m = a as u16 * (256 - fy) + b as u16 * fy;
            }
            for (pixel, &(left, fx)) in row.iter_mut().zip(&columns) {
                let left = left as usize - first;
                let (a, b) = (mixed[left], mixed[left + 1]);
                *pixel = std::array::from_fn(|i| ((a[i] as u32 * (256 - fx) + b[i] as u32 * fx + 32768) >> 16) as u8);
            }
        }
    }

    /// 整數倍平均縮小（給偵測與預覽用，比雙線性不會閃）。
    pub fn shrink(&self, factor: usize) -> Image {
        let mut out = Image::new(self.width / factor, self.height / factor);
        let area = (factor * factor) as u32;
        for (y, row) in out.data.chunks_exact_mut(out.width).enumerate() {
            for (x, pixel) in row.iter_mut().enumerate() {
                let mut sum = [0u32; 3];
                for line in 0..factor {
                    let start = (y * factor + line) * self.width + x * factor;
                    for p in &self.data[start..start + factor] {
                        sum = std::array::from_fn(|i| sum[i] + p[i] as u32);
                    }
                }
                *pixel = [(sum[0] / area) as u8, (sum[1] / area) as u8, (sum[2] / area) as u8, 255];
            }
        }
        out
    }
}

/// 輸出第 `index` 格對到來源哪兩格之間：（左邊那格, 0–256 的比重）。
fn weight(start: f32, span: f32, index: usize, count: usize, limit: usize) -> (u32, u32) {
    let at = (start + (index as f32 + 0.5) * span / count as f32 - 0.5).clamp(0.0, limit as f32 - 1.001);
    let cell = (at as u32).min(limit as u32 - 2);
    (cell, ((at - cell as f32) * 256.0) as u32)
}

/// BT.709 限幅範圍的 NV12（跟虛擬鏡頭宣告的格式一致）。
pub fn to_nv12(image: &Image, out: &mut [u8]) {
    let (width, height) = (image.width, image.height);
    let (luma, chroma) = out.split_at_mut(width * height);
    for (row, line) in image.data.chunks_exact(width).zip(luma.chunks_exact_mut(width)) {
        for (p, y) in row.iter().zip(line) {
            let [b, g, r, _] = p.map(|v| v as i32);
            *y = ((r * 11966 + g * 40254 + b * 4064 + (16 << 16) + 32768) >> 16) as u8;
        }
    }
    for (y, line) in chroma.chunks_exact_mut(width).take(height / 2).enumerate() {
        let (upper, lower) = image.data[y * 2 * width..(y * 2 + 2) * width].split_at(width);
        for ((uv, a), c) in line.chunks_exact_mut(2).zip(upper.chunks_exact(2)).zip(lower.chunks_exact(2)) {
            let [b, g, r]: [i32; 3] = std::array::from_fn(|i| a[0][i] as i32 + a[1][i] as i32 + c[0][i] as i32 + c[1][i] as i32);
            uv[0] = ((r * -6596 + g * -22189 + b * 28784 + (128 << 18) + 131072) >> 18) as u8;
            uv[1] = ((r * 28784 + g * -26145 + b * -2639 + (128 << 18) + 131072) >> 18) as u8;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crop_at_same_size_is_identity_and_mirror_flips() {
        let source = Image { width: 4, height: 2, data: (0..8).map(|i| [i * 10, 0, 255 - i, 0]).collect() };
        let mut out = Image::new(4, 2);
        source.crop_into(source.cover(4, 2), false, &mut out);
        assert_eq!(out.data[..3], source.data[..3]);
        source.crop_into(source.cover(4, 2), true, &mut out);
        assert_eq!(out.data[1], source.data[2]);
    }

    #[test]
    fn nv12_known_colours() {
        let mut out = vec![0; 6];
        for (bgr, want) in [([255, 255, 255, 0], [235, 128, 128]), ([0, 0, 0, 0], [16, 128, 128]), ([0, 0, 255, 0], [63, 102, 240])] {
            to_nv12(&Image { width: 2, height: 2, data: vec![bgr; 4] }, &mut out);
            assert!([out[0], out[4], out[5]].iter().zip(want).all(|(a, b)| a.abs_diff(b) <= 1), "{out:?}");
        }
    }
}
