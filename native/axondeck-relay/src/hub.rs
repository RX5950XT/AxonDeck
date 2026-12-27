//! 誰在哪個房間。一個房間一台電腦、好幾支手機；電腦還沒來，手機就先在房裡等。

use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering::Relaxed},
    },
};

use tokio::sync::mpsc;

use crate::wire::{Kind, frame};

pub type Room = [u8; 16];

/** 對方收太慢時最多幫它留多少；超過就斷線，記憶體才不會被吃光 */
const MAX_QUEUED: usize = 2 * 1024 * 1024;
const MAX_PHONES: usize = 16;
/** 沒有電腦的房間總共能佔幾個位置（任何人都能報一個不存在的房號） */
const MAX_WAITING: usize = 1000;

/// 往一條連線送東西的把手
#[derive(Clone)]
pub struct Outbox {
    queue: mpsc::UnboundedSender<Arc<[u8]>>,
    queued: Arc<AtomicUsize>,
    dead: Arc<AtomicBool>,
}

impl Outbox {
    pub fn new(queue: mpsc::UnboundedSender<Arc<[u8]>>) -> Self {
        Self { queue, queued: Arc::default(), dead: Arc::default() }
    }

    pub fn send(&self, bytes: Arc<[u8]>) {
        if self.dead() {
            return;
        }
        if self.queued.fetch_add(bytes.len(), Relaxed) + bytes.len() > MAX_QUEUED || self.queue.send(bytes).is_err() {
            self.dead.store(true, Relaxed);
        }
    }

    pub fn written(&self, bytes: usize) {
        self.queued.fetch_sub(bytes, Relaxed);
    }

    pub fn dead(&self) -> bool {
        self.dead.load(Relaxed)
    }
}

#[derive(Default)]
struct Place {
    host: Option<(u32, Outbox)>,
    phones: HashMap<u32, Outbox>,
}

#[derive(Default)]
pub struct Hub {
    places: Mutex<HashMap<Room, Place>>,
    next: AtomicU64,
    carried: AtomicU64,
}

impl Hub {
    fn ticket(&self) -> u32 {
        self.next.fetch_add(1, Relaxed) as u32
    }

    /// 同一台電腦重新連上來，舊的那條（多半已經斷了）直接換掉
    pub fn host_in(&self, room: Room, host: Outbox) -> u32 {
        let id = self.ticket();
        let mut places = self.places.lock().unwrap();
        let place = places.entry(room).or_default();
        host.send(frame(Kind::Ready, &[]));
        for (chan, phone) in &place.phones {
            // 先收掉跟舊那條的對話，再接上新的
            if place.host.is_some() {
                phone.send(frame(Kind::Waiting, &[]));
            }
            host.send(frame(Kind::Open, &[&chan.to_be_bytes()]));
            phone.send(frame(Kind::Linked, &[]));
        }
        place.host = Some((id, host));
        id
    }

    pub fn host_out(&self, room: Room, id: u32) {
        let mut places = self.places.lock().unwrap();
        let Some(place) = places.get_mut(&room) else { return };
        if place.host.as_ref().is_none_or(|(now, _)| *now != id) {
            return;
        }
        place.host = None;
        for phone in place.phones.values() {
            phone.send(frame(Kind::Waiting, &[]));
        }
        if place.phones.is_empty() {
            places.remove(&room);
        }
    }

    pub fn phone_in(&self, room: Room, phone: Outbox) -> u32 {
        let chan = self.ticket();
        let mut places = self.places.lock().unwrap();
        let empty = places.get(&room).is_none_or(|place| place.host.is_none());
        if empty && places.values().filter(|place| place.host.is_none()).map(|place| place.phones.len()).sum::<usize>() >= MAX_WAITING {
            phone.dead.store(true, Relaxed);
            return chan;
        }
        let place = places.entry(room).or_default();
        if place.phones.len() >= MAX_PHONES {
            phone.dead.store(true, Relaxed);
            return chan;
        }
        match &place.host {
            Some((_, host)) => {
                host.send(frame(Kind::Open, &[&chan.to_be_bytes()]));
                phone.send(frame(Kind::Linked, &[]));
            }
            None => phone.send(frame(Kind::Waiting, &[])),
        }
        place.phones.insert(chan, phone);
        chan
    }

    pub fn phone_out(&self, room: Room, chan: u32) {
        let mut places = self.places.lock().unwrap();
        let Some(place) = places.get_mut(&room) else { return };
        if place.phones.remove(&chan).is_none() {
            return;
        }
        match &place.host {
            Some((_, host)) => host.send(frame(Kind::Close, &[&chan.to_be_bytes()])),
            None if place.phones.is_empty() => {
                places.remove(&room);
            }
            None => {}
        }
    }

    pub fn to_phone(&self, room: Room, id: u32, body: &[u8]) {
        let places = self.places.lock().unwrap();
        let Some(place) = places.get(&room).filter(|place| place.host.as_ref().is_some_and(|(now, _)| *now == id)) else { return };
        let chan = u32::from_be_bytes(body[..4].try_into().unwrap());
        if let Some(phone) = place.phones.get(&chan) {
            self.carried.fetch_add(body.len() as u64, Relaxed);
            phone.send(frame(Kind::Data, &[&body[4..]]));
        }
    }

    pub fn to_host(&self, room: Room, chan: u32, body: &[u8]) {
        let places = self.places.lock().unwrap();
        let Some(place) = places.get(&room).filter(|place| place.phones.contains_key(&chan)) else { return };
        if let Some((_, host)) = &place.host {
            self.carried.fetch_add(body.len() as u64, Relaxed);
            host.send(frame(Kind::Data, &[&chan.to_be_bytes(), body]));
        }
    }

    /// 電腦不認得的手機：請它離開
    pub fn kick(&self, room: Room, id: u32, body: &[u8]) {
        let mut places = self.places.lock().unwrap();
        let Some(place) = places.get_mut(&room).filter(|place| place.host.as_ref().is_some_and(|(now, _)| *now == id)) else { return };
        if let Some(phone) = place.phones.remove(&u32::from_be_bytes(body.try_into().unwrap())) {
            phone.send(frame(Kind::Error, &[&[2]]));
        }
    }

    pub fn summary(&self) -> String {
        let places = self.places.lock().unwrap();
        let hosts = places.values().filter(|place| place.host.is_some()).count();
        let phones: usize = places.values().map(|place| place.phones.len()).sum();
        format!("電腦 {hosts} 台、手機 {phones} 支，累計轉送 {} MB", self.carried.load(Relaxed) / 1_048_576)
    }
}
