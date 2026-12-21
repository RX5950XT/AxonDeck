//! 兩件改系統音訊設定的事：護住預設裝置、替虛擬麥克風改名。
//!
//! 裝虛擬音源線時 Windows 常把它設成預設喇叭／麥克風，使用者會突然沒聲音。
//! 安裝前記下原本的預設，裝完若被換成虛擬線就換回來。
//!
//! 改預設裝置沒有公開 API；`IPolicyConfig` 是各家音量工具（EarTrumpet、SoundSwitch）共用的做法。

use std::mem::ManuallyDrop;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use serde_json::json;
use windows::Win32::Media::Audio::*;
use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_DeviceDesc;
use windows::Win32::Foundation::PROPERTYKEY;
use windows::Win32::System::Com::StructuredStorage::{PROPVARIANT, PROPVARIANT_0, PROPVARIANT_0_0, PROPVARIANT_0_0_0};
use windows::Win32::System::Variant::VT_LPWSTR;
use windows::Win32::System::Com::{CLSCTX_ALL, CoCreateInstance};
use windows::core::{BOOL, GUID, HRESULT, HSTRING, IUnknown, IUnknown_Vtbl, PCWSTR, PWSTR, interface};

use super::devices::{self, Endpoint};
use super::stream::Com;
use crate::engine_io::{commands, emit};

const POLICY_CONFIG_CLIENT: GUID = GUID::from_u128(0x870af99c_171d_4f9e_af0d_e63df40c2bc9);
/// 裝置是裝完才陸續冒出來的，多看幾秒
const WATCH: Duration = Duration::from_secs(6);

#[interface("f8679f50-850a-41cf-9c72-430f290290c8")]
unsafe trait IPolicyConfig: IUnknown {
    // 沒用到的也要列：順序就是它在介面裡的位置
    fn get_mix_format(&self) -> HRESULT;
    fn get_device_format(&self) -> HRESULT;
    fn reset_device_format(&self) -> HRESULT;
    fn set_device_format(&self) -> HRESULT;
    fn get_processing_period(&self) -> HRESULT;
    fn set_processing_period(&self) -> HRESULT;
    fn get_share_mode(&self) -> HRESULT;
    fn set_share_mode(&self) -> HRESULT;
    fn get_property_value(&self) -> HRESULT;
    fn set_property_value(&self, id: PCWSTR, fx_store: BOOL, key: *const PROPERTYKEY, value: *const PROPVARIANT) -> HRESULT;
    fn set_default_endpoint(&self, id: PCWSTR, role: ERole) -> HRESULT;
}

fn current(flow: EDataFlow, role: ERole) -> Option<Endpoint> {
    let device = unsafe { devices::enumerator().ok()?.GetDefaultAudioEndpoint(flow, role) }.ok()?;
    devices::describe(&device).ok()
}

fn policy() -> Result<IPolicyConfig> {
    unsafe { CoCreateInstance(&POLICY_CONFIG_CLIENT, None, CLSCTX_ALL) }.context("IPolicyConfig")
}

/// 跟「聲音」控制台裡改裝置名稱是同一件事，不用系統管理員；括號裡的驅動名稱保留原廠的。
fn rename(policy: &IPolicyConfig, endpoint: &Endpoint, name: &str) -> Result<()> {
    let (id, text) = (HSTRING::from(&endpoint.id), HSTRING::from(name));
    // 裝置名稱要存成 LPWSTR（`PROPVARIANT::from` 給的是 BSTR）；字串是借的，不能讓它去釋放
    let value = ManuallyDrop::new(PROPVARIANT {
        Anonymous: PROPVARIANT_0 {
            Anonymous: ManuallyDrop::new(PROPVARIANT_0_0 {
                vt: VT_LPWSTR,
                Anonymous: PROPVARIANT_0_0_0 { pwszVal: PWSTR(text.as_ptr().cast_mut()) },
                ..Default::default()
            }),
        },
    });
    unsafe { policy.set_property_value(PCWSTR(id.as_ptr()), false.into(), &PKEY_Device_DeviceDesc, &*value) }.ok().context("renaming endpoint")
}

/// 把剛裝好的虛擬音源線改成使用者認得的名字。
pub fn name_cable() -> Result<()> {
    let _com = Com::start()?;
    let cable = devices::find_cable()?.context("no virtual cable")?;
    let policy = policy()?;
    rename(&policy, &cable.render, "AxonDeck 內部線路")?;
    rename(&policy, &cable.capture, "AxonDeck 麥克風")
}

/// 記住現在的預設 → 回報 `ready` → 等 stdin 關閉（安裝結束）→ 被換掉的換回來。
pub fn guard() -> Result<()> {
    let _com = Com::start()?;
    let slots = [eRender, eCapture].into_iter().flat_map(|flow| [eConsole, eMultimedia, eCommunications].map(|role| (flow, role)));
    let before: Vec<_> = slots.filter_map(|(flow, role)| current(flow, role).map(|e| (flow, role, e.id))).collect();
    let inbox = commands();
    emit(json!({ "type": "ready" }));
    while inbox.recv().is_ok() {}
    let policy = policy()?;
    let started = Instant::now();
    while started.elapsed() < WATCH {
        for (flow, role, id) in &before {
            // 只救「被虛擬線搶走」的情況；使用者自己剛好換了耳機就別動
            if current(*flow, *role).is_some_and(|now| now.id != *id && now.name.contains("VB-Audio")) {
                unsafe { policy.set_default_endpoint(PCWSTR(HSTRING::from(id).as_ptr()), *role) }.ok()?;
            }
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    Ok(())
}
