//! 用 V4L2 讀實體鏡頭。結構照核心的 `videodev2.h`，只列用得到的欄位，大小在編譯時核對。

use std::ffi::c_void;
use std::fs::{File, OpenOptions};
use std::mem::{size_of, zeroed};
use std::os::fd::AsRawFd;
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;

use anyhow::{Context, Error, Result, bail, ensure};
use zune_jpeg::JpegDecoder;
use zune_jpeg::zune_core::bytestream::ZCursor;
use zune_jpeg::zune_core::colorspace::ColorSpace;
use zune_jpeg::zune_core::options::DecoderOptions;

use super::image::Image;
use super::pick::{self, Device};

const CAPTURE: u32 = 1;
const MMAP: u32 = 1;
const FIELD_NONE: u32 = 1;
const CAN_CAPTURE: u32 = 0x0000_0001;
const CAN_STREAM: u32 = 0x0400_0000;
const OWN_CAPS: u32 = 0x8000_0000;
const DISCRETE: u32 = 1;
const BAD_FRAME: u32 = 0x0040;
const MANUAL: i32 = 1;
const APERTURE_PRIORITY: i32 = 3;
const EXPOSURE_AUTO: u32 = 0x009A_0901;
const EXPOSURE_TIME: u32 = 0x009A_0902;
/// 曝光的單位是 0.1 毫秒
const TICKS: f64 = 10_000.0;
const BUFFERS: u32 = 4;
const FRAME_WAIT_MS: i32 = 3000;
const NODES: u32 = 64;

const fn fourcc(name: &[u8; 4]) -> u32 {
    u32::from_le_bytes(*name)
}
const YUYV: u32 = fourcc(b"YUYV");
const NV12: u32 = fourcc(b"NV12");
const MJPG: u32 = fourcc(b"MJPG");
const JPEG: u32 = fourcc(b"JPEG");

const fn request(direction: u64, number: u64, size: usize) -> u64 {
    direction << 30 | (size as u64) << 16 | (b'V' as u64) << 8 | number
}
const fn read(number: u64, size: usize) -> u64 {
    request(2, number, size)
}
const fn write(number: u64, size: usize) -> u64 {
    request(1, number, size)
}
const fn both(number: u64, size: usize) -> u64 {
    request(3, number, size)
}

#[repr(C)]
struct Capability {
    driver: [u8; 16],
    card: [u8; 32],
    bus: [u8; 32],
    version: u32,
    all: u32,
    own: u32,
    reserved: [u32; 3],
}

#[repr(C)]
struct FormatName {
    index: u32,
    kind: u32,
    flags: u32,
    description: [u8; 32],
    pixels: u32,
    bus_code: u32,
    reserved: [u32; 3],
}

#[repr(C)]
struct FrameSize {
    index: u32,
    pixels: u32,
    kind: u32,
    /// 固定大小：寬、高；可調的：最小寬、最大寬、寬的間隔、最小高、最大高、高的間隔
    sizes: [u32; 6],
    reserved: [u32; 2],
}

#[repr(C)]
struct FrameGap {
    index: u32,
    pixels: u32,
    width: u32,
    height: u32,
    kind: u32,
    /// 一張隔多久（分子、分母）；可調的是最短、最長、間隔
    gaps: [u32; 6],
    reserved: [u32; 2],
}

#[repr(C)]
#[derive(Clone, Copy)]
struct Pixels {
    width: u32,
    height: u32,
    pixels: u32,
    field: u32,
    row_bytes: u32,
    bytes: u32,
    rest: [u32; 6],
}

/// 核心那邊是 200 位元組的 union，裡面有指標，所以在 64 位元系統會對齊到 8
#[repr(C, align(8))]
struct FormatBody {
    pixels: Pixels,
    rest: [u8; 152],
}

#[repr(C)]
struct Format {
    kind: u32,
    body: FormatBody,
}

#[repr(C)]
struct Pace {
    kind: u32,
    capability: u32,
    mode: u32,
    gap: [u32; 2],
    rest: [u8; 184],
}

#[repr(C)]
struct BufferRequest {
    count: u32,
    kind: u32,
    memory: u32,
    rest: [u32; 2],
}

