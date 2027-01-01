//! 找手、跟手、21 個關節。
//! 找手慢（兩個模型）、認關節快（一個模型），所以分開跑：跟上的手直接用上一張的關節框住下一張，每張只認關節；
//! 找手在另一條執行緒，沒有手時一秒找 10 次，跟上後隔一陣子才確認一次。
//! 找手用兩個模型：HaGRID 的幾乎不會把臉和脖子當成手，但手指正對鏡頭或太暗時會漏；RTMDet-nano 補漏，
//! 可是低分時什麼都像手，所以它找到的要「關節也像手」才算數。模型都是 Apache-2.0。

use std::path::Path;
use std::sync::Arc;
use std::sync::mpsc::{Receiver, SyncSender, TryRecvError, channel, sync_channel};
use std::time::{Duration, Instant};

use anyhow::{Result, bail};
use ort::session::Session;
use ort::value::TensorRef;

use super::pose::{HAGRID, JOINTS, Joints, OPENMMLAB, POSE_SIDE, Pose, planar, soften};
use crate::camera::image::{Crop, Image};
use crate::camera::lens::Shot;
use crate::runtime::{Device, Runtime};

const DETECT_SIDE: usize = 320;
const JUDGE_WIDTH: usize = 320;
const JUDGE_HEIGHT: usize = 240;
/// 框外多留的倍數。訓練時是 1.25，但暗的時候框常切掉食指，它就會被畫成勾在拳頭裡；留多一點就不會
const PADDING: f32 = 1.6;
/// 關節圍起來的範圍比整隻手小一圈，要留更多
const FOLLOW_PADDING: f32 = 1.8;
/// 手只動一點點時框不動，關節才不會跟著框抖（邊長的比例）
const STILL: f32 = 0.08;
const NEW_HAND: f32 = 0.22;
/// 剛跟丟的手，附近分數低的框也拿來試：指尖朝前或歪掉時分數會掉
const FAINT_HAND: f32 = 0.08;
/// HaGRID 幾乎不把臉或脖子當手，放寬門檻讓暗房、側角與正指鏡頭也能立刻抓到
const SURE_HAND: f32 = 0.35;
/// 21 點的平均可信度要有這麼高才像手；臉、脖子一半以上不到 0.18
const LIKE_HAND: f32 = 0.21;
/// HaGRID 確認過或已經在跟的手放寬一點，避免一張有一張沒
const LIKE_SURE_HAND: f32 = 0.17;
/// 找手的模型太久沒確認時提高標準，但留給暗房正常手足夠餘裕（不再 1.5 秒就誤斷）
const LIKE_FORGOTTEN: f32 = 0.26;
const FORGET_AFTER: Duration = Duration::from_millis(2000);
/// 連續確認這麼多次都空空的（連分數低的框都沒有）＝手走了
const EMPTY_CHECKS: u8 = 3;
/// 還沒看到手時每秒找 15 次（舉手秒抓）；跟上之後每 250ms 確認一次
const SEARCH_EVERY: Duration = Duration::from_millis(66);
const CHECK_EVERY: Duration = Duration::from_millis(250);
/// 晃一下糊掉幾張不算不見：這幾張照原本的方向與快慢去前面等它
const PATIENCE: u8 = 30;
/// 糊掉的頭幾張只看可信度，再久就要樣子也對
const TRUSTING: u8 = 4;
/// 可信度低，但樣子跟剛剛那隻手差不到這麼多（手掌長）就是它：擋在臉前面、握拳時常這樣。
/// 沒有手的地方硬認出來的，樣子沒有一個差在 0.3 以內（試過 225 個位置）
const SAME_SHAPE: f32 = 0.25;
const LIKE_SAME_HAND: f32 = 0.12;
/// 可信度普通，樣子又一下子差這麼多：手伸出畫面一半時會整隻上下顛倒，游標會飛走
const FLIPPED: f32 = 0.7;
const LIKE_CLEAR_HAND: f32 = 0.3;
/// 跟丟時每張多看幾個附近的位置，還有離多遠（框的邊長）
const LOOK_AROUND: usize = 2;
/// 這張已經花了這麼久就不再多看：顯示卡忙的時候，寧可少看幾個位置也不要整個變慢
const LOOK_BUDGET: Duration = Duration::from_millis(18);
const RINGS: [f32; 2] = [0.4, 0.8];
/// 猜的時候一張比一張慢，手停下來才不會衝過頭
const DRIFT_FADE: f32 = 0.85;
/// 關節圍起來的短邊、長邊佔框的多少才像手：擠成一條線或撐滿整個框都是在亂猜（白衣服的邊邊常這樣）
const FLAT: f32 = 0.06;
const FULL: f32 = 0.95;
const MAX_HANDS: usize = 2;
/// 同一隻手可能有好幾個框，有的只框到指尖；最多看這麼多個，留關節最像手的
const MAX_TRIES: usize = 3;
const CPU_THREADS: usize = 4;
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Area {
    pub left: f32,
    pub top: f32,
    pub right: f32,
    pub bottom: f32,
}

