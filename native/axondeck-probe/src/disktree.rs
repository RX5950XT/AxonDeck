//! `axondeck-probe disk-tree <path> <maxMs> <maxDepth> <keep>`：磁碟空間樹，
//! 對照 `src/main/sysmon/disktree.js`。
//!
//! 列舉在 `dirlist.rs`（Windows 用相對於上層的 handle 開、64KB 一批），不跟 symlink／junction、
//! 讀不到記 incomplete。由下往上。
//! 工作執行緒固定 `available_parallelism` 條（上限 16），資料夾進同一條佇列。主執行緒只當看門狗：
//! 某一條卡在同一次列舉超過 8 秒，就把那個資料夾記成讀不到、補一條新的執行緒接手。
//! 每層留前 `keep` 個，其餘與小於根總量 1/20000 的併成「其他」；超過 `maxDepth` 只加總（`t:1`）。
//! stdout：每 200ms 一列 `P <bytes> <files> <dirs>`（一次寫整行）；最後 `J <json>`。根讀不到印 `E read`。
use crate::dirlist::{self, Entry, Place};
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};
use serde::Serialize;
const PROGRESS_MS: u64 = 200;
const RELATIVE: u64 = 20_000;
const MAX_THREADS: usize = 16;
const STUCK_MS: u64 = 8_000;
const WATCH_MS: u64 = 500;
#[derive(Serialize)]
#[cfg_attr(test, derive(Debug))]
struct Node {
    n: String,
    s: u64,
    f: u64,
    k: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    c: Vec<Node>,
    #[serde(skip_serializing_if = "is_zero")]
    t: u8,
    /// 「其他」併進去的項目數。只給第二輪修剪加總，不進 JSON。
    #[serde(skip)]
    collapsed: u64,
}
#[derive(Serialize)]
struct Report {
    root: String,
    bytes: u64,
    files: u64,
    dirs: u64,
    incomplete: bool,
    reason: String,
    ms: u64,
    tree: Node,
}
fn is_zero(value: &u8) -> bool {
    *value == 0
}
struct ScanState {
    incomplete: bool,
    reason: &'static str,
}
struct Ctx {
    bytes: AtomicU64,
    files: AtomicU64,
    dirs: AtomicU64,
    state: Mutex<ScanState>,
    max_depth: u32,
    keep: usize,
    deadline: Instant,
    started: Instant,
    last_ms: AtomicU64,
}
fn emit_line(line: &str) {
    let mut out = std::io::stdout().lock();
    let _ = write!(out, "{line}\n");
    let _ = out.flush();
}
fn dir_node(name: String, c: Vec<Node>, s: u64, f: u64, truncated: bool) -> Node {
    Node { n: name, s, f, k: "d".to_string(), c, t: u8::from(truncated), collapsed: 0 }
}
fn file_node(name: String, size: u64) -> Node {
    Node { n: name, s: size, f: 1, k: "f".to_string(), c: Vec::new(), t: 0, collapsed: 0 }
}
fn other_node(count: u64, s: u64, f: u64) -> Node {
    Node { n: format!("（其他 {count} 項）"), s, f, k: "o".to_string(), c: Vec::new(), t: 0, collapsed: count }
}
fn sum_field(nodes: &[Node], field: impl Fn(&Node) -> u64) -> u64 {
    nodes.iter().fold(0, |acc, node| acc.saturating_add(field(node)))
}
fn by_size(nodes: &mut [Node]) {
    nodes.sort_by(|a, b| b.s.cmp(&a.s).then_with(|| a.n.cmp(&b.n)));
}
/// 只留前 `keep` 個。有併掉的話回傳 true，呼叫端標 `t:1`。
fn trim_keep(mut children: Vec<Node>, keep: usize) -> (Vec<Node>, bool) {
    by_size(&mut children);
    if children.len() <= keep {
        return (children, false);
    }
    let rest = children.split_off(keep);
    let other = other_node(rest.len() as u64, sum_field(&rest, |n| n.s), sum_field(&rest, |n| n.f));
    children.push(other);
    by_size(&mut children);
    (children, true)
}
/// 子項小於整棵樹的 1/20000 就併進「其他」。`threshold` 是根目錄總量除出來的。
fn apply_threshold(node: &mut Node, threshold: u64) {
    if node.k != "d" || node.c.is_empty() {
        return;
    }
    let mut kept = Vec::new();
    let mut other_s = 0u64;
    let mut other_f = 0u64;
    let mut other_n = 0u64;
    for mut child in std::mem::take(&mut node.c) {
        if child.k == "o" {
            other_s = other_s.saturating_add(child.s);
            other_f = other_f.saturating_add(child.f);
            other_n = other_n.saturating_add(child.collapsed.max(1));
            continue;
        }
        if child.s < threshold {
            other_s = other_s.saturating_add(child.s);
            other_f = other_f.saturating_add(child.f);
            other_n = other_n.saturating_add(1);
            continue;
        }
        apply_threshold(&mut child, threshold);
        kept.push(child);
    }
    if other_n > 0 {
        kept.push(other_node(other_n, other_s, other_f));
        node.t = 1;
    }
    by_size(&mut kept);
    node.c = kept;
}
fn lock<'a, T>(mutex: &'a Mutex<T>) -> MutexGuard<'a, T> {
    mutex.lock().unwrap_or_else(|err| err.into_inner())
}
fn thread_budget() -> usize {
    thread::available_parallelism().map(|n| n.get()).unwrap_or(1).clamp(1, MAX_THREADS)
}
impl Ctx {
    fn new(max_depth: u32, keep: usize, started: Instant, max_ms: u64) -> Self {
        Self {
            bytes: AtomicU64::new(0),
            files: AtomicU64::new(0),
            dirs: AtomicU64::new(0),
            state: Mutex::new(ScanState { incomplete: false, reason: "" }),
            max_depth,
            keep,
            deadline: started + Duration::from_millis(max_ms),
            started,
            last_ms: AtomicU64::new(0),
        }
    }
    fn timed_out(&self) -> bool {
        if Instant::now() <= self.deadline {
            return false;
        }
        let mut state = lock(&self.state);
        state.incomplete = true;
        state.reason = "time";
        true
    }
    fn mark(&self, reason: &'static str) {
        let mut state = lock(&self.state);
        state.incomplete = true;
        if state.reason.is_empty() {
            state.reason = reason;
        }
    }
    /// 200ms 內只有搶到 CAS 的那一條執行緒印。stdout 鎖住後一次寫整行。
    fn progress(&self) {
        let now = u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX);
        let prev = self.last_ms.load(Ordering::Relaxed);
        if now.saturating_sub(prev) < PROGRESS_MS {
            return;
        }
        if self.last_ms.compare_exchange(prev, now, Ordering::AcqRel, Ordering::Relaxed).is_err() {
            return;
        }
        emit_line(&format!(
            "P {} {} {}",
            self.bytes.load(Ordering::Relaxed),
            self.files.load(Ordering::Relaxed),
            self.dirs.load(Ordering::Relaxed),
        ));
    }
    fn add(&self, bytes: u64, files: u64, dirs: u64) {
        self.bytes.fetch_add(bytes, Ordering::Relaxed);
        self.files.fetch_add(files, Ordering::Relaxed);
        self.dirs.fetch_add(dirs, Ordering::Relaxed);
    }
    fn outcome(&self) -> (bool, String) {
        let state = lock(&self.state);
        (state.incomplete, state.reason.to_string())
    }
}
struct Gate {
    name: String,
    depth: u32,
    rollup: bool,
    parent: Option<Arc<Gate>>,
    file_nodes: Mutex<Vec<Node>>,
    sub_nodes: Mutex<Vec<Node>>,
    sum_bytes: AtomicU64,
    sum_files: AtomicU64,
    any: AtomicBool,
    cut: AtomicBool,
    /// 還沒做完的子資料夾數。歸零的那一條執行緒負責收成節點。
    left: AtomicUsize,
}
struct Task {
    place: Place,
    gate: Arc<Gate>,
}
struct Shared {
    queue: Vec<Task>,
    idle: usize,
    out: Option<std::io::Result<Node>>,
}
/// 一條工作執行緒正在列舉哪個資料夾、上次有進展是什麼時候。看門狗拿走＝這條執行緒被放棄。
type Busy = Arc<Mutex<Option<(Instant, Arc<Gate>)>>>;
struct Pool {
    shared: Mutex<Shared>,
    wait: Condvar,
    done: Condvar,
}
fn gate(name: String, depth: u32, rollup: bool, parent: Option<Arc<Gate>>) -> Arc<Gate> {
    Arc::new(Gate {
        name, depth, rollup, parent,
        file_nodes: Mutex::new(Vec::new()), sub_nodes: Mutex::new(Vec::new()),
        sum_bytes: AtomicU64::new(0), sum_files: AtomicU64::new(0),
        any: AtomicBool::new(false), cut: AtomicBool::new(false), left: AtomicUsize::new(0),
    })
}
fn push_tasks(pool: &Pool, tasks: Vec<Task>) {
    let mut shared = lock(&pool.shared);
    // 只叫醒真的閒著的：每個資料夾都 notify_all 會讓全部執行緒搶同一把鎖
    let wake = shared.idle.min(tasks.len());
    shared.queue.extend(tasks);
    drop(shared);
    for _ in 0..wake { pool.wait.notify_one(); }
}
fn pop_task(pool: &Pool) -> Option<Task> {
    let mut shared = lock(&pool.shared);
    loop {
        if shared.out.is_some() {
            return None;
        }
        if let Some(task) = shared.queue.pop() {
            return Some(task);
        }
        shared.idle += 1;
        shared = pool.wait.wait(shared).unwrap_or_else(|err| err.into_inner());
        shared.idle -= 1;
    }
}
fn finish_root(pool: &Pool, result: std::io::Result<Node>) {
    lock(&pool.shared).out = Some(result);
    pool.wait.notify_all();
    pool.done.notify_all();
}
fn finish_dir(name: String, children: Vec<Node>, keep: usize, cut: bool) -> Node {
    let (children, trimmed) = trim_keep(children, keep);
    let bytes = sum_field(&children, |node| node.s);
    let files = sum_field(&children, |node| node.f);
    dir_node(name, children, bytes, files, cut || trimmed)
}
fn make_node(ctx: &Ctx, gate: &Gate) -> Node {
    if gate.rollup {
        let trunc = gate.any.load(Ordering::Relaxed) || gate.cut.load(Ordering::Relaxed);
        return dir_node(
            gate.name.clone(),
            Vec::new(),
            gate.sum_bytes.load(Ordering::Relaxed),
            gate.sum_files.load(Ordering::Relaxed),
            trunc,
        );
    }
    let mut children = std::mem::take(&mut *lock(&gate.file_nodes));
    children.extend(std::mem::take(&mut *lock(&gate.sub_nodes)));
    finish_dir(gate.name.clone(), children, ctx.keep, gate.cut.load(Ordering::Relaxed))
}
fn finalize(ctx: &Ctx, pool: &Pool, mut gate: Arc<Gate>) {
    loop {
        let node = make_node(ctx, &gate);
        let Some(parent) = gate.parent.clone() else {
            finish_root(pool, Ok(node));
            return;
        };
        if parent.rollup {
            parent.sum_bytes.fetch_add(node.s, Ordering::Relaxed);
            parent.sum_files.fetch_add(node.f, Ordering::Relaxed);
        } else {
            lock(&parent.sub_nodes).push(node);
        }
        if parent.left.fetch_sub(1, Ordering::AcqRel) != 1 {
            return;
        }
        gate = parent;
    }
}
fn fail_gate(ctx: &Ctx, pool: &Pool, gate: Arc<Gate>) {
    ctx.mark("read");
    gate.cut.store(true, Ordering::Relaxed);
    gate.any.store(true, Ordering::Relaxed);
    finalize(ctx, pool, gate);
}
/// 列舉一個資料夾。回傳 false＝卡太久、已經被看門狗放棄，這條執行緒該收工。
fn expand(ctx: &Ctx, pool: &Pool, busy: &Busy, task: Task) -> bool {
    let Task { place, gate: here } = task;
    if here.depth > 0 && ctx.timed_out() {
        here.cut.store(true, Ordering::Relaxed);
        finalize(ctx, pool, here);
        return true;
    }
    *lock(busy) = Some((Instant::now(), Arc::clone(&here)));
    let listed = dirlist::list(&place, || {
        if let Some(state) = lock(busy).as_mut() { state.0 = Instant::now(); }
    });
    drop(place);
    if lock(busy).take().is_none() {
        return false;
    }
    match listed {
        Ok(listed) => absorb(ctx, pool, here, listed),
        Err(err) if here.depth == 0 => finish_root(pool, Err(err)),
        Err(_) => fail_gate(ctx, pool, here),
    }
    true
}
fn text(name: std::ffi::OsString) -> String {
    name.into_string().unwrap_or_else(|raw| raw.to_string_lossy().into_owned())
}
fn absorb(ctx: &Ctx, pool: &Pool, here: Arc<Gate>, listed: dirlist::Listed) {
    if listed.failed { ctx.mark("read"); }
    here.any.store(listed.failed || !listed.items.is_empty(), Ordering::Relaxed);
    let handle = Arc::new(listed.handle);
    let (mut files, mut tasks) = (Vec::new(), Vec::new());
    let (mut bytes, mut count) = (0u64, 0u64);
    let deep = here.depth + 1 > ctx.max_depth;
    for Entry { name, dir, len } in listed.items {
        if dir {
            let child = gate(text(name.clone()), here.depth + 1, deep, Some(Arc::clone(&here)));
            tasks.push(Task { place: Place::Child(Arc::clone(&handle), name), gate: child });
            continue;
        }
        bytes = bytes.saturating_add(len);
        count += 1;
        if !here.rollup { files.push(file_node(text(name), len)); }
    }
    ctx.add(bytes, count, tasks.len() as u64);
    ctx.progress();
    here.sum_bytes.store(bytes, Ordering::Relaxed);
    here.sum_files.store(count, Ordering::Relaxed);
    *lock(&here.file_nodes) = files;
    here.left.store(tasks.len(), Ordering::Release);
    if tasks.is_empty() { finalize(ctx, pool, here); } else { push_tasks(pool, tasks); }
}
fn spawn_worker(ctx: &Arc<Ctx>, pool: &Arc<Pool>) -> Busy {
    let busy: Busy = Arc::new(Mutex::new(None));
    let (ctx, pool, mine) = (Arc::clone(ctx), Arc::clone(pool), Arc::clone(&busy));
    thread::spawn(move || {
        while let Some(task) = pop_task(&pool) {
            if !expand(&ctx, &pool, &mine, task) { return; }
        }
    });
    busy
}
/// 卡住的那條沒辦法從外面叫停，只能放著它、把資料夾記成讀不到再補一條。
fn replace_stuck(ctx: &Arc<Ctx>, pool: &Arc<Pool>, workers: &mut [Busy]) {
    for slot in workers.iter_mut() {
        let mut state = lock(slot);
        let stuck = state.as_ref().is_some_and(|(since, _)| since.elapsed() >= Duration::from_millis(STUCK_MS));
        let Some((_, gate)) = stuck.then(|| state.take()).flatten() else { continue };
        drop(state);
        *slot = spawn_worker(ctx, pool);
        if gate.depth == 0 {
            finish_root(pool, Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "read")));
        } else {
            fail_gate(ctx, pool, gate);
        }
    }
}
fn run_pool(ctx: &Arc<Ctx>, root: &Path, name: String, budget: usize) -> std::io::Result<Node> {
    let first = Task { place: Place::Root(root.to_path_buf()), gate: gate(name, 0, false, None) };
    let pool = Arc::new(Pool {
        shared: Mutex::new(Shared { queue: vec![first], idle: 0, out: None }),
        wait: Condvar::new(),
        done: Condvar::new(),
    });
    let mut workers: Vec<Busy> = (0..budget.clamp(1, MAX_THREADS)).map(|_| spawn_worker(ctx, &pool)).collect();
    loop {
        let shared = lock(&pool.shared);
        let (mut shared, _) = pool.done
            .wait_timeout_while(shared, Duration::from_millis(WATCH_MS), |shared| shared.out.is_none())
            .unwrap_or_else(|err| err.into_inner());
        if let Some(result) = shared.out.as_mut() {
            // 留一個假結果在原位：還在醒來路上的執行緒靠 `out` 有值知道該收工
            return std::mem::replace(result, Err(std::io::Error::other("done")));
        }
        drop(shared);
        replace_stuck(ctx, &pool, &mut workers);
    }
}
fn build_with(
    root: &Path,
    max_ms: u64,
    max_depth: u32,
    keep: usize,
    budget: usize,
) -> std::io::Result<Report> {
    let started = Instant::now();
    let ctx = Arc::new(Ctx::new(max_depth, keep, started, max_ms));
    let name = root.to_string_lossy().into_owned();
    let mut tree = run_pool(&ctx, root, name.clone(), budget)?;
    let threshold = tree.s / RELATIVE;
    apply_threshold(&mut tree, threshold);
    let (incomplete, reason) = ctx.outcome();
    Ok(Report {
        root: name,
        bytes: ctx.bytes.load(Ordering::Relaxed),
        files: ctx.files.load(Ordering::Relaxed),
        dirs: ctx.dirs.load(Ordering::Relaxed),
        incomplete,
        reason,
        ms: walk_ms(started),
        tree,
    })
}
fn build(root: &Path, max_ms: u64, max_depth: u32, keep: usize) -> std::io::Result<Report> {
    build_with(root, max_ms, max_depth, keep, thread_budget())
}
fn walk_ms(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}
pub fn run(args: &[String]) -> i32 {
    let [root, max_ms, max_depth, keep] = args else {
        eprintln!("usage: axondeck-probe disk-tree <path> <maxMs> <maxDepth> <keep>");
        return 2;
    };
    let max_ms = max_ms.parse().unwrap_or(180_000);
    let max_depth = max_depth.parse().unwrap_or(12);
    let keep = keep.parse().unwrap_or(200);
    match build(Path::new(root), max_ms, max_depth, keep) {
        Ok(report) => match serde_json::to_string(&report) {
            Ok(json) => emit_line(&format!("J {json}")),
            Err(_) => emit_line("E read"),
        },
        Err(_) => emit_line("E read"),
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;
    use std::path::PathBuf;

    fn folder(name: String, children: Vec<Node>) -> Node {
        let (bytes, files) = (sum_field(&children, |node| node.s), sum_field(&children, |node| node.f));
        dir_node(name, children, bytes, files, false)
    }
    /// 大小差很多的檔案與資料夾，隨便疊幾層
    fn tree() -> impl Strategy<Value = Node> {
        let size = prop_oneof![0u64..100, 1_000u64..100_000, 1_000_000u64..1_000_000_000];
        let leaf = ("[a-z]{1,4}", size).prop_map(|(name, size)| file_node(name, size));
        leaf.prop_recursive(4, 60, 8, |inner| ("[a-z]{1,4}", prop::collection::vec(inner, 0..8)).prop_map(|(name, children)| folder(name, children)))
    }
    /// 每一層：裡面加起來等於自己、由大到小、「其他」最多一項
    fn check(node: &Node, threshold: u64) -> Result<(), TestCaseError> {
        if node.k != "d" || node.c.is_empty() {
            return Ok(());
        }
        prop_assert_eq!((sum_field(&node.c, |n| n.s), sum_field(&node.c, |n| n.f)), (node.s, node.f));
        prop_assert!(node.c.windows(2).all(|pair| pair[0].s >= pair[1].s));
        let others = node.c.iter().filter(|child| child.k == "o").count();
        prop_assert!(others <= 1 && (others == 0 || node.t == 1));
        for child in node.c.iter().filter(|child| child.k != "o") {
            prop_assert!(child.s >= threshold);
            check(child, threshold)?;
        }
        Ok(())
    }

    proptest! {
        /// 只留前幾大：留下的都比併掉的大，總量一個位元組都不少
        #[test]
        fn keeping_the_biggest_loses_nothing(nodes in prop::collection::vec(tree(), 0..12), keep in 1usize..6) {
            let (bytes, files, count) = (sum_field(&nodes, |n| n.s), sum_field(&nodes, |n| n.f), nodes.len());
            let mut sizes: Vec<u64> = nodes.iter().map(|n| n.s).collect();
            sizes.sort_unstable_by(|a, b| b.cmp(a));
            let (out, cut) = trim_keep(nodes, keep);
            prop_assert_eq!((sum_field(&out, |n| n.s), sum_field(&out, |n| n.f)), (bytes, files));
            prop_assert_eq!(cut, count > keep);
            let kept: Vec<u64> = out.iter().filter(|n| n.k != "o").map(|n| n.s).collect();
            prop_assert_eq!(&kept[..], &sizes[..count.min(keep)]);
        }

        /// 灰塵併進「其他」：總量不變，再併一次也不變
        #[test]
        fn merging_dust_keeps_the_totals(children in prop::collection::vec(tree(), 1..8), keep in 1usize..6, relative in 1u64..RELATIVE) {
            let (children, cut) = trim_keep(children, keep);
            let mut root = folder("root".into(), children);
            root.t = u8::from(cut);
            let (bytes, threshold) = (root.s, root.s / relative);
            apply_threshold(&mut root, threshold);
            prop_assert_eq!(root.s, bytes);
            check(&root, threshold)?;
            let once = serde_json::to_string(&root).unwrap();
            apply_threshold(&mut root, threshold);
            prop_assert_eq!(serde_json::to_string(&root).unwrap(), once);
        }
    }

    struct Scratch(PathBuf);
    impl Scratch {
        fn new() -> Self {
            let id = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos();
            let dir = std::env::temp_dir().join(format!("vi-disktree-{}-{id}", std::process::id()));
            std::fs::create_dir_all(dir.join("root")).unwrap();
            std::fs::create_dir_all(dir.join("outside")).unwrap();
            Self(dir)
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            // 先拆連結再刪，就算遞迴刪除會跟著 junction 走，也碰不到外面那份
            let link = self.0.join("root/link");
            let _ = if cfg!(windows) { std::fs::remove_dir(link) } else { std::fs::remove_file(link) };
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn link_to(link: &Path, target: &Path) -> bool {
        #[cfg(windows)]
        return std::os::windows::fs::symlink_dir(target, link).is_ok()
            || std::process::Command::new("cmd").args(["/c", "mklink", "/J", &link.display().to_string(), &target.display().to_string()])
                .stdout(std::process::Stdio::null()).status().is_ok_and(|status| status.success());
        #[cfg(not(windows))]
        std::os::unix::fs::symlink(target, link).is_ok()
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(12))]
        /// 真的掃一遍：數字跟寫進去的一樣、不跟著連結走，幾條執行緒一起掃結果都一樣
        #[test]
        fn a_real_folder_adds_up(files in prop::collection::btree_map(prop::collection::vec("[a-c]", 0..4), 0usize..5_000, 1..25), depth in 1u32..4, keep in 1usize..30) {
            let scratch = Scratch::new();
            let root = scratch.0.join("root");
            let mut dirs = std::collections::BTreeSet::new();
            for (folders, size) in &files {
                std::fs::create_dir_all(root.join(folders.join("/"))).unwrap();
                std::fs::write(root.join(folders.join("/")).join("f.bin"), vec![1u8; *size]).unwrap();
                dirs.extend((1..=folders.len()).map(|n| folders[..n].to_vec()));
            }
            std::fs::write(scratch.0.join("outside/secret.bin"), vec![9u8; 5000]).unwrap();
            prop_assert!(link_to(&root.join("link"), &scratch.0.join("outside")), "這台機器建不起資料夾連結");
            let scan = |threads| {
                let mut report = build_with(&root, 30_000, depth, keep, threads).unwrap();
                report.ms = 0;
                report
            };
            let report = scan(1);
            prop_assert!(!report.incomplete, "{}", report.reason);
            let bytes = files.values().map(|size| *size as u64).sum::<u64>();
            prop_assert_eq!((report.bytes, report.files, report.dirs), (bytes, files.len() as u64, dirs.len() as u64));
            prop_assert_eq!((report.tree.s, report.tree.f), (bytes, files.len() as u64));
            check(&report.tree, 0)?;
            prop_assert!(report.tree.c.iter().all(|node| node.n != "link"));
            prop_assert_eq!(serde_json::to_string(&scan(16)).unwrap(), serde_json::to_string(&report).unwrap());
            prop_assert!(build(&root.join("missing"), 1_000, depth, keep).is_err());
        }
    }
}