#[repr(C)]
struct Buffer {
    index: u32,
    kind: u32,
    used: u32,
    flags: u32,
    field: u32,
    at: libc::timeval,
    timecode: [u32; 4],
    sequence: u32,
    memory: u32,
    offset: u64,
    length: u32,
    rest: [u32; 2],
}

#[repr(C)]
struct Control {
    id: u32,
    value: i32,
}

#[repr(C)]
struct ControlInfo {
    id: u32,
    kind: u32,
    name: [u8; 32],
    least: i32,
    most: i32,
    step: i32,
    usual: i32,
    flags: u32,
    reserved: [u32; 2],
}

const _: () = {
    assert!(size_of::<Capability>() == 104 && size_of::<FormatName>() == 64 && size_of::<FrameSize>() == 44);
    assert!(size_of::<FrameGap>() == 52 && size_of::<Format>() == 208 && size_of::<Pace>() == 204);
    assert!(size_of::<BufferRequest>() == 20 && size_of::<Buffer>() == 88 && size_of::<ControlInfo>() == 68);
};

/// 對鏡頭下一個指令；`T` 要是那個指令規定的結構
fn call<T>(file: &File, request: u64, value: &mut T) -> std::io::Result<()> {
    loop {
        if unsafe { libc::ioctl(file.as_raw_fd(), request as _, std::ptr::from_mut(value).cast::<c_void>()) } >= 0 {
            return Ok(());
        }
        let error = std::io::Error::last_os_error();
        if error.kind() != std::io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

/// 全部填 0 就是「沒有特別要求」，核心要求沒用到的欄位都要是 0
fn blank<T>() -> T {
    unsafe { zeroed() }
}

fn words(raw: &[u8]) -> String {
    String::from_utf8_lossy(raw.split(|byte| *byte == 0).next().unwrap_or_default()).trim().to_owned()
}

/// Windows 才有的準備工作，這裡什麼都不用做
pub struct MediaRuntime;

impl MediaRuntime {
    pub fn start() -> Result<Self> {
        Ok(Self)
    }
}

fn open_node(path: &PathBuf) -> std::io::Result<File> {
    OpenOptions::new().read(true).write(true).custom_flags(libc::O_NONBLOCK | libc::O_CLOEXEC).open(path)
}

/// 一顆鏡頭與它的裝置檔
struct Node {
    path: PathBuf,
    device: Device,
}

impl AsRef<Device> for Node {
    fn as_ref(&self) -> &Device {
        &self.device
    }
}

fn describe(path: PathBuf) -> std::io::Result<Option<Node>> {
    let file = open_node(&path)?;
    let mut info: Capability = blank();
    if call(&file, read(0, size_of::<Capability>()), &mut info).is_err() {
        return Ok(None);
    }
    let can = if info.all & OWN_CAPS != 0 { info.own } else { info.all };
    // 同一顆鏡頭還會多幾個不出畫面的裝置檔；紅外線鏡頭只給灰階，也不算
    if can & CAN_CAPTURE == 0 || can & CAN_STREAM == 0 || modes(&file).is_empty() {
        return Ok(None);
    }
    let name = words(&info.card);
    // 裝置檔的編號重開機會變，插在哪個孔不會
    let id = format!("{}|{name}", words(&info.bus));
    Ok(pick::is_real(&name).then_some(Node { path, device: Device { id, name } }))
}

/// 看得到的鏡頭；一顆都打不開時回打不開的原因（通常是沒有權限）
fn nodes() -> Result<Vec<Node>> {
    let (mut found, mut refused) = (Vec::<Node>::new(), None);
    for path in (0..NODES).map(|i| PathBuf::from(format!("/dev/video{i}"))).filter(|path| path.exists()) {
        match describe(path) {
            Ok(Some(mut node)) => {
                let twins = found.iter().filter(|other| other.device.id.starts_with(&node.device.id)).count();
                if twins > 0 {
                    node.device.id = format!("{}#{twins}", node.device.id);
                }
                found.push(node);
            }
            Ok(None) => {}
            Err(error) => refused = Some(error),
        }
    }
    match refused {
        Some(error) if found.is_empty() => Err(error).context("opening cameras"),
        _ => Ok(found),
    }
}

pub fn list() -> Result<Vec<Device>> {
    Ok(nodes()?.into_iter().map(|node| node.device).collect())
}

pub fn resolve_id(wanted: &str) -> Result<String> {
    pick::choose(list()?, wanted).map(|device| device.id)
}

/// 鏡頭開不起來的原因；主程序照代碼顯示說明
pub fn reason(error: &Error) -> &'static str {
    let denied = |error: &Error| error.chain().filter_map(|e| e.downcast_ref::<std::io::Error>()).any(|e| e.kind() == std::io::ErrorKind::PermissionDenied);
    match list() {
        _ if denied(error) => "CAMERA_DENIED",
        Err(error) if denied(&error) => "CAMERA_DENIED",
        Ok(devices) if devices.is_empty() => "CAMERA_NONE",
        _ => "CAMERA_BUSY",
    }
}

#[derive(Clone, Copy, Debug)]
struct Mode {
    pixels: u32,
    size: (u32, u32),
    /// 一張隔多久（分子、分母）
    gap: [u32; 2],
}

impl Mode {
    fn fps(&self) -> f32 {
        self.gap[1] as f32 / self.gap[0].max(1) as f32
    }
}

/// 鏡頭說得出來的畫面格式、大小與速度
fn modes(file: &File) -> Vec<Mode> {
    let mut found = Vec::new();
    let formats = (0..).map_while(|index| {
        let mut format = FormatName { index, kind: CAPTURE, ..blank() };
        call(file, both(2, size_of::<FormatName>()), &mut format).ok().map(|()| format.pixels)
    });
    for pixels in formats.filter(|pixels| [YUYV, NV12, MJPG, JPEG].contains(pixels)) {
        let mut index = 0;
        loop {
            let mut size = FrameSize { index, pixels, ..blank() };
            if call(file, both(74, size_of::<FrameSize>()), &mut size).is_err() {
                break;
            }
            index += 1;
            if size.kind == DISCRETE {
                found.push(paced(file, pixels, (size.sizes[0], size.sizes[1])));
                continue;
            }
            // 大小隨便給的（虛擬裝置、開發板）：挑常見的那幾種
            let [least_wide, most_wide, _, least_high, most_high, _] = size.sizes;
            let fits = |&(wide, high): &(u32, u32)| (least_wide..=most_wide).contains(&wide) && (least_high..=most_high).contains(&high);
            found.extend([(640, 480), (1280, 720), (1920, 1080)].into_iter().filter(fits).map(|size| paced(file, pixels, size)));
            break;
        }
    }
    found
}

/// 這種大小最快一張隔多久；問不到就當 30 張
fn paced(file: &File, pixels: u32, size: (u32, u32)) -> Mode {
    let gaps = (0..).map_while(|index| {
        let mut gap = FrameGap { index, pixels, width: size.0, height: size.1, ..blank() };
        call(file, both(75, size_of::<FrameGap>()), &mut gap).ok().map(|()| [gap.gaps[0], gap.gaps[1]])
    });
    let usable = gaps.take(32).filter(|gap| gap[0] > 0 && gap[1] > 0);
    let modes = usable.map(|gap| Mode { pixels, size, gap });
    // 超過 31 張的只是多花電，跟其他平台一樣不特別挑
    modes.max_by_key(|mode| (mode.fps().min(31.0) * 100.0) as u32).unwrap_or(Mode { pixels, size, gap: [1, 30] })
}

/// 核心借給我們的一塊畫面記憶體
struct Slot {
    start: *mut c_void,
    length: usize,
}

impl Drop for Slot {
    fn drop(&mut self) {
        unsafe { libc::munmap(self.start, self.length) };
    }
}

pub struct Camera {
    slots: Vec<Slot>,
    pixels: Pixels,
    file: File,
}

impl Camera {
    pub fn open(wanted: &str, wanted_width: u32) -> Result<Self> {
        let Node { path, device } = pick::choose(nodes()?, wanted)?;
        let file = open_node(&path).with_context(|| format!("opening {}", device.name))?;
        let best = modes(&file).into_iter().max_by_key(|mode| pick::grade(mode.size, mode.fps(), ![MJPG, JPEG].contains(&mode.pixels), wanted_width)).context("camera has no video formats")?;
        let pixels = set_mode(&file, best)?;
        let slots = map_slots(&file)?;
        let camera = Self { slots, pixels, file };
        for index in 0..camera.slots.len() as u32 {
            camera.queue(index)?;
        }
        call(&camera.file, write(18, 4), &mut { CAPTURE }).context("starting camera")?;
        Ok(camera)
    }

    /// 還給核心，讓它裝下一張
    fn queue(&self, index: u32) -> Result<()> {
        call(&self.file, both(15, size_of::<Buffer>()), &mut buffer(index)).context("queueing a frame")
    }

    /// 裝好的一張；還沒有就回 None
    fn take(&self) -> Result<Option<Buffer>> {
        let mut filled = buffer(0);
        match call(&self.file, both(17, size_of::<Buffer>()), &mut filled) {
            Ok(()) => Ok(Some(filled)),
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => Ok(None),
            Err(error) => Err(error).context("reading a frame"),
        }
    }

    fn wait(&self) -> Result<()> {
        let mut poll = libc::pollfd { fd: self.file.as_raw_fd(), events: libc::POLLIN, revents: 0 };
        match unsafe { libc::poll(&raw mut poll, 1, FRAME_WAIT_MS) } {
            0 => bail!("camera stopped streaming"),
            1.. if poll.revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL) == 0 => Ok(()),
            1.. => bail!("camera is gone"),
            _ => match std::io::Error::last_os_error() {
                error if error.kind() == std::io::ErrorKind::Interrupted => Ok(()),
                error => Err(error).context("waiting for the camera"),
            },
        }
    }

    /// 調曝光的旋鈕，不支援就沒有。
    pub fn shutter(&self) -> Option<Shutter> {
        Shutter::open(self.file.try_clone().ok()?)
    }

    /// 等到下一張為止；積了好幾張就跳到最新的。
    pub fn read(&mut self, frame: &mut Image) -> Result<()> {
        loop {
            self.wait()?;
            let mut newest = None;
            while let Some(filled) = self.take()? {
                if let Some(old) = newest.replace(filled) {
                    self.queue(old.index)?;
                }
            }
            let Some(filled) = newest else { continue };
            let slot = self.slots.get(filled.index as usize).context("unknown camera buffer")?;
            let used = (filled.used as usize).min(slot.length);
            let done = decode(&self.pixels, unsafe { std::slice::from_raw_parts(slot.start.cast::<u8>(), used) }, frame);
            self.queue(filled.index)?;
            match done {
                Ok(()) => return Ok(()),
                // 剛開鏡頭時前幾張常常只傳到一半
                Err(error) => eprintln!("[camera] skipped a frame (flags {:#x}, bad {}): {error:#}", filled.flags, filled.flags & BAD_FRAME != 0),
            }
        }
    }
}