impl Area {
    fn around(joints: &Joints) -> Self {
        let none = Self { left: f32::MAX, top: f32::MAX, right: f32::MIN, bottom: f32::MIN };
        joints.iter().fold(none, |a, &[x, y, _]| Self { left: a.left.min(x), top: a.top.min(y), right: a.right.max(x), bottom: a.bottom.max(y) })
    }

    fn size(&self) -> f32 {
        (self.right - self.left) * (self.bottom - self.top)
    }

    fn shared(&self, other: &Area) -> f32 {
        let width = (self.right.min(other.right) - self.left.max(other.left)).max(0.0);
        let height = (self.bottom.min(other.bottom) - self.top.max(other.top)).max(0.0);
        width * height
    }

    fn overlap(&self, other: &Area) -> f32 {
        let shared = self.shared(other);
        shared / (self.size() + other.size() - shared).max(1.0)
    }

    /// 同一隻手的兩個框：其中一個可能只框到半隻
    fn same(&self, other: &Area) -> bool {
        self.shared(other) > 0.5 * self.size().min(other.size())
    }

    fn middle(&self) -> (f32, f32) {
        ((self.left + self.right) / 2.0, (self.top + self.bottom) / 2.0)
    }

    /// 從這個框裡認出來的關節，圍起來的樣子像不像一隻手
    fn hand_shaped(&self, square: Crop, frame: &Image) -> bool {
        let (wide, high) = (self.right - self.left, self.bottom - self.top);
        let (x, y) = self.middle();
        wide.min(high) > FLAT * square.width
            && wide.max(high) < FULL * square.width
            && (0.0..frame.width as f32).contains(&x)
            && (0.0..frame.height as f32).contains(&y)
    }

    fn square(&self, padding: f32) -> Crop {
        // 太小的框放大後全是格子，認不出東西
        let side = ((self.right - self.left).max(self.bottom - self.top) * padding).max(48.0);
        Crop { x: (self.left + self.right - side) / 2.0, y: (self.top + self.bottom - side) / 2.0, width: side, height: side }
    }
}

/// 找手的模型找到的框
#[derive(Clone, Copy, Debug)]
struct Spot {
    area: Area,
    score: f32,
    /// HaGRID 認出來的
    sure: bool,
}

impl Spot {
    fn strong(&self) -> bool {
        self.sure || self.score >= NEW_HAND
    }
}

/// 正在跟的手
#[derive(Clone, Copy, Debug)]
pub struct Hand {
    pub area: Area,
    /// 下一張要看哪一塊
    square: Crop,
    /// 每張移動多少（像素）
    drift: (f32, f32),
    /// 上一次確認時 HaGRID 也說是手
    pub sure: bool,
    /// 上一次確認是什麼時候
    vouched: Instant,
    /// 連續幾次確認都說這裡什麼都沒有
    empty: u8,
    /// 連續幾張不像手；剛找到、還沒認過關節的是 None
    missed: Option<u8>,
    /// 上次請找手的模型確認的那張，認出來的關節
    asked: Option<Joints>,
    /// 找手的模型確認過是手的樣子。沒確認過的不能記，不然手離開後會記成脖子的樣子
    shape: Option<Joints>,
    /// 跟丟後在附近看過幾個位置了
    looked: usize,
}

