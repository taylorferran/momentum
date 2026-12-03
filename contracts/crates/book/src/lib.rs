//! One on-chain order book for Swing and Perps (docs/contracts.md §4).
//!
//! The book lives in the raw bytes of an account: a header, then `capacity` bid slots, then
//! `capacity` ask slots. Each side is kept sorted so the best order is the last one, which makes a
//! fill at the top of the book a pop. Prices are integer ticks and sizes integer lots; what a tick
//! or a lot is worth is up to the program. The engine never moves tokens: it returns fills and
//! removed orders, and the program settles them its own way.

use bytemuck::{Pod, Zeroable};

/// "GDBOOK01", little endian. A zeroed account has magic 0 and can be initialised.
pub const MAGIC: u64 = u64::from_le_bytes(*b"GDBOOK01");
/// Resting orders per trader per side, as on Phoenix.
pub const MAX_ORDERS_PER_TRADER: u32 = 64;

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable, Debug, PartialEq, Eq)]
pub struct BookHeader {
    pub magic: u64,
    /// The market this book belongs to.
    pub market: [u8; 32],
    /// Slots per side.
    pub capacity: u32,
    pub bid_count: u32,
    pub ask_count: u32,
    pub _pad: u32,
    pub next_order_id: u64,
    /// Price of the last fill in ticks, 0 before the first.
    pub last_trade_price: u32,
    pub _pad2: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable, Debug, PartialEq, Eq)]
pub struct Order {
    /// Whoever the program says owns it: a wallet for Swing, a trader account for Perps.
    pub owner: [u8; 32],
    /// Increases with every posted order, so a lower id is older.
    pub order_id: u64,
    /// Lots still resting.
    pub lots: u64,
    /// 0 means no expiry.
    pub last_valid_slot: u64,
    pub price: u32,
    /// Program-defined (Swing: which of the four order intents; Perps: reduce-only bit).
    pub tag: u32,
}

pub const HEADER_LEN: usize = core::mem::size_of::<BookHeader>();
pub const ORDER_LEN: usize = core::mem::size_of::<Order>();

/// Account size for a book holding `capacity` orders per side.
pub const fn account_len(capacity: usize) -> usize {
    HEADER_LEN + 2 * capacity * ORDER_LEN
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    Bid,
    Ask,
}