impl Drop for Camera {
    fn drop(&mut self) {
        if let Err(error) = call(&self.file, write(19, 4), &mut { CAPTURE }) {
            eprintln!("[camera] stop: {error}");
        }
    }
}

fn buffer(index: u32) -> Buffer {
    Buffer { index, kind: CAPTURE, memory: MMAP, ..blank() }
}

fn set_mode(file: &File, mode: Mode) -> Result<Pixels> {
    let pixels = Pixels { width: mode.size.0, height: mode.size.1, pixels: mode.pixels, field: FIELD_NONE, ..blank() };
    let mut format = Format { kind: CAPTURE, body: FormatBody { pixels, rest: [0; 152] } };
    call(file, both(5, size_of::<Format>()), &mut format).context("setting the camera format")?;
    let got = format.body.pixels;
    ensure!([YUYV, NV12, MJPG, JPEG].contains(&got.pixels) && got.width > 1 && got.height > 1, "camera refused the format");
    let mut pace = Pace { kind: CAPTURE, gap: mode.gap, ..blank() };
    // 不給設速度的鏡頭就照它自己的
    if let Err(error) = call(file, both(22, size_of::<Pace>()), &mut pace) {
        eprintln!("[camera] frame rate: {error}");
    }
    Ok(got)
}

fn map_slots(file: &File) -> Result<Vec<Slot>> {
    let mut wanted = BufferRequest { count: BUFFERS, kind: CAPTURE, memory: MMAP, rest: [0; 2] };
    call(file, both(8, size_of::<BufferRequest>()), &mut wanted).context("asking for camera buffers")?;
    ensure!(wanted.count > 0, "camera gave no buffers");
    (0..wanted.count)
        .map(|index| {
            let mut info = buffer(index);
            call(file, both(9, size_of::<Buffer>()), &mut info).context("asking for a camera buffer")?;
            // 大小是 union 的前 4 個位元組
            let (length, offset) = (info.length as usize, (info.offset as u32).into());
            let start = unsafe { libc::mmap(std::ptr::null_mut(), length, libc::PROT_READ | libc::PROT_WRITE, libc::MAP_SHARED, file.as_raw_fd(), offset) };
            ensure!(start != libc::MAP_FAILED, "mapping a camera buffer: {}", std::io::Error::last_os_error());
            Ok(Slot { start, length })
        })
        .collect()
}