impl Hand {
    fn new(spot: &Spot) -> Self {
        Self { area: spot.area, square: spot.area.square(PADDING), drift: (0.0, 0.0), sure: spot.sure, vouched: Instant::now(), empty: 0, missed: None, asked: None, shape: None, looked: 0 }
    }

    /// 關節要多像手才算數
    fn bar(&self) -> f32 {
        if self.vouched.elapsed() > FORGET_AFTER {
            return LIKE_FORGOTTEN;
        }
        if self.sure || self.missed.is_some() { LIKE_SURE_HAND } else { LIKE_HAND }
    }

    /// 這組關節是不是這隻手。guess＝框是在附近亂猜的
    fn owns(&self, like: f32, joints: &Joints, guess: bool) -> bool {
        // 找手的模型一直說這裡沒有手、或跟丟一陣子了：只認樣子，手離開後才不會黏在脖子上
        let blind = guess || self.empty >= EMPTY_CHECKS || self.missed.is_some_and(|n| n > TRUSTING);
        let change = self.shape.as_ref().map(|known| unlike(known, joints));
        let flipped = like < LIKE_CLEAR_HAND && change.is_some_and(|change| change > FLIPPED);
        (!blind && !flipped && like >= self.bar()) || (like >= LIKE_SAME_HAND && change.is_some_and(|change| change < SAME_SHAPE))
    }

    /// 跟丟時接下來要看哪裡：最後看到的地方，再從它移動的方向開始繞一圈、再一圈更遠的
    fn around(&mut self) -> Crop {
        let home = self.area.square(FOLLOW_PADDING);
        let step = self.looked % (1 + 8 * RINGS.len());
        self.looked += 1;
        if step == 0 {
            return home;
        }
        let far = RINGS[(step - 1) / 8] * home.width;
        // 0、右邊一格、左邊一格、右邊兩格……先看前方
        let turn = ((step - 1) % 8).div_ceil(2) as f32 * if step % 2 == 0 { 1.0 } else { -1.0 };
        let angle = self.drift.1.atan2(self.drift.0) + turn * std::f32::consts::FRAC_PI_4;
        Crop { x: home.x + far * angle.cos(), y: home.y + far * angle.sin(), ..home }
    }

    fn follow(&mut self, area: Area) {
        let ((x, y), (nx, ny)) = (self.area.middle(), area.middle());
        // 中間斷過的那幾張不知道走了多久，算不出快慢
        self.drift = if self.missed == Some(0) { (nx - x, ny - y) } else { (0.0, 0.0) };
        self.missed = Some(0);
        self.looked = 0;
        self.area = area;
        let (next, now) = (area.square(FOLLOW_PADDING), self.square);
        let middle = |c: &Crop| (c.x + c.width / 2.0, c.y + c.height / 2.0);
        let ((x, y), (nx, ny)) = (middle(&now), middle(&next));
        if (nx - x).hypot(ny - y) > STILL * now.width || !(0.87..1.15).contains(&(next.width / now.width)) {
            self.square = Crop { x: next.x + self.drift.0, y: next.y + self.drift.1, ..next };
        }
    }

    /// 這張不像手。剛找到的不給機會，跟過的等幾張再放棄
    fn miss(&mut self) -> bool {
        self.missed = self.missed.map(|n| n + 1);
        self.drift = (self.drift.0 * DRIFT_FADE, self.drift.1 * DRIFT_FADE);
        (self.square.x, self.square.y) = (self.square.x + self.drift.0, self.square.y + self.drift.1);
        self.missed.is_some_and(|n| n < PATIENCE)
    }

