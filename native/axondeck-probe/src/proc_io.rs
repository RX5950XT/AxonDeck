//! `axondeck-probe proc-io`（只有 macOS）：每個程式的執行緒數、實際佔用的記憶體與開跑以來的磁碟讀寫量。
//! `ps` 給不出這些；記憶體用 `phys_footprint`，跟「活動監視器」同一個數字。
//! 一行一個 `pid threads footprint read written`；別的帳號的程式系統不給看，直接略過。

use std::ffi::c_int;
use std::mem::{size_of, zeroed};

fn pids() -> Vec<c_int> {
    // SAFETY：第一次只問數量；第二次的位元組長度就是緩衝區大小
    unsafe {
        let count = libc::proc_listallpids(std::ptr::null_mut(), 0).max(0) as usize + 64;
        let mut list: Vec<c_int> = vec![0; count];
        let got = libc::proc_listallpids(list.as_mut_ptr().cast(), (count * size_of::<c_int>()) as c_int);
        list.truncate(got.max(0) as usize);
        list
    }
}

pub fn run() -> i32 {
    let mut out = String::new();
    for pid in pids().into_iter().filter(|p| *p > 0) {
        // SAFETY：兩個結構都是純數字，系統只寫入我們給的大小
        let (usage, task) = unsafe {
            let mut usage: libc::rusage_info_v2 = zeroed();
            if libc::proc_pid_rusage(pid, libc::RUSAGE_INFO_V2, (&raw mut usage).cast()) != 0 {
                continue;
            }
            let mut task: libc::proc_taskinfo = zeroed();
            let size = size_of::<libc::proc_taskinfo>() as c_int;
            let got = libc::proc_pidinfo(pid, libc::PROC_PIDTASKINFO, 0, (&raw mut task).cast(), size);
            (usage, (got == size).then_some(task))
        };
        out.push_str(&format!(
            "{pid} {} {} {} {}\n",
            task.map_or(0, |t| t.pti_threadnum),
            usage.ri_phys_footprint,
            usage.ri_diskio_bytesread,
            usage.ri_diskio_byteswritten
        ));
    }
    print!("{out}");
    0
}
