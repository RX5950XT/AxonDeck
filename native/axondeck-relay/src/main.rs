//! AxonDeck 中繼站：手機連不到家裡的電腦，兩邊都連出來到這裡，由它把封包對接起來。
//!
//! 它只搬密文：兩端用 Noise 加密（`src/main/remote/noise.js`、手機的 `Noise.kt`），這裡沒有金鑰、也不留內容。
//!
//! 框＝長度（u32，大端，含種類）＋種類（u8）＋內容。電腦要證明房間是它的（Ed25519）而且有這台中繼站的
//! 通行碼（HMAC）才能登記；手機只報房號，能不能進門由電腦那端的加密握手決定。

mod hub;
mod wire;

use std::{collections::HashMap, net::IpAddr, sync::Arc, time::Duration};

use ed25519_dalek::{Signature, VerifyingKey};
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};
use tokio::{
    io::{AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    sync::mpsc,
    time::{Instant, sleep, timeout},
};

use hub::{Hub, Outbox, Room};
use wire::{Kind, frame, read_frame};

const DEFAULT_PORT: u16 = 21130;
const MAX_CONNECTIONS: usize = 4000;
const MAX_PER_IP: usize = 64;
/** 連上後多久內要報上身分 */
const AUTH_TIMEOUT: Duration = Duration::from_secs(10);
/** 這麼久沒有任何封包就當它斷了；兩端會定時送 PING */
const IDLE_TIMEOUT: Duration = Duration::from_secs(200);
/** 一條連線的平均速度上限（位元組／秒）與可以先衝的量，免得一個人吃光頻寬 */
const RATE: f64 = 3.0 * 1024.0 * 1024.0;
const BURST: f64 = 12.0 * 1024.0 * 1024.0;

const HOST_CONTEXT: &[u8] = b"axon-relay-host-v1";
const KEY_CONTEXT: &[u8] = b"axon-relay-key-v1";

fn random_nonce() -> std::io::Result<[u8; 32]> {
    use std::io::Read;
    let mut nonce = [0u8; 32];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut nonce)?;
    Ok(nonce)
}

/// 房號＝電腦公鑰的雜湊；不是那把私鑰的主人就登記不了
fn check_host(body: &[u8], nonce: &[u8; 32], key: &[u8]) -> Option<Room> {
    if body.len() != 128 {
        return None;
    }
    let public: [u8; 32] = body[..32].try_into().ok()?;
    let signature = Signature::from_bytes(body[32..96].try_into().ok()?);
    let mut mac = Hmac::<Sha256>::new_from_slice(key).ok()?;
    mac.update(KEY_CONTEXT);
    mac.update(nonce);
    mac.update(&public);
    mac.verify_slice(&body[96..]).ok()?;
    let signed = [HOST_CONTEXT, nonce].concat();
    VerifyingKey::from_bytes(&public).ok()?.verify_strict(&signed, &signature).ok()?;
    Some(Sha256::digest(public)[..16].try_into().unwrap())
}

/// 平均速度超過就先停一下再收
struct Throttle {
    tokens: f64,
    at: Instant,
}

impl Throttle {
    fn new() -> Self {
        Self { tokens: BURST, at: Instant::now() }
    }

    async fn take(&mut self, bytes: usize) {
        let now = Instant::now();
        self.tokens = (self.tokens + now.duration_since(self.at).as_secs_f64() * RATE).min(BURST) - bytes as f64;
        self.at = now;
        if self.tokens < 0.0 {
            sleep(Duration::from_secs_f64(-self.tokens / RATE)).await;
        }
    }
}