fn decode(pixels: &Pixels, raw: &[u8], frame: &mut Image) -> Result<()> {
    let (width, height) = (pixels.width as usize, pixels.height as usize);
    let row = pixels.row_bytes as usize;
    match pixels.pixels {
        YUYV => {
            let row = row.max(width * 2);
            ensure!(raw.len() >= row * (height - 1) + width * 2, "short frame");
            frame.resize(width, height);
            for (line, out) in raw.chunks(row).zip(frame.data.chunks_exact_mut(width)) {
                for (pair, out) in line.chunks_exact(4).zip(out.chunks_mut(2)) {
                    out.iter_mut().zip([pair[0], pair[2]]).for_each(|(pixel, light)| *pixel = colour(light, pair[1], pair[3]));
                }
            }
        }
        NV12 => {
            let row = row.max(width);
            ensure!(raw.len() >= row * height + row * (height / 2 - 1) + width, "short frame");
            let (light, tint) = raw.split_at(row * height);
            frame.resize(width, height);
            for (y, out) in frame.data.chunks_exact_mut(width).enumerate() {
                let (light, tint) = (&light[y * row..], &tint[(y / 2).min(height / 2 - 1) * row..]);
                for (x, pixel) in out.iter_mut().enumerate() {
                    let pair = (x & !1).min(width - 2);
                    *pixel = colour(light[x], tint[pair], tint[pair + 1]);
                }
            }
        }
        _ => {
            let options = DecoderOptions::default().jpeg_set_out_colorspace(ColorSpace::BGRA);
            let mut decoder = JpegDecoder::new_with_options(ZCursor::new(raw), options);
            decoder.decode_headers()?;
            let (width, height) = decoder.dimensions().context("empty picture")?;
            ensure!(width > 1 && height > 1, "empty picture");
            frame.resize(width, height);
            decoder.decode_into(frame.data.as_flattened_mut())?;
        }
    }
    Ok(())
}