impl Side {
    pub fn opposite(self) -> Side {
        match self {
            Side::Bid => Side::Ask,
            Side::Ask => Side::Bid,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OrderKind {
    /// Crosses what it can, rests the remainder.
    Limit,
    /// Never takes; refused if it would cross.
    PostOnly,
    /// Takes what it can (up to the price), cancels the rest.
    ImmediateOrCancel,
    /// IOC that must fill at least `min_fill_lots` (all of it when 0) or fails.
    FillOrKill,
    /// IOC with no price cap.
    Market,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SelfTrade {
    Abort,
    CancelProvide,
    DecrementTake,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BookError {
    BadAccount,
    AlreadyInitialized,
    BookFull,
    TooManyOrders,
    PostOnlyWouldCross,
    FillOrKillNotFilled,
    SelfTradeAbort,
    ZeroSize,
    BadPrice,
}

#[derive(Clone, Copy, Debug)]
pub struct NewOrder {
    pub owner: [u8; 32],
    pub side: Side,
    pub kind: OrderKind,
    /// Limit price in ticks. Ignored for `Market`.
    pub price: u32,
    pub lots: u64,
    /// FillOrKill only: the least that must fill. 0 means all of `lots`.
    pub min_fill_lots: u64,
    /// 0 means no expiry.
    pub last_valid_slot: u64,
    /// The most resting orders (and spline steps) this order may consume. 0 means no cap.
    pub match_limit: u32,
    pub self_trade: SelfTrade,
    pub tag: u32,
}

impl NewOrder {
    pub fn limit(owner: [u8; 32], side: Side, price: u32, lots: u64) -> Self {
        NewOrder {
            owner,
            side,
            kind: OrderKind::Limit,
            price,
            lots,
            min_fill_lots: 0,
            last_valid_slot: 0,
            match_limit: 0,
            self_trade: SelfTrade::CancelProvide,
            tag: 0,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Fill {
    pub maker: [u8; 32],
    /// 0 for external (spline) liquidity.
    pub maker_order_id: u64,
    pub maker_tag: u32,
    pub price: u32,
    pub lots: u64,
    /// The maker's order left the book with this fill.
    pub maker_done: bool,
    /// Filled against external liquidity (a Perps spline), not a resting order.
    pub external: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RemoveReason {
    Expired,
    SelfTrade,
    Cancelled,
}

/// An order (or part of one) that left the book without filling. `order.lots` is the part removed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Removed {
    pub side: Side,
    pub order: Order,
    pub reason: RemoveReason,
}

#[derive(Clone, Debug, Default)]
pub struct PlaceResult {
    pub fills: Vec<Fill>,
    pub removed: Vec<Removed>,
    pub filled_lots: u64,
    /// The rested remainder, if any.
    pub posted: Option<Order>,
    /// Lots of the incoming order that neither filled nor rested.
    pub cancelled_lots: u64,
}

/// One fill from external liquidity.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ExtFill {
    pub maker: [u8; 32],
    pub lots: u64,
}

/// What the program lets the engine do while matching.
pub trait MatchEnv {
    /// Whether the program can settle a fill against (or a removal of) this resting order, usually
    /// because the owner's account was passed in. Matching stops at the first order it can't touch.
    fn can_touch(&mut self, _order: &Order) -> bool {
        true
    }
    /// The best external price on the resting side, if any. External liquidity fills before FIFO
    /// orders at the same price and never ahead of a better FIFO price.
    fn ext_best(&mut self, _resting: Side) -> Option<u32> {
        None
    }
    /// Take up to `lots` of external liquidity at exactly `price`.
    fn ext_take(&mut self, _resting: Side, _price: u32, _lots: u64) -> Vec<ExtFill> {
        Vec::new()
    }
}

/// No external liquidity, every order touchable.
pub struct NoEnv;
impl MatchEnv for NoEnv {}

pub struct Book<'a> {
    pub header: &'a mut BookHeader,
    bids: &'a mut [Order],
    asks: &'a mut [Order],
}

fn split(data: &mut [u8]) -> Result<(&mut BookHeader, &mut [u8]), BookError> {
    if data.len() < account_len(1) {
        return Err(BookError::BadAccount);
    }
    let (h, rest) = data.split_at_mut(HEADER_LEN);
    let header = bytemuck::try_from_bytes_mut::<BookHeader>(h).map_err(|_| BookError::BadAccount)?;
    Ok((header, rest))
}

impl<'a> Book<'a> {
    /// Initialise a zeroed account. Capacity is whatever fits.
    pub fn init(data: &'a mut [u8], market: [u8; 32]) -> Result<Book<'a>, BookError> {
        let len = data.len();
        let (header, _) = split(data)?;
        if header.magic != 0 {
            return Err(BookError::AlreadyInitialized);
        }
        header.magic = MAGIC;
        header.market = market;
        header.capacity = ((len - HEADER_LEN) / (2 * ORDER_LEN)) as u32;
        header.next_order_id = 1;
        Self::load(data)
    }

    pub fn load(data: &'a mut [u8]) -> Result<Book<'a>, BookError> {
        let (header, rest) = split(data)?;
        if header.magic != MAGIC {
            return Err(BookError::BadAccount);
        }
        let cap = header.capacity as usize;
        if rest.len() < 2 * cap * ORDER_LEN {
            return Err(BookError::BadAccount);
        }
        let (b, a) = rest[..2 * cap * ORDER_LEN].split_at_mut(cap * ORDER_LEN);
        let bids = bytemuck::try_cast_slice_mut::<u8, Order>(b).map_err(|_| BookError::BadAccount)?;
        let asks = bytemuck::try_cast_slice_mut::<u8, Order>(a).map_err(|_| BookError::BadAccount)?;
        Ok(Book { header, bids, asks })
    }

    pub fn market(&self) -> [u8; 32] {
        self.header.market
    }

    fn count(&self, side: Side) -> usize {
        match side {
            Side::Bid => self.header.bid_count as usize,
            Side::Ask => self.header.ask_count as usize,
        }
    }

    fn set_count(&mut self, side: Side, n: usize) {
        match side {
            Side::Bid => self.header.bid_count = n as u32,
            Side::Ask => self.header.ask_count = n as u32,
        }
    }

    fn slots(&mut self, side: Side) -> &mut [Order] {
        match side {
            Side::Bid => self.bids,
            Side::Ask => self.asks,
        }
    }

    /// Orders on a side, best first.
    pub fn orders(&self, side: Side) -> impl Iterator<Item = &Order> {
        let s: &[Order] = match side {
            Side::Bid => &self.bids[..self.header.bid_count as usize],
            Side::Ask => &self.asks[..self.header.ask_count as usize],
        };
        s.iter().rev()
    }

    pub fn best(&self, side: Side) -> Option<&Order> {
        self.orders(side).next()
    }

    pub fn best_price(&self, side: Side) -> Option<u32> {
        self.best(side).map(|o| o.price)
    }

    pub fn count_owner(&self, side: Side, owner: &[u8; 32]) -> u32 {
        self.orders(side).filter(|o| &o.owner == owner).count() as u32
    }

    /// Lots resting on `side` with a price in `lo..=hi`.
    pub fn depth(&self, side: Side, lo: u32, hi: u32) -> u64 {
        self.orders(side).filter(|o| o.price >= lo && o.price <= hi).map(|o| o.lots).sum()
    }

    fn remove_at(&mut self, side: Side, i: usize) -> Order {
        let n = self.count(side);
        let s = self.slots(side);
        let o = s[i];
        s.copy_within(i + 1..n, i);
        s[n - 1] = Order::zeroed();
        self.set_count(side, n - 1);
        o
    }

    fn insert(&mut self, side: Side, o: Order) -> Result<(), BookError> {
        let n = self.count(side);
        if n >= self.header.capacity as usize {
            return Err(BookError::BookFull);
        }
        let s = self.slots(side);
        // Best is last; at one price the oldest sits nearest the end, so a new order goes before
        // every order at its own price.
        let i = match side {
            Side::Bid => s[..n].iter().position(|x| x.price >= o.price),
            Side::Ask => s[..n].iter().position(|x| x.price <= o.price),
        }
        .unwrap_or(n);
        s.copy_within(i..n, i + 1);
        s[i] = o;
        self.set_count(side, n + 1);
        Ok(())
    }

    /// Cancel one order by owner and id.
    pub fn cancel(&mut self, owner: &[u8; 32], order_id: u64) -> Option<Removed> {
        for side in [Side::Bid, Side::Ask] {
            let n = self.count(side);
            if let Some(i) = self.slots(side)[..n]
                .iter()
                .position(|o| o.order_id == order_id && &o.owner == owner)
            {
                let order = self.remove_at(side, i);
                return Some(Removed { side, order, reason: RemoveReason::Cancelled });
            }
        }
        None
    }

    /// Remove every order the predicate picks.
    pub fn cancel_where(&mut self, mut pick: impl FnMut(Side, &Order) -> bool) -> Vec<Removed> {
        let mut out = Vec::new();
        for side in [Side::Bid, Side::Ask] {
            let mut i = 0;
            while i < self.count(side) {
                let o = self.slots(side)[i];
                if pick(side, &o) {
                    let order = self.remove_at(side, i);
                    out.push(Removed { side, order, reason: RemoveReason::Cancelled });
                } else {
                    i += 1;
                }
            }
        }
        out
    }

    pub fn cancel_all(&mut self, owner: &[u8; 32]) -> Vec<Removed> {
        self.cancel_where(|_, o| &o.owner == owner)
    }

    /// Wipe both sides (Perps settlement). Owners' bookkeeping is the program's job.
    pub fn clear(&mut self) {
        let cap = self.header.capacity as usize;
        for o in self.bids[..cap].iter_mut().chain(self.asks[..cap].iter_mut()) {
            *o = Order::zeroed();
        }
        self.header.bid_count = 0;
        self.header.ask_count = 0;
    }

    /// Match an incoming order, then rest or cancel the remainder.
    ///
    /// `band` is the inclusive price range fills may happen in; matching stops at its edge.
    ///
    /// On an error the book may already be part-matched: the caller must abort (an error from a
    /// Solana instruction reverts the whole transaction, which is how both programs use this).
    pub fn place<E: MatchEnv>(
        &mut self,
        o: &NewOrder,
        slot: u64,
        band: (u32, u32),
        env: &mut E,
    ) -> Result<PlaceResult, BookError> {
        if o.lots == 0 {
            return Err(BookError::ZeroSize);
        }
        if o.kind != OrderKind::Market && o.price == 0 {
            return Err(BookError::BadPrice);
        }
        let resting = o.side.opposite();
        let crosses = |p: u32| match (o.kind, o.side) {
            (OrderKind::Market, _) => true,
            (_, Side::Bid) => p <= o.price,
            (_, Side::Ask) => p >= o.price,
        };
        let better = |a: u32, b: u32| match resting {
            Side::Ask => a.min(b),
            Side::Bid => a.max(b),
        };

        if o.kind == OrderKind::PostOnly {
            let fifo = self.best_price(resting);
            let ext = env.ext_best(resting);
            if [fifo, ext].into_iter().flatten().any(crosses) {
                return Err(BookError::PostOnlyWouldCross);
            }
        }

        let mut res = PlaceResult::default();
        let mut remaining = o.lots;
        let mut steps = 0u32;
        let limit = if o.match_limit == 0 { u32::MAX } else { o.match_limit };
        let mut ext_on = true;

        while o.kind != OrderKind::PostOnly && remaining > 0 && steps < limit {
            let fifo_p = self.best_price(resting);
            let ext_p = if ext_on { env.ext_best(resting) } else { None };
            let p = match (fifo_p, ext_p) {
                (Some(a), Some(b)) => better(a, b),
                (Some(a), None) | (None, Some(a)) => a,
                (None, None) => break,
            };
            if !crosses(p) || p < band.0 || p > band.1 {
                break;
            }
            steps += 1;

            // External liquidity fills first at the same price.
            if ext_p == Some(p) {
                let got = env.ext_take(resting, p, remaining);
                let total: u64 = got.iter().map(|f| f.lots).sum();
                if total == 0 {
                    ext_on = false;
                    continue;
                }
                for f in got {
                    let lots = f.lots.min(remaining);
                    if lots == 0 {
                        continue;
                    }
                    remaining -= lots;
                    res.filled_lots += lots;
                    res.fills.push(Fill {
                        maker: f.maker,
                        maker_order_id: 0,
                        maker_tag: 0,
                        price: p,
                        lots,
                        maker_done: false,
                        external: true,
                    });
                }
                self.header.last_trade_price = p;
                continue;
            }

            let n = self.count(resting);
            let idx = n - 1;
            let maker = self.slots(resting)[idx];
            if !env.can_touch(&maker) {
                break;
            }
            if maker.last_valid_slot != 0 && slot > maker.last_valid_slot {
                let order = self.remove_at(resting, idx);
                res.removed.push(Removed { side: resting, order, reason: RemoveReason::Expired });
                continue;
            }
            if maker.owner == o.owner {
                match o.self_trade {
                    SelfTrade::Abort => return Err(BookError::SelfTradeAbort),
                    SelfTrade::CancelProvide => {
                        let order = self.remove_at(resting, idx);
                        res.removed.push(Removed { side: resting, order, reason: RemoveReason::SelfTrade });
                    }
                    SelfTrade::DecrementTake => {
                        let d = remaining.min(maker.lots);
                        remaining -= d;
                        res.cancelled_lots += d;
                        let mut part = maker;
                        part.lots = d;
                        res.removed.push(Removed { side: resting, order: part, reason: RemoveReason::SelfTrade });
                        if d == maker.lots {
                            self.remove_at(resting, idx);
                        } else {
                            self.slots(resting)[idx].lots -= d;
                        }
                    }
                }
                continue;
            }

            let take = remaining.min(maker.lots);
            let done = take == maker.lots;
            if done {
                self.remove_at(resting, idx);
            } else {
                self.slots(resting)[idx].lots -= take;
            }
            remaining -= take;
            res.filled_lots += take;
            self.header.last_trade_price = maker.price;
            res.fills.push(Fill {
                maker: maker.owner,
                maker_order_id: maker.order_id,
                maker_tag: maker.tag,
                price: maker.price,
                lots: take,
                maker_done: done,
                external: false,
            });
        }

        if o.kind == OrderKind::FillOrKill {
            let min = if o.min_fill_lots == 0 { o.lots } else { o.min_fill_lots };
            if res.filled_lots < min {
                return Err(BookError::FillOrKillNotFilled);
            }
        }

        let rests = matches!(o.kind, OrderKind::Limit | OrderKind::PostOnly)
            && remaining > 0
            && !(o.last_valid_slot != 0 && slot > o.last_valid_slot);
        if rests {
            if self.count_owner(o.side, &o.owner) >= MAX_ORDERS_PER_TRADER {
                return Err(BookError::TooManyOrders);
            }
            let posted = Order {
                owner: o.owner,
                order_id: self.header.next_order_id,
                lots: remaining,
                last_valid_slot: o.last_valid_slot,
                price: o.price,
                tag: o.tag,
            };
            self.insert(o.side, posted)?;
            self.header.next_order_id += 1;
            res.posted = Some(posted);
        } else {
            res.cancelled_lots += remaining;
        }
        Ok(res)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: [u8; 32] = [1; 32];
    const B: [u8; 32] = [2; 32];
    const C: [u8; 32] = [3; 32];
    const OPEN: (u32, u32) = (1, u32::MAX);

    /// u64-backed so the bytes are 8-aligned, as account data is on chain.
    fn buf(cap: usize) -> Vec<u64> {
        vec![0u64; account_len(cap).div_ceil(8)]
    }

    fn book(b: &mut [u64]) -> Book<'_> {
        let bytes = bytemuck::cast_slice_mut::<u64, u8>(b);
        Book::init(bytes, [9; 32]).unwrap()
    }

    fn lim(owner: [u8; 32], side: Side, price: u32, lots: u64) -> NewOrder {
        NewOrder::limit(owner, side, price, lots)
    }

    fn with(o: NewOrder, f: impl FnOnce(&mut NewOrder)) -> NewOrder {
        let mut o = o;
        f(&mut o);
        o
    }

    #[test]
    fn price_time_priority_and_maker_price() {
        let mut b = buf(16);
        let mut bk = book(&mut b);
        bk.place(&lim(A, Side::Ask, 52, 5), 0, OPEN, &mut NoEnv).unwrap();
        bk.place(&lim(B, Side::Ask, 51, 5), 0, OPEN, &mut NoEnv).unwrap();
        bk.place(&lim(C, Side::Ask, 51, 5), 0, OPEN, &mut NoEnv).unwrap();
        assert_eq!(bk.best_price(Side::Ask), Some(51));
        let r = bk.place(&lim([4; 32], Side::Bid, 55, 12), 0, OPEN, &mut NoEnv).unwrap();
        let got: Vec<_> = r.fills.iter().map(|f| (f.maker, f.price, f.lots)).collect();
        // Best price first, oldest first at a price, filled at the resting price.
        assert_eq!(got, vec![(B, 51, 5), (C, 51, 5), (A, 52, 2)]);
        assert!(r.posted.is_none());
        assert_eq!(bk.best(Side::Ask).unwrap().lots, 3);
        assert_eq!(bk.header.last_trade_price, 52);
    }

    #[test]
    fn limit_rests_remainder_and_bids_sort() {
        let mut b = buf(16);
        let mut bk = book(&mut b);
        bk.place(&lim(A, Side::Bid, 40, 1), 0, OPEN, &mut NoEnv).unwrap();
        bk.place(&lim(B, Side::Bid, 45, 1), 0, OPEN, &mut NoEnv).unwrap();
        bk.place(&lim(C, Side::Bid, 42, 1), 0, OPEN, &mut NoEnv).unwrap();
        let prices: Vec<_> = bk.orders(Side::Bid).map(|o| o.price).collect();
        assert_eq!(prices, vec![45, 42, 40]);
        let r = bk.place(&lim(A, Side::Ask, 44, 3), 0, OPEN, &mut NoEnv).unwrap();
        assert_eq!(r.filled_lots, 1);
        assert_eq!(r.posted.unwrap().lots, 2);
        assert_eq!(bk.best_price(Side::Ask), Some(44));
    }

    #[test]
    fn order_kinds() {
        let mut b = buf(16);
        let mut bk = book(&mut b);
        bk.place(&lim(A, Side::Ask, 50, 5), 0, OPEN, &mut NoEnv).unwrap();
        // PostOnly refused when it would cross.
        let po = with(lim(B, Side::Bid, 50, 1), |o| o.kind = OrderKind::PostOnly);
        assert_eq!(bk.place(&po, 0, OPEN, &mut NoEnv).unwrap_err(), BookError::PostOnlyWouldCross);
        // IOC takes and cancels the rest.
        let ioc = with(lim(B, Side::Bid, 50, 8), |o| o.kind = OrderKind::ImmediateOrCancel);
        let r = bk.place(&ioc, 0, OPEN, &mut NoEnv).unwrap();
        assert_eq!((r.filled_lots, r.cancelled_lots, r.posted.is_none()), (5, 3, true));
        // FOK fails if it can't fill the minimum.
        bk.place(&lim(A, Side::Ask, 60, 2), 0, OPEN, &mut NoEnv).unwrap();
        let fok = with(lim(B, Side::Bid, 60, 3), |o| o.kind = OrderKind::FillOrKill);
        let mut b2 = buf(16);
        let mut other = book(&mut b2);
        other.place(&lim(A, Side::Ask, 60, 2), 0, OPEN, &mut NoEnv).unwrap();
        assert_eq!(other.place(&fok, 0, OPEN, &mut NoEnv).unwrap_err(), BookError::FillOrKillNotFilled);
        let fok2 = with(fok, |o| o.min_fill_lots = 2);
        assert_eq!(bk.place(&fok2, 0, OPEN, &mut NoEnv).unwrap().filled_lots, 2);
        // Market has no cap but respects the band.
        bk.place(&lim(A, Side::Ask, 90, 2), 0, OPEN, &mut NoEnv).unwrap();
        let mkt = with(lim(B, Side::Bid, 0, 2), |o| o.kind = OrderKind::Market);
        assert_eq!(bk.place(&mkt, 0, (1, 80), &mut NoEnv).unwrap().filled_lots, 0);
        assert_eq!(bk.place(&mkt, 0, OPEN, &mut NoEnv).unwrap().filled_lots, 2);
    }

    #[test]
    fn expiry_and_match_limit() {
        let mut b = buf(16);
        let mut bk = book(&mut b);
        bk.place(&with(lim(A, Side::Ask, 50, 1), |o| o.last_valid_slot = 10), 0, OPEN, &mut NoEnv).unwrap();
        bk.place(&lim(B, Side::Ask, 51, 1), 0, OPEN, &mut NoEnv).unwrap();
        bk.place(&lim(C, Side::Ask, 52, 1), 0, OPEN, &mut NoEnv).unwrap();
        let r = bk.place(&with(lim(C, Side::Bid, 60, 3), |o| o.match_limit = 2), 11, OPEN, &mut NoEnv).unwrap();
        // The expired order is removed (and counts as a step), then one fill, then the cap.
        assert_eq!(r.removed.len(), 1);
        assert_eq!(r.removed[0].reason, RemoveReason::Expired);
        assert_eq!(r.fills.len(), 1);
        assert_eq!(r.posted.unwrap().lots, 2);
    }

    #[test]
    fn self_trade_modes() {
        for (mode, filled, removed) in [
            (SelfTrade::CancelProvide, 2, 2u64),
            (SelfTrade::DecrementTake, 0, 2u64),
        ] {
            let mut b = buf(16);
            let mut bk = book(&mut b);
            bk.place(&lim(A, Side::Ask, 50, 2), 0, OPEN, &mut NoEnv).unwrap();
            bk.place(&lim(B, Side::Ask, 51, 2), 0, OPEN, &mut NoEnv).unwrap();
            let o = with(lim(A, Side::Bid, 51, 2), |o| {
                o.self_trade = mode;
                o.kind = OrderKind::ImmediateOrCancel
            });
            let r = bk.place(&o, 0, OPEN, &mut NoEnv).unwrap();
            assert_eq!(r.filled_lots, filled, "{mode:?}");
            assert_eq!(r.removed.iter().map(|x| x.order.lots).sum::<u64>(), removed);
        }
        let mut b = buf(16);
        let mut bk = book(&mut b);
        bk.place(&lim(A, Side::Ask, 50, 2), 0, OPEN, &mut NoEnv).unwrap();
        let o = with(lim(A, Side::Bid, 50, 1), |o| o.self_trade = SelfTrade::Abort);
        assert_eq!(bk.place(&o, 0, OPEN, &mut NoEnv).unwrap_err(), BookError::SelfTradeAbort);
    }

    #[test]
    fn per_trader_cap_and_full_book() {
        let mut b = buf(80);
        let mut bk = book(&mut b);
        for i in 0..MAX_ORDERS_PER_TRADER {
            bk.place(&lim(A, Side::Bid, 10 + i, 1), 0, OPEN, &mut NoEnv).unwrap();
        }
        assert_eq!(bk.place(&lim(A, Side::Bid, 5, 1), 0, OPEN, &mut NoEnv).unwrap_err(), BookError::TooManyOrders);
        let mut b2 = buf(2);
        let mut small = book(&mut b2);
        small.place(&lim(A, Side::Bid, 1, 1), 0, OPEN, &mut NoEnv).unwrap();
        small.place(&lim(A, Side::Bid, 2, 1), 0, OPEN, &mut NoEnv).unwrap();
        assert_eq!(small.place(&lim(A, Side::Bid, 3, 1), 0, OPEN, &mut NoEnv).unwrap_err(), BookError::BookFull);
    }

    #[test]
    fn consume_whole_book_and_cancel() {
        let mut b = buf(16);
        let mut bk = book(&mut b);
        for p in 40..50 {
            bk.place(&lim(A, Side::Bid, p, 3), 0, OPEN, &mut NoEnv).unwrap();
        }
        let id = bk.place(&lim(B, Side::Bid, 30, 1), 0, OPEN, &mut NoEnv).unwrap().posted.unwrap().order_id;
        assert!(bk.cancel(&A, id).is_none());
        assert!(bk.cancel(&B, id).is_some());
        let r = bk.place(&lim(C, Side::Ask, 1, 100), 0, OPEN, &mut NoEnv).unwrap();
        assert_eq!(r.filled_lots, 30);
        assert_eq!(r.fills.first().unwrap().price, 49);
        assert_eq!(bk.best(Side::Bid), None);
        assert_eq!(r.posted.unwrap().lots, 70);
        assert_eq!(bk.cancel_all(&C).len(), 1);
    }

    /// One fixed external level, to check spline-before-FIFO at a price and never past a better one.
    struct Ext {
        price: u32,
        lots: u64,
    }
    impl MatchEnv for Ext {
        fn ext_best(&mut self, resting: Side) -> Option<u32> {
            (resting == Side::Ask && self.lots > 0).then_some(self.price)
        }
        fn ext_take(&mut self, _: Side, price: u32, lots: u64) -> Vec<ExtFill> {
            assert_eq!(price, self.price);
            let l = lots.min(self.lots);
            self.lots -= l;
            vec![ExtFill { maker: C, lots: l }]
        }
    }

    #[test]
    fn external_liquidity_priority() {
        let mut b = buf(16);
        let mut bk = book(&mut b);
        bk.place(&lim(A, Side::Ask, 49, 1), 0, OPEN, &mut NoEnv).unwrap();
        bk.place(&lim(A, Side::Ask, 50, 5), 0, OPEN, &mut NoEnv).unwrap();
        let mut ext = Ext { price: 50, lots: 3 };
        let r = bk.place(&lim(B, Side::Bid, 50, 6), 0, OPEN, &mut ext).unwrap();
        let got: Vec<_> = r.fills.iter().map(|f| (f.external, f.price, f.lots)).collect();
        assert_eq!(got, vec![(false, 49, 1), (true, 50, 3), (false, 50, 2)]);
    }

    /// Small random check against a naive matcher: totals filled must agree.
    #[test]
    fn random_against_reference() {
        let mut seed = 0x1234_5678_u64;
        let mut rnd = |m: u64| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed % m
        };
        let mut b = buf(256);
        let mut bk = book(&mut b);
        let mut reference: Vec<(Side, u32, u64)> = Vec::new();
        for i in 0..400 {
            let side = if rnd(2) == 0 { Side::Bid } else { Side::Ask };
            let price = 40 + rnd(20) as u32;
            let lots = 1 + rnd(9);
            let owner = [(i % 7) as u8 + 10; 32];
            let o = with(lim(owner, side, price, lots), |o| o.self_trade = SelfTrade::DecrementTake);
            // Reference without self-trade handling: only compare when no self-trade could occur.
            let r = bk.place(&with(o, |o| o.owner = [i as u8; 32]), 0, OPEN, &mut NoEnv);
            let r = match r {
                Ok(r) => r,
                Err(BookError::BookFull) => break,
                Err(e) => panic!("{e:?}"),
            };
            let mut left = lots;
            let mut filled = 0;
            loop {
                let best = reference
                    .iter()
                    .enumerate()
                    .filter(|(_, x)| x.0 != side && if side == Side::Bid { x.1 <= price } else { x.1 >= price })
                    .min_by_key(|(j, x)| (if side == Side::Bid { x.1 as i64 } else { -(x.1 as i64) }, *j))
                    .map(|(j, _)| j);
                let Some(j) = best else { break };
                if left == 0 {
                    break;
                }
                let t = left.min(reference[j].2);
                reference[j].2 -= t;
                left -= t;
                filled += t;
                if reference[j].2 == 0 {
                    reference.remove(j);
                }
            }
            if left > 0 {
                reference.push((side, price, left));
            }
            assert_eq!(r.filled_lots, filled, "step {i}");
        }
    }
}