    /// 要馬上再找一次
    fn doubtful(&self) -> bool {
        self.missed != Some(0) || self.empty > 0
    }
}

/// 找手的結果跟正在跟的手對起來：確認過的記一筆，跟丟的換個框，新的加進來試。
fn meet(hands: &mut Vec<Hand>, mut spots: Vec<Spot>) {
    spots.sort_by(|a, b| (b.sure, b.score).partial_cmp(&(a.sure, a.score)).unwrap_or(std::cmp::Ordering::Equal));
    let known = hands.len();
    let mut checked = [false; MAX_HANDS];
    for spot in &spots {
        if let Some(i) = hands[..known].iter().position(|h| h.area.same(&spot.area)) {
            let first = !std::mem::replace(&mut checked[i], true);
            if first && spot.strong() {
                (hands[i].sure, hands[i].vouched) = (spot.sure, Instant::now());
                hands[i].shape = hands[i].asked.or(hands[i].shape);
            }
            if first && hands[i].missed != Some(0) {
                hands[i].square = spot.area.square(PADDING);
                if spot.strong() {
                    hands[i].missed = Some(1);
                }
            }
        } else if spot.strong() && hands.len() < MAX_TRIES && hands[known..].iter().all(|h| h.area.overlap(&spot.area) < 0.7) {
            hands.push(Hand::new(spot));
        }
    }
    for (hand, checked) in hands.iter_mut().zip(checked).take(known) {
        hand.empty = if checked { 0 } else { hand.empty + 1 };
    }
    // 還沒看清楚過樣子的，沒得比對，就放掉
    hands.retain(|hand| hand.empty < EMPTY_CHECKS || hand.shape.is_some());
}

/// 兩組關節扣掉位置後差多少（手掌長）：取中間值，動一兩根手指不影響
fn unlike(known: &Joints, now: &Joints) -> f32 {
    let middle = |joints: &Joints| [0, 1].map(|axis| joints.iter().map(|j| j[axis]).sum::<f32>() / JOINTS as f32);
    let ([ax, ay], [bx, by]) = (middle(known), middle(now));
    let apart = |a: usize, b: usize| (known[a][0] - known[b][0]).hypot(known[a][1] - known[b][1]);
    let palm = apart(0, 9).max(1.3 * apart(5, 17)).max(1.0);
    let mut off: [f32; JOINTS] = std::array::from_fn(|i| (known[i][0] - ax - now[i][0] + bx).hypot(known[i][1] - ay - now[i][1] + by) / palm);
    off.sort_by(f32::total_cmp);
    off[JOINTS / 2]
}

/// 找手的兩個模型。
struct Finder {
    judge: Session,
    detector: Session,
}

impl Finder {
    fn look(&mut self, frame: &Image) -> Result<Vec<Spot>> {
        let mut spots = self.judge(frame)?;
        spots.extend(self.detect(frame)?);
        Ok(spots)
    }

    fn judge(&mut self, frame: &Image) -> Result<Vec<Spot>> {
        let halved = &frame.shrink((frame.height / JUDGE_HEIGHT).max(1));
        let mut small = Image::new(JUDGE_WIDTH, JUDGE_HEIGHT);
        // 這個模型訓練時就是直接壓成 4:3
        let whole = Crop { x: 0.0, y: 0.0, width: halved.width as f32, height: halved.height as f32 };
        halved.crop_into(whole, false, &mut small);
        let input = planar(&small, [JUDGE_WIDTH, JUDGE_HEIGHT], [2, 1, 0], HAGRID);
        let outputs = self.judge.run(ort::inputs!["input" => TensorRef::from_array_view(([1usize, 3, JUDGE_HEIGHT, JUDGE_WIDTH], input.as_slice()))?])?;
        let (_, boxes) = outputs["boxes"].try_extract_tensor::<f32>()?;
        let (_, scores) = outputs["scores"].try_extract_tensor::<f32>()?;
        let (width, height) = (frame.width as f32, frame.height as f32);
        Ok(boxes
            .chunks_exact(4)
            .zip(scores)
            .filter(|(_, score)| **score >= SURE_HAND)
            .map(|(b, &score)| Spot { area: Area { left: b[0] * width, top: b[1] * height, right: b[2] * width, bottom: b[3] * height }, score, sure: true })
            .collect())
    }