/// BT.601 限幅範圍（鏡頭的慣例）→ BGRX
fn colour(light: u8, blue: u8, red: u8) -> [u8; 4] {
    let (y, u, v) = ((i32::from(light) - 16) * 298, i32::from(blue) - 128, i32::from(red) - 128);
    let whole = |value: i32| ((value + 128) >> 8).clamp(0, 255) as u8;
    [whole(y + 516 * u), whole(y - 100 * u - 208 * v), whole(y + 409 * v), 255]
}

/// 鏡頭一張拍多久。單位是 2 的次方秒：-6＝1/64 秒。
pub struct Shutter {
    file: File,
    /// 原本的設定：自動或手動、數值
    before: (i32, i32),
    range: (i32, i32),
}

impl Shutter {
    fn open(file: File) -> Option<Self> {
        let get = |id| {
            let mut control = Control { id, value: 0 };
            call(&file, both(27, size_of::<Control>()), &mut control).ok().map(|()| control.value)
        };
        let before = (get(EXPOSURE_AUTO)?, get(EXPOSURE_TIME)?);
        let mut info = ControlInfo { id: EXPOSURE_TIME, ..blank() };
        call(&file, both(36, size_of::<ControlInfo>()), &mut info).ok()?;
        let power = |ticks: i32| (f64::from(ticks.max(1)) / TICKS).log2();
        let range = (power(info.least).ceil() as i32, power(info.most).floor() as i32);
        eprintln!("[camera] exposure {range:?}, was {before:?}");
        Some(Self { file, before, range })
    }

