//! 原生版面與繪圖；畫面優先，進階操作放在更多與 F1。
use crate::*;

impl State {
    pub fn toolbar_height(&self) -> i32 {
        if self.chrome_hidden || self.clean_view || self.show_help || self.files.is_empty() { 0 } else { self.paint.px(if self.category == "image" { 60 } else { 96 }) }
    }
    /// 現在看到的大小是原圖的幾倍；尺寸還沒回來就先不顯示。
    pub fn zoom_label(&self) -> String {
        let (Some(w),Some(h)) = (self.video["w"].as_f64(),self.video["h"].as_f64()) else { return String::new(); };
        let (w,h) = if self.rotate % 180 == 0 { (w,h) } else { (h,w) };
        let mut area = RECT::default(); unsafe { let _ = GetClientRect(self.surface, &mut area); }
        let fit = if self.actual { 1. } else { (area.right as f64/w.max(1.)).min(area.bottom as f64/h.max(1.)) };
        format!("{}%",(fit*2f64.powf(self.zoom)*100.).round())
    }
    pub fn layout(&self) {
        let mut controls=Vec::with_capacity(self.controls.len()+1);
        let mut move_control=|hwnd,area,show|controls.push((hwnd,area,show));
        let mut area = RECT::default(); unsafe { let _ = GetClientRect(self.hwnd, &mut area); }
        let p = |n| self.paint.px(n); let width = area.right; let height = area.bottom;
        let queue = self.queue_width(width);
        let content = width - queue; let image = self.category == "image"; let video = self.category == "video";
        let stage = rect(0, 0, content, (height-self.toolbar_height()).max(1));
        let cover = self.cover_rect(stage);
        let has_art = self.tracks.iter().any(|t| t["type"] == "video");
        move_control(self.surface, if self.category == "audio" { cover } else { stage }, self.loaded && !self.error && !self.show_help && !self.files.is_empty() && (self.category != "audio" || has_art));
        let visible = self.toolbar_height() > 0; let mid = height - p(if image { 30 } else { 34 });
        let slot = |x: i32, size: i32| rect(x, mid-p(size)/2, p(size), p(size));
        for (id, offset) in [(MORE, 50), (FULL, 88), (LIST, 126)] { move_control(self.get(id), slot(content-p(offset), 36), visible); }
        for id in [HELP, STATUS] { move_control(self.get(id), rect(0,0,p(32),p(32)), false); }
        // 空白與錯誤畫面中間的「開啟檔案」；平常從選單或 Ctrl+O 開
        let empty = !self.show_help && !self.clean_view && (self.error || self.files.is_empty());
        move_control(self.get(OPEN), rect((content-p(132))/2, (stage.bottom+p(120))/2, p(132), p(40)), empty);
        let wide = content >= p(700); let zoom = content >= p(780); let extra = content >= p(520); let shown = visible && !self.error;
        if image {
            // 中間是「上一張 3／5 下一張」；右側工具多，窄視窗就往左讓
            let center = (content/2).min(content-p(if zoom { 454 } else if extra { 330 } else { 236 }));
            move_control(self.get(PREV), slot(center-p(68),36), visible); move_control(self.get(NEXT), slot(center+p(32),36), visible);
            move_control(self.get(PLAY), slot(content-p(164),36), shown);
            let fitted = !self.actual && self.zoom == 0.;
            move_control(self.get(FIT), slot(content-p(210),36), shown && extra && !fitted);
            move_control(self.get(ACTUAL), slot(content-p(210),36), shown && extra && fitted);
            move_control(self.get(ROTATE), slot(content-p(248),36), shown && extra);
            move_control(self.get(ZOOM_IN), slot(content-p(294),36), shown && zoom); move_control(self.get(ZOOM_OUT), slot(content-p(382),36), shown && zoom);
        } else {
            let center = content/2;
            for (id, x, size) in [(PREV,center-p(66),36),(PLAY,center-p(23),46),(NEXT,center+p(30),36)] { move_control(self.get(id), slot(x,size), visible); }
            for id in [FIT,ACTUAL,ROTATE,ZOOM_IN,ZOOM_OUT] { move_control(self.get(id), slot(0,36), false); }
        }
        move_control(self.get(SHUFFLE), slot(content/2-p(106),36), visible && !image && wide);
        move_control(self.get(REPEAT), slot(content/2+p(70),36), visible && !image && wide);
        move_control(self.get(SEEK), rect(p(64), height-p(88), content-p(128), p(26)), visible && !image);
        move_control(self.get(MUTE), slot(p(14),36), visible && !image);
        move_control(self.get(VOLUME), rect(p(52), mid-p(14), p(96), p(28)), visible && !image && content >= p(560));
        move_control(self.get(SUBS), slot(content-p(164),36), visible && video && extra);
        move_control(self.get(SPEED), rect(content-p(if video { 216 } else { 178 }), mid-p(18), p(50), p(36)), visible && !image && content >= p(600));
        let panel = self.show_queue && !self.clean_view;
        move_control(self.get(QUEUE), rect(content+p(8), p(104), queue-p(12), (height-p(112)).max(1)), panel);
        move_control(self.get(QUEUE_SEARCH),rect(content+p(48),p(65),queue-p(72),p(22)),panel);
        for (id, offset) in [(QUEUE_CLOSE,44),(QUEUE_REMOVE,80),(QUEUE_ADD,116)] { move_control(self.get(id),rect(width-p(offset),p(12),p(34),p(34)),panel); }
        move_controls(&controls);
        for id in [PREV,NEXT,PLAY,FIT,ACTUAL,ROTATE,ZOOM_OUT,ZOOM_IN,SEEK] {
            let enabled = if id == PREV || id == NEXT { self.files.len()>1 } else if id == SEEK { self.duration>0. } else { self.loaded && !self.error };
            unsafe { if IsWindowEnabled(self.get(id)).as_bool()!=enabled { let _=EnableWindow(self.get(id),enabled); } }
        }
        self.redraw();
    }
    pub fn redraw_time(&self) {
        if self.toolbar_height()==0 || self.category=="image" { return; }
        let mut area=RECT::default(); unsafe { let _=GetClientRect(self.hwnd,&mut area); }
        area.right-=self.queue_width(area.right); area.top=area.bottom-self.paint.px(88); area.bottom=area.top+self.paint.px(26);
        unsafe { let _=InvalidateRect(Some(self.hwnd),Some(&area),false); }
    }
    /// 音樂封面：置中，下面留給歌名、演出者、專輯
    pub fn cover_rect(&self, stage: RECT) -> RECT {
        let p = |n| self.paint.px(n); let width = stage.right-stage.left; let height = stage.bottom-stage.top;
        let size = p(320).min(height-p(190)).min(width-p(80)).max(p(96));
        rect(stage.left+(width-size)/2, stage.top+((height-size-p(112))/2).max(p(12)), size, size)
    }
    pub fn draw(&self) {
        unsafe {
            let mut paint = PAINTSTRUCT::default(); let dc = BeginPaint(self.hwnd, &mut paint);
            let mut area = RECT::default(); let _ = GetClientRect(self.hwnd, &mut area);
            let r = paint.rcPaint;
            let memory = CreateCompatibleDC(Some(dc)); let bitmap = CreateCompatibleBitmap(dc,(r.right-r.left).max(1),(r.bottom-r.top).max(1));
            let _ = SetViewportOrgEx(memory,-r.left,-r.top,None);
            let old = SelectObject(memory, bitmap.into()); self.render(memory);
            let _ = BitBlt(dc,r.left,r.top,r.right-r.left,r.bottom-r.top,Some(memory),r.left,r.top,SRCCOPY);
            SelectObject(memory, old); let _ = DeleteObject(bitmap.into()); let _ = DeleteDC(memory);
            let _ = EndPaint(self.hwnd, &paint);
        }
    }
    pub fn render(&self, dc: HDC) {
        let mut area = RECT::default(); unsafe { let _ = GetClientRect(self.hwnd, &mut area); }
        self.paint.base(dc, &area); let p = |n| self.paint.px(n);
        let queue = self.queue_width(area.right); let content = area.right-queue;
        let filename = self.current().and_then(Path::file_name).map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "AxonDeck 媒體".into());
        let title = self.tag("title").unwrap_or(&filename);
        let image = self.category == "image";
        let stage = rect(0,0,content,area.bottom-self.toolbar_height());
        if self.category == "audio" && !self.error && !self.show_help && !self.files.is_empty() {
            let cover = self.cover_rect(stage); let line = |y,h| rect(p(32),cover.bottom+p(y),content-p(64),p(h));
            if !self.tracks.iter().any(|t| t["type"] == "video") { self.paint.album(dc, cover, "\u{e8d6}"); }
            self.paint.center(dc, title, line(22,32), self.paint.heading, self.paint.text_color());
            let by: Vec<&str> = [self.tag("artist"),self.tag("album")].into_iter().flatten().filter(|t| !t.is_empty()).collect();
            self.paint.center(dc, &if by.is_empty() { "本機音樂".to_owned() } else { by.join("　·　") }, line(60,24), self.paint.normal, self.paint.muted());
        }
        if (self.error || self.files.is_empty()) && !self.show_help {
            let middle = stage.bottom/2; let line = |y,h| rect(p(32),middle+p(y),content-p(64),p(h));
            self.paint.album(dc, rect((content-p(88))/2,middle-p(136),p(88),p(88)), if self.error { "\u{e783}" } else { "\u{e8b9}" });
            self.paint.center(dc, if self.error { "這個檔案打不開" } else { "拖一個檔案進來" }, line(-28,36), self.paint.heading, self.paint.text_color());
            self.paint.center(dc, if self.error { &self.status } else { "圖片、影片、音樂都可以" }, line(12,28), self.paint.normal, self.paint.muted());
        } else if !self.loaded && !self.show_help && self.category != "audio" {
            self.paint.center(dc,&self.status,rect(p(32),stage.bottom/2-p(16),content-p(64),p(32)),self.paint.normal,self.paint.muted());
        }
        if self.toolbar_height() > 0 {
            if !image {
                let y = area.bottom-p(88);
                self.paint.center(dc, &clock(self.scrub_time.unwrap_or(self.time)), rect(p(6),y,p(58),p(26)), self.paint.small,if self.scrub_time.is_some() { self.paint.accent() } else { self.paint.muted() });
                self.paint.center(dc, &self.duration_label(), rect(content-p(64),y,p(58),p(26)),self.paint.small,if self.remaining { self.paint.accent() } else { self.paint.muted() });
            } else {
                let y = area.bottom-p(48); let zoom = content >= p(780);
                let center = (content/2).min(content-p(if zoom { 454 } else if content >= p(520) { 330 } else { 236 }));
                self.paint.center(dc,&format!("{} / {}",self.index+1,self.files.len()),rect(center-p(32),y,p(64),p(36)),self.paint.normal,self.paint.text_color());
                if zoom { self.paint.center(dc,&self.zoom_label(),rect(content-p(346),y,p(52),p(36)),self.paint.small,self.paint.text_color()); }
                let size = match (self.video["w"].as_i64(),self.video["h"].as_i64()) { (Some(w),Some(h)) => format!("{w} × {h}"), _ => String::new() };
                let detail = if self.slideshow { format!("每 {} 秒換一張",self.slide_interval) } else { size };
                self.paint.text(dc, &detail, rect(p(20),y,center-p(68)-p(28),p(36)),self.paint.small,self.paint.muted());
            }
        }
        if self.show_queue && !self.clean_view {
            self.paint.fill(dc, rect(content,0,queue,area.bottom),self.paint.surface());
            self.paint.text(dc,if image { "同資料夾的圖片" } else { "播放清單" },rect(content+p(18),p(12),queue-p(140),p(20)),self.paint.normal,self.paint.text_color());
            let count=if self.queue_query.is_empty() { format!("{} 個檔案",self.files.len()) } else { format!("找到 {} 個",self.queue_indices.len()) };
            self.paint.text(dc,&count,rect(content+p(18),p(32),queue-p(140),p(18)),self.paint.small,self.paint.muted());
            self.paint.round(dc,rect(content+p(12),p(58),queue-p(24),p(36)),palette().hover(),10);
            self.paint.center(dc,"\u{e721}",rect(content+p(18),p(58),p(28),p(36)),self.paint.glyphs,self.paint.muted());
            if self.queue_indices.is_empty() { self.paint.center(dc,if self.files.is_empty() { "把檔案拖進來，或按 ＋ 加入" } else { "沒有符合的檔案" },rect(content+p(18),p(130),queue-p(36),p(28)),self.paint.small,self.paint.muted()); }
        }
        if self.show_help { self.help(dc, rect(stage.left,stage.top,stage.right-stage.left,area.bottom-stage.top-p(8))); }
    }
    fn help(&self, dc: HDC, area: RECT) {
        let p = |n| self.paint.px(n);
        let rows: &[(&str,&str)] = if self.category == "image" {
            &[("上一張 / 下一張","←　→"),("自動輪播","Space"),("暫停動畫","P"),("放大 / 縮小","滾輪"),("適合視窗 / 原始大小","0　1"),("向右旋轉","R"),("第一張 / 最後一張","Home　End")]
        } else {
            &[("播放 / 暫停","Space"),("前後 5 秒（加 Shift 是 30 秒）","←　→"),("音量 / 靜音","↑　↓　M"),("慢 / 快 / 恢復原速","[　]　Backspace"),("上一個 / 下一個","PageUp　PageDown"),("循環 / 隨機","R　L"),("跳到 0%～90%","0 – 9"),("逐格","，　．"),("字幕：開關 / 換一個 / 調時間","V　C　J　K"),("換音軌","A")]
        };
        let rows: Vec<_> = rows.iter().chain([("全螢幕 / 離開","F　Esc"),("開啟 / 清單 / 搜尋","Ctrl + O　L　F"),("視窗置頂 / 純畫面","Ctrl + T　H"),("儲存畫面","S"),("關閉這個說明","F1")].iter()).collect();
        let width = p(560).min(area.right-area.left-p(48)); let x = area.left+(area.right-area.left-width)/2;
        let step = ((area.bottom-area.top-p(84))/rows.len() as i32).clamp(p(20),p(38));
        let top = area.top+((area.bottom-area.top-p(60)-step*rows.len() as i32)/2).max(p(8));
        self.paint.text(dc,"快捷鍵",rect(x,top,width,p(36)),self.paint.heading,self.paint.text_color());
        for (i,(label,keys)) in rows.iter().enumerate() {
            let y = top+p(48)+step*i as i32;
            if i > 0 { self.paint.fill(dc,rect(x,y,width,1),self.paint.line()); }
            self.paint.text(dc,label,rect(x,y,width*3/5,step),self.paint.normal,self.paint.text_color());
            self.paint.write(dc,keys,rect(x+width*3/5,y,width*2/5,step),self.paint.normal,self.paint.accent(),DT_RIGHT);
        }
    }
}