    fn detect(&mut self, frame: &Image) -> Result<Vec<Spot>> {
        let longest = frame.width.max(frame.height);
        let scale = longest as f32 / DETECT_SIDE as f32;
        // 先整數倍平均再縮，大圖直接抽點會有雜點
        let factor = (longest / DETECT_SIDE).max(1);
        let halved = if factor > 1 { &frame.shrink(factor) } else { frame };
        let mut small = Image::new((frame.width as f32 / scale) as usize, (frame.height as f32 / scale) as usize);
        let whole = Crop { x: 0.0, y: 0.0, width: halved.width as f32, height: halved.height as f32 };
        halved.crop_into(whole, false, &mut small);
        let input = planar(&small, [DETECT_SIDE; 2], [0, 1, 2], OPENMMLAB);
        let outputs = self.detector.run(ort::inputs!["input" => TensorRef::from_array_view(([1usize, 3, DETECT_SIDE, DETECT_SIDE], input.as_slice()))?])?;
        let (_, boxes) = outputs["dets"].try_extract_tensor::<f32>()?;
        Ok(boxes
            .chunks_exact(5)
            .filter(|b| b[4] >= FAINT_HAND && b[2] - b[0] > 4.0 && b[3] - b[1] > 4.0)
            .map(|b| Spot { area: Area { left: b[0] * scale, top: b[1] * scale, right: b[2] * scale, bottom: b[3] * scale }, score: b[4], sure: false })
            .collect())
    }
}

/// 在另一條執行緒找手：一次只交代一張，找完才能再交代。
struct Scout {
    asks: SyncSender<Arc<Shot>>,
    found: Receiver<Result<Vec<Spot>>>,
    busy: bool,
    asked_at: Option<Instant>,
}

impl Scout {
    fn start(mut finder: Finder) -> Self {
        let (asks, inbox) = sync_channel::<Arc<Shot>>(1);
        let (outbox, found) = channel();
        std::thread::spawn(move || {
            for shot in inbox {
                if outbox.send(finder.look(&shot.image)).is_err() {
                    break;
                }
            }
        });
        Self { asks, found, busy: false, asked_at: None }
    }

    fn ask(&mut self, shot: &Arc<Shot>) {
        self.busy = self.asks.try_send(shot.clone()).is_ok();
        self.asked_at = Some(Instant::now());
    }

    fn take(&mut self) -> Result<Option<Vec<Spot>>> {
        match self.found.try_recv() {
            Ok(spots) => {
                self.busy = false;
                spots.map(Some)
            }
            Err(TryRecvError::Empty) => Ok(None),
            Err(TryRecvError::Disconnected) => bail!("hand finder stopped"),
        }
    }
}

pub struct Eyes {
    scout: Scout,
    pose: Pose,
    pub hands: Vec<Hand>,
}

impl Eyes {
    pub fn load(runtime: &Runtime, models: &Path) -> Result<Self> {
        // 找手的兩個都小，又不用每張跑，放處理器就好（合計約 15 ms），不必跟別的程式搶顯示卡
        let cpu = Device::Cpu { threads: CPU_THREADS };
        let mut finder = Finder {
            judge: runtime.session(&models.join("hagrid_hand.onnx"), cpu)?,
            detector: runtime.session(&models.join("rtmdet_hand.onnx"), cpu)?,
        };
        // 都先跑一遍才亮鏡頭；跑不動也在這裡就知道
        finder.look(&Image::new(DETECT_SIDE, JUDGE_HEIGHT))?;
        let pose = Pose::load(runtime, &models.join("rtmpose_hand.onnx"))?;
        Ok(Self { scout: Scout::start(finder), pose, hands: Vec::new() })
    }