    fn set(&self, id: u32, value: i32) -> Result<()> {
        Ok(call(&self.file, both(28, size_of::<Control>()), &mut Control { id, value })?)
    }

    /// 最短、最長
    pub fn range(&self) -> (i32, i32) {
        self.range
    }

    pub fn fix(&self, value: i32) -> Result<()> {
        self.set(EXPOSURE_AUTO, MANUAL)?;
        self.set(EXPOSURE_TIME, (2f64.powi(value) * TICKS).round() as i32)
    }

    /// 交給鏡頭自己決定
    pub fn auto(&self, _near: i32) -> Result<()> {
        self.set(EXPOSURE_AUTO, if self.before.0 == MANUAL { APERTURE_PRIORITY } else { self.before.0 })
    }

    pub fn restore(&self) {
        let time = if self.before.0 == MANUAL { self.set(EXPOSURE_AUTO, MANUAL).and_then(|()| self.set(EXPOSURE_TIME, self.before.1)) } else { self.set(EXPOSURE_AUTO, self.before.0) };
        if let Err(error) = time {
            eprintln!("[camera] exposure restore: {error:#}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn pixels(name: u32, width: u32, height: u32, row_bytes: u32) -> Pixels {
        Pixels { width, height, pixels: name, row_bytes, ..blank() }
    }

    proptest! {
        /// 顏色跟 BT.601 的公式一樣
        #[test]
        fn colours_follow_the_standard(light: u8, blue: u8, red: u8) {
            let (y, u, v) = ((f64::from(light) - 16.0) * 255.0 / 219.0, (f64::from(blue) - 128.0) * 255.0 / 224.0, (f64::from(red) - 128.0) * 255.0 / 224.0);
            let wanted = [y + 1.772 * u, y - 0.344 * u - 0.714 * v, y + 1.402 * v].map(|c| c.clamp(0.0, 255.0));
            let got = colour(light, blue, red);
            prop_assert!(got.iter().zip(wanted).all(|(a, b)| (f64::from(*a) - b).abs() <= 2.0), "{got:?} {wanted:?}");
        }

        /// 每列後面多幾個對齊用的位元組，畫面也不會歪；資料不夠就說錯，不會當掉
        #[test]
        fn padded_rows_do_not_slant_the_picture(w in 1usize..9, h in 1usize..9, pad in 0usize..5, seed in prop::collection::vec(any::<u8>(), 64), cut in 1usize..40) {
            let (width, height) = (w * 2, h * 2);
            let value = |n: usize| seed[n * 31 % seed.len()];
            let mut frame = Image::default();
            // (格式, 一列幾個位元組, 幾列, 某一點的亮度／藍／紅在第幾個位元組)
            type Spot = fn(usize, usize, usize, usize) -> [usize; 3];
            let yuyv: Spot = |x, y, row, _| [y * row + x * 2, y * row + x / 2 * 4 + 1, y * row + x / 2 * 4 + 3];
            let nv12: Spot = |x, y, row, height| [y * row + x, (height + y / 2) * row + x / 2 * 2, (height + y / 2) * row + x / 2 * 2 + 1];
            for (name, line, lines, spot) in [(YUYV, width * 2, height, yuyv), (NV12, width, height * 3 / 2, nv12)] {
                let row = line + pad;
                let raw: Vec<u8> = (0..row * lines).map(value).collect();
                let format = pixels(name, width as u32, height as u32, row as u32);
                decode(&format, &raw, &mut frame).unwrap();
                for (i, pixel) in frame.data.iter().enumerate() {
                    let [light, blue, red] = spot(i % width, i / width, row, height).map(value);
                    prop_assert_eq!(*pixel, colour(light, blue, red));
                }
                let short = raw.len().saturating_sub(pad + cut);
                prop_assert!(decode(&format, &raw[..short], &mut frame).is_err());
            }
        }
    }
}
