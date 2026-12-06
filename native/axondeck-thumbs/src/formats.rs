//! 副檔名 → 類別：跟播放器、編輯器同一份清單（src/main/*-formats.json）。
use serde_json::Value;
use std::sync::OnceLock;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Group { Image, Video, Audio, Text }

pub struct Kind { pub group: Group, pub name: &'static str }

/// 第一份是媒體（依類別分組），其餘都是文字
fn lists() -> &'static [Value] {
    static LISTS: OnceLock<Vec<Value>> = OnceLock::new();
    LISTS.get_or_init(|| {
        [
            include_str!("../../../src/main/media-formats.json"),
            include_str!("../../../src/main/editor-formats.json"),
            include_str!("../../../src/main/editor-open-with.json"),
        ].iter().map(|text| serde_json::from_str(text).unwrap_or(Value::Null)).collect()
    })
}

fn media_group(name: &str) -> Group {
    match name { "image" => Group::Image, "video" => Group::Video, "audio" => Group::Audio, _ => Group::Text }
}

/// `ext` 不含點、小寫
pub fn kind(ext: &str) -> Option<Kind> {
    for (index, list) in lists().iter().enumerate() {
        let Some(map) = list.as_object() else { continue };
        for (name, items) in map {
            if !items.as_array().is_some_and(|items| items.iter().any(|item| item.as_str() == Some(ext))) { continue; }
            let name = name.as_str();
            let group = if index == 0 { media_group(name) } else { Group::Text };
            return Some(Kind { group, name });
        }
    }
    None
}