    /// 看一張，回傳每隻手的 21 點。
    pub fn look(&mut self, shot: &Arc<Shot>) -> Result<Vec<Joints>> {
        if let Some(spots) = self.scout.take()? {
            meet(&mut self.hands, spots);
        }
        let pause = if self.hands.is_empty() { SEARCH_EVERY } else { CHECK_EVERY };
        let due = self.scout.asked_at.is_none_or(|at| at.elapsed() >= pause);
        let mut asking = false;
        if !self.scout.busy && (due || self.hands.iter().any(Hand::doubtful)) {
            self.scout.ask(shot);
            // 找手的模型看的就是這一張，等這一張認完再記
            asking = self.scout.busy;
        }
        let mut tried = Vec::with_capacity(MAX_TRIES);
        for mut hand in std::mem::take(&mut self.hands) {
            match self.find(&shot.image, &mut hand)? {
                Some((like, joints)) => {
                    // 原本就在跟的優先，才不會在兩個框之間換來換去
                    let rank = like + if hand.missed.is_some() { 0.1 } else { 0.0 };
                    hand.follow(Area::around(&joints));
                    tried.push((rank, hand, Some(joints)));
                }
                None if hand.miss() => tried.push((0.0, hand, None)),
                None => {}
            }
        }
        if asking {
            for (_, hand, joints) in &mut tried {
                hand.asked = *joints;
            }
        }
        tried.sort_by(|a, b| b.0.total_cmp(&a.0));
        let mut seen = Vec::with_capacity(MAX_HANDS);
        for (_, hand, joints) in tried {
            if let Some(kept) = self.hands.iter_mut().find(|kept| kept.area.same(&hand.area)) {
                // 手動太快時找手的框會對不上正在跟的，認完關節才發現是同一隻：它的確認也算數
                if hand.vouched > kept.vouched {
                    (kept.sure, kept.vouched, kept.empty) = (hand.sure, hand.vouched, hand.empty);
                }
            } else if self.hands.len() < MAX_HANDS {
                self.hands.push(hand);
                seen.extend(joints);
            }
        }
        Ok(seen)
    }

    /// 這張裡這隻手的關節。跟丟的多看幾個附近的位置：手停在臉前面時，找手的模型看不到，框放對就認得出來
    fn find(&mut self, frame: &Image, hand: &mut Hand) -> Result<Option<(f32, Joints)>> {
        let extra = if hand.shape.is_some() && hand.missed.is_some_and(|n| n > 0) { LOOK_AROUND } else { 0 };
        let began = Instant::now();
        for i in 0..=extra {
            if i > 0 && began.elapsed() > LOOK_BUDGET {
                break;
            }
            let square = if i == 0 { hand.square } else { hand.around() };
            let (like, joints) = self.joints(frame, square)?;
            if hand.owns(like, &joints, i > 0) && Area::around(&joints).hand_shaped(square, frame) {
                return Ok(Some((like, joints)));
            }
        }
        Ok(None)
    }