async fn serve(stream: TcpStream, hub: Arc<Hub>, key: Arc<Vec<u8>>) -> std::io::Result<()> {
    stream.set_nodelay(true)?;
    let (reader, mut writer) = stream.into_split();
    let mut reader = BufReader::with_capacity(8 * 1024, reader);
    let (sender, mut queue) = mpsc::unbounded_channel::<Arc<[u8]>>();
    let outbox = Outbox::new(sender);
    let drained = outbox.clone();
    let writing = async move {
        while let Some(bytes) = queue.recv().await {
            let sent = timeout(IDLE_TIMEOUT, writer.write_all(&bytes)).await;
            drained.written(bytes.len());
            if !matches!(sent, Ok(Ok(()))) {
                break;
            }
        }
        let _ = writer.shutdown().await;
    };

    let reading = async {
        let nonce = random_nonce()?;
        outbox.send(frame(Kind::Hello, &[&nonce]));
        let Ok(Ok((kind, body))) = timeout(AUTH_TIMEOUT, read_frame(&mut reader)).await else { return Ok(()) };
        let mut throttle = Throttle::new();
        match kind {
            Kind::Host => {
                let Some(room) = check_host(&body, &nonce, &key) else {
                    outbox.send(frame(Kind::Error, &[&[1]]));
                    sleep(Duration::from_millis(200)).await;
                    return Ok(());
                };
                let id = hub.host_in(room, outbox.clone());
                while let Ok(Ok((kind, body))) = timeout(IDLE_TIMEOUT, read_frame(&mut reader)).await {
                    throttle.take(body.len()).await;
                    match kind {
                        Kind::Ping => outbox.send(frame(Kind::Pong, &[])),
                        Kind::Data if body.len() > 4 => hub.to_phone(room, id, &body),
                        Kind::Close if body.len() == 4 => hub.kick(room, id, &body),
                        _ => break,
                    }
                    if outbox.dead() {
                        break;
                    }
                }
                hub.host_out(room, id);
            }
            Kind::Join if body.len() == 16 => {
                let room: Room = body[..].try_into().unwrap();
                let id = hub.phone_in(room, outbox.clone());
                if outbox.dead() {
                    return Ok(());
                }
                while let Ok(Ok((kind, body))) = timeout(IDLE_TIMEOUT, read_frame(&mut reader)).await {
                    throttle.take(body.len()).await;
                    match kind {
                        Kind::Ping => outbox.send(frame(Kind::Pong, &[])),
                        Kind::Data => hub.to_host(room, id, &body),
                        _ => break,
                    }
                    if outbox.dead() {
                        break;
                    }
                }
                hub.phone_out(room, id);
            }
            _ => {}
        }
        Ok(())
    };

    // 讀的那邊結束（對方斷線、違規、太慢）就整條收掉
    tokio::select! {
        done = reading => done,
        () = writing => Ok(()),
    }
}

/// 每個來源同時幾條連線
struct Doors {
    rooms: std::sync::Mutex<HashMap<IpAddr, usize>>,
    per_ip: usize,
}

impl Doors {
    fn enter(&self, ip: IpAddr) -> bool {
        let mut doors = self.rooms.lock().unwrap();
        if doors.values().sum::<usize>() >= MAX_CONNECTIONS {
            return false;
        }
        let count = doors.entry(ip).or_default();
        *count += 1;
        if *count > self.per_ip {
            *count -= 1;
            return false;
        }
        true
    }

    fn leave(&self, ip: IpAddr) {
        let mut doors = self.rooms.lock().unwrap();
        if let Some(count) = doors.get_mut(&ip) {
            *count -= 1;
            if *count == 0 {
                doors.remove(&ip);
            }
        }
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> std::io::Result<()> {
    let key = std::env::var("AXON_RELAY_KEY").unwrap_or_default();
    if key.len() < 24 {
        eprintln!("要先設定 AXON_RELAY_KEY（至少 24 個字）");
        std::process::exit(2);
    }
    let number = |name: &str| std::env::var(name).ok().and_then(|raw| raw.parse::<usize>().ok());
    let port = number("AXON_RELAY_PORT").and_then(|port| u16::try_from(port).ok()).unwrap_or(DEFAULT_PORT);
    let listener = TcpListener::bind(("0.0.0.0", port)).await?;
    println!("axondeck-relay 在 {port} 埠待命");
    let hub = Arc::new(Hub::default());
    let key = Arc::new(key.into_bytes());
    let doors = Arc::new(Doors { rooms: Default::default(), per_ip: number("AXON_RELAY_PER_IP").unwrap_or(MAX_PER_IP) });

    // 只記數量，不記來源與房號
    let stats = hub.clone();
    tokio::spawn(async move {
        loop {
            sleep(Duration::from_secs(600)).await;
            println!("{}", stats.summary());
        }
    });

    let mut stop = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    loop {
        let (stream, from) = tokio::select! {
            _ = stop.recv() => return Ok(()),
            accepted = listener.accept() => match accepted {
                Ok(pair) => pair,
                // 檔案代號用完之類：等一下再收，不要整支掛掉
                Err(_) => { sleep(Duration::from_millis(200)).await; continue }
            },
        };
        let ip = from.ip();
        if !doors.enter(ip) {
            continue;
        }
        let (hub, key, doors) = (hub.clone(), key.clone(), doors.clone());
        tokio::spawn(async move {
            let _ = serve(stream, hub, key).await;
            doors.leave(ip);
        });
    }
}
