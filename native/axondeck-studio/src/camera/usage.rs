/// 拿鏡頭來做什麼。大家共用一顆，彼此的要求要互相讓
#[derive(Clone, Copy)]
pub enum Use {
    /// 虛擬鏡頭：畫面是給別人看的，亮度照鏡頭自己的
    #[cfg_attr(not(windows), allow(dead_code))]
    Vcam,
    /// 手勢滑鼠：要固定拍得快，手動起來才不會糊
    Steady,
    /// 扭頭跟隨：有畫面就好
    Plain,
}