    /// 這一塊裡的關節，以及有多像手（平均可信度）
    fn joints(&mut self, frame: &Image, square: Crop) -> Result<(f32, Joints)> {
        let mut crop = Image::new(POSE_SIDE, POSE_SIDE);
        frame.crop_into(square, false, &mut crop);
        soften(&mut crop);
        let scale = square.width / POSE_SIDE as f32;
        let joints = self.pose.read(&crop)?;
        let like = joints.iter().map(|j| j[2]).sum::<f32>() / JOINTS as f32;
        Ok((like, joints.map(|[x, y, score]| [square.x + x * scale, square.y + y * scale, score])))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn spot(left: f32, size: f32, score: f32) -> Spot {
        Spot { area: Area { left, top: 0.0, right: left + size, bottom: size }, score, sure: false }
    }
    /// 跟了一陣子、但找手的模型很久沒確認過的手
    fn known(left: f32, size: f32) -> Hand {
        Hand { missed: Some(0), vouched: Instant::now() - FORGET_AFTER, ..Hand::new(&spot(left, size, 0.5)) }
    }
    fn joints(left: f32, size: f32, bend: f32) -> Joints {
        std::array::from_fn(|i| [left + size * (0.1 * i as f32 + bend * (i % 4) as f32), size * 0.08 * (i % 5) as f32, 0.15])
    }

    proptest! {
        /// 看起來不太像的不會變成手；像的各跟各的，同一隻不會跟兩次
        #[test]
        fn only_clear_spots_start_a_hand(size in 50.0f32..300.0, scores in prop::collection::vec(0.0f32..1.0, 0..6)) {
            let spots: Vec<Spot> = scores.iter().enumerate().flat_map(|(i, score)| {
                let left = i as f32 * size * 3.0;
                [spot(left, size, *score), spot(left + size * 0.05, size, score * 0.9)]
            }).collect();
            let mut hands = Vec::new();
            meet(&mut hands, spots);
            prop_assert_eq!(hands.len(), scores.iter().filter(|score| **score >= NEW_HAND).count().min(MAX_TRIES));
            let lefts: std::collections::HashSet<u32> = hands.iter().map(|hand| (hand.area.left / (size * 3.0)).round() as u32).collect();
            prop_assert_eq!(lefts.len(), hands.len());
        }

        /// 跟丟時模糊的線索可以幫忙找，但不能拿來保證那是手；沒跟丟的框不動
        #[test]
        fn a_faint_spot_helps_but_does_not_vouch(size in 50.0f32..300.0, off in 0.05f32..0.3, score in 0.0f32..NEW_HAND) {
            let far = size * 5.0;
            let mut hands = vec![Hand { missed: Some(1), ..known(0.0, size) }, known(far, size)];
            let before = hands.clone();
            meet(&mut hands, vec![spot(size * off, size, score), spot(far + size * off, size, 0.5)]);
            prop_assert!(hands[0].square != before[0].square);
            prop_assert_eq!((hands[0].vouched, hands[0].bar()), (before[0].vouched, LIKE_FORGOTTEN));
            prop_assert!(hands[1].square == before[1].square);
            prop_assert_eq!(hands[1].bar(), LIKE_SURE_HAND);
        }

        /// 一直沒人看到就放掉；中間看到一次就重新算。看清楚過樣子的先留著
        #[test]
        fn a_hand_nobody_sees_is_dropped(size in 50.0f32..300.0, seen in prop::collection::vec(any::<bool>(), 1..12), clear: bool) {
            let shape = clear.then(|| joints(0.0, size, 0.0));
            let mut hands = vec![Hand { shape, ..known(0.0, size) }];
            let mut missed = 0;
            for seen in seen {
                meet(&mut hands, if seen { vec![spot(0.0, size, 0.1)] } else { Vec::new() });
                missed = if seen { 0 } else { missed + 1 };
                let gone = missed >= EMPTY_CHECKS && !clear;
                prop_assert_eq!(hands.is_empty(), gone);
                if gone { break; }
                prop_assert_eq!(hands[0].doubtful(), missed > 0);
            }
        }

        /// 手抖一下看的範圍不動，真的移動才跟；認不出來的那幾張，繼續往同一個方向找
        #[test]
        fn the_window_follows_real_moves_only(size in 50.0f32..300.0, shake in -0.1f32..0.1, far in 0.3f32..1.5, left: bool) {
            let at = |x: f32| Area { left: x, top: 0.0, right: x + size, bottom: size };
            let far = if left { -far } else { far };
            let mut hand = known(0.0, size);
            hand.follow(at(0.0));
            let window = hand.square;
            hand.follow(at(shake * size));
            prop_assert!(hand.square == window);
            hand.follow(at(far * size));
            let moved = hand.square;
            prop_assert!((moved.x - window.x) * far > 0.0);
            prop_assert!(hand.miss());
            prop_assert!((hand.square.x - moved.x) * far > 0.0);
        }

        /// 找手的模型看不到時，樣子跟剛剛一樣才算同一隻手（移到哪都認得），完全不像的不算
        #[test]
        fn a_hand_is_known_by_its_shape(size in 50.0f32..300.0, to in -500.0f32..500.0, bend in 0.4f32..1.0, like in LIKE_SAME_HAND..1.0, unlike in 0.0f32..LIKE_SAME_HAND) {
            let hand = Hand { shape: Some(joints(0.0, size, 0.0)), empty: EMPTY_CHECKS, ..known(0.0, size) };
            prop_assert!(hand.owns(like, &joints(to, size, 0.0), false));
            prop_assert!(!hand.owns(like, &joints(to, size, bend), false));
            prop_assert!(!hand.owns(unlike, &joints(to, size, 0.0), false));
        }

        /// 找不到時先看前進的方向，再平均地看一圈
        #[test]
        fn looks_ahead_first_then_all_around(size in 50.0f32..300.0, angle in 0.0f32..6.28) {
            let (ahead_x, ahead_y) = (angle.cos(), angle.sin());
            let mut hand = Hand { drift: (ahead_x * 30.0, ahead_y * 30.0), ..known(0.0, size) };
            let home = hand.around();
            let ring: Vec<(f32, f32)> = (0..8).map(|_| hand.around()).map(|s| (s.x - home.x, s.y - home.y)).collect();
            let ahead = |(x, y): (f32, f32)| x * ahead_x + y * ahead_y;
            prop_assert!(ring.iter().all(|step| ahead(*step) <= ahead(ring[0]) + 0.1));
            prop_assert!(ring.iter().any(|step| ahead(*step) < -0.9 * ahead(ring[0])));
            prop_assert!(ring.iter().map(|s| s.0).sum::<f32>().abs() < 1.0 && ring.iter().map(|s| s.1).sum::<f32>().abs() < 1.0);
        }

        /// 大小合理的才像手；一條線、塞滿整個框、跑出畫面的都不是
        #[test]
        fn a_line_or_a_dot_is_not_a_hand(wide in 0.1f32..0.9, high in 0.1f32..0.9, thin in 0.0f32..FLAT, full in FULL..1.5) {
            let frame = Image::new(1280, 720);
            let window = Crop { x: 460.0, y: 180.0, width: 360.0, height: 360.0 };
            let shaped = |x: f32, y: f32, w: f32, h: f32| {
                let (w, h) = (w * window.width / 2.0, h * window.height / 2.0);
                Area { left: x - w, top: y - h, right: x + w, bottom: y + h }.hand_shaped(window, &frame)
            };
            prop_assert!(shaped(640.0, 360.0, wide, high));
            prop_assert!(!shaped(640.0, 360.0, wide, thin) && !shaped(640.0, 360.0, thin, high));
            prop_assert!(!shaped(640.0, 360.0, full, high) && !shaped(640.0, 360.0, wide, full));
            prop_assert!(!shaped(640.0, 730.0, wide, high) && !shaped(-10.0, 360.0, wide, high));
        }

        /// 只框到半隻也是同一隻；沒碰到的不是
        #[test]
        fn half_a_hand_is_the_same_hand(size in 50.0f32..300.0, part in 0.1f32..1.0, gap in 0.0f32..500.0) {
            let whole = spot(0.0, size, 0.5).area;
            let half = Area { right: size * part, ..whole };
            prop_assert!(half.same(&whole) && whole.same(&half));
            prop_assert!(!whole.same(&spot(size + gap, size, 0.5).area));
        }
    }

    #[test]
    fn a_blurry_moment_is_forgiven_only_after_it_was_a_hand() {
        assert!(!Hand::new(&spot(0.0, 100.0, 0.5)).miss());
        let mut hand = known(0.0, 100.0);
        assert_eq!((1..=PATIENCE).find(|_| !hand.miss()), Some(PATIENCE));
    }
}
