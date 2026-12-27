//! 量中繼站扛得住多少人：開 N 對「電腦＋手機」，每對照固定間隔送一包，量延遲與總流量。
//! `AXON_RELAY_KEY=… bench <host:port> <幾對> <一包幾位元組> <間隔毫秒，0＝全速> <秒數>`

use std::{sync::{Arc, atomic::{AtomicU64, Ordering::Relaxed}}, time::Duration};

use ed25519_dalek::{Signer, SigningKey};
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};
use tokio::{io::{AsyncReadExt, AsyncWriteExt}, net::TcpStream, time::{Instant, sleep}};

fn frame(kind: u8, parts: &[&[u8]]) -> Vec<u8> {
    let size = 1 + parts.iter().map(|part| part.len()).sum::<usize>();
    let mut out = (size as u32).to_be_bytes().to_vec();
    out.push(kind);
    parts.iter().for_each(|part| out.extend_from_slice(part));
    out
}

async fn read(stream: &mut (impl AsyncReadExt + Unpin)) -> std::io::Result<(u8, Vec<u8>)> {
    let size = stream.read_u32().await? as usize;
    let mut body = vec![0; size];
    stream.read_exact(&mut body).await?;
    Ok((body[0], body[1..].to_vec()))
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> std::io::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let key = std::env::var("AXON_RELAY_KEY").expect("AXON_RELAY_KEY");
    let [pairs, size, gap, seconds] = [1, 2, 3, 4].map(|at| args[at].parse::<u64>().unwrap());
    let (bytes, count, worst, total) = (Arc::new(AtomicU64::new(0)), Arc::new(AtomicU64::new(0)), Arc::new(AtomicU64::new(0)), Arc::new(AtomicU64::new(0)));
    let epoch = Instant::now();
    let mut open = 0;
    let begin = Instant::now();
    for index in 0..pairs {
        let secret = SigningKey::from_bytes(&Sha256::digest(format!("bench{index}")).into());
        let public = secret.verifying_key().to_bytes();
        let mut host = TcpStream::connect(&args[0]).await?;
        let (_, nonce) = read(&mut host).await?;
        let signature = secret.sign(&[b"axon-relay-host-v1".as_slice(), &nonce].concat()).to_bytes();
        let mut mac = Hmac::<Sha256>::new_from_slice(key.as_bytes()).unwrap();
        mac.update(b"axon-relay-key-v1");
        mac.update(&nonce);
        mac.update(&public);
        host.write_all(&frame(2, &[&public, &signature, &mac.finalize().into_bytes()])).await?;
        if read(&mut host).await?.0 != 4 {
            panic!("登記失敗");
        }
        let mut phone = TcpStream::connect(&args[0]).await?;
        read(&mut phone).await?;
        phone.write_all(&frame(3, &[&Sha256::digest(public)[..16]])).await?;
        if read(&mut phone).await?.0 != 5 {
            panic!("沒接上");
        }
        let (_, chan) = read(&mut host).await?;
        open += 1;
        let (bytes, count, worst, total) = (bytes.clone(), count.clone(), worst.clone(), total.clone());
        tokio::spawn(async move {
            while let Ok((kind, body)) = read(&mut phone).await {
                if kind != 8 { continue }
                let sent = u64::from_be_bytes(body[..8].try_into().unwrap());
                let late = epoch.elapsed().as_micros() as u64 - sent;
                bytes.fetch_add(body.len() as u64, Relaxed);
                count.fetch_add(1, Relaxed);
                total.fetch_add(late, Relaxed);
                worst.fetch_max(late, Relaxed);
            }
        });
        tokio::spawn(async move {
            let filler = vec![7u8; (size as usize).max(8) - 8];
            sleep(Duration::from_millis(index * 7 % gap.max(1))).await;
            loop {
                let now = (epoch.elapsed().as_micros() as u64).to_be_bytes();
                if host.write_all(&frame(8, &[&chan, &now, &filler])).await.is_err() { break }
                if gap > 0 { sleep(Duration::from_millis(gap)).await }
            }
        });
    }
    println!("{open} 對接上，花 {} 毫秒", begin.elapsed().as_millis());
    let (b0, c0, t0) = (bytes.load(Relaxed), count.load(Relaxed), total.load(Relaxed));
    worst.store(0, Relaxed);
    sleep(Duration::from_secs(seconds)).await;
    let sent = count.load(Relaxed) - c0;
    println!("每秒 {} 包、{:.1} Mbps，延遲平均 {:.1} 毫秒、最慢 {:.1} 毫秒", sent / seconds,
        (bytes.load(Relaxed) - b0) as f64 * 8.0 / seconds as f64 / 1e6, (total.load(Relaxed) - t0) as f64 / sent.max(1) as f64 / 1000.0, worst.load(Relaxed) as f64 / 1000.0);
    Ok(())
}
