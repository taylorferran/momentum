import test from 'node:test'
import assert from 'node:assert/strict'
import { parseWorldName, parsePolymarketSlug, parseTitle } from '../lib/matching/match'
import { averageCost, readFill, type Fill, type WorldTx } from '../lib/adapters/world'
import { parseScore } from '../lib/adapters/jupiter'

const teams = (n: string) => {
  const p = parseWorldName(n)
  return p && (p.kind === 'total'
    ? `${p.league} ${p.away.code}@${p.home.code} ${p.line} ${p.side}`
    : `${p.league} ${p.team.code} ${p.kind} ${p.line} ${p.side}`)
}

// Names read from mainnet on 2026-12-01.
test('World names resolve to one team in one league', () => {
  assert.equal(teams('BUF@NYJ Over 50.5 (Yes)'), 'nfl buf@nyj 50.5 yes')
  assert.equal(teams('STL@NAS Over 3.5 (Yes)'), 'nhl stl@nsh 3.5 yes')
  // The same codes are an NFL and an NHL game; the line says which.
  assert.equal(teams('CHI@DET Over 4.5 (Yes)'), 'nhl chi@det 4.5 yes')
  assert.equal(teams('CHI@DET Over 57.5 (No)'), 'nfl chi@det 57.5 no')
  assert.equal(teams('KC Chiefs -6.5 (Yes)'), 'nfl kc spread -6.5 yes')
  assert.equal(teams('LA Rams (Yes)'), 'nfl lar winner null yes')
  assert.equal(teams('CAR Panthers -3.5 (Yes)'), 'nfl car spread -3.5 yes')
  assert.equal(teams('FLA Panthers (Yes)'), 'nhl fla winner null yes')
  assert.equal(teams('WIN Jets -1.5 (Yes)'), 'nhl wpg spread -1.5 yes')
  assert.equal(teams('NYJ Jets -8.5 (Yes)'), 'nfl nyj spread -8.5 yes')
  assert.equal(teams('COL Blue Jackets (Yes)'), 'nhl cbj winner null yes')
  assert.equal(teams('SA Spurs (Yes)'), 'nba sas winner null yes')
  assert.equal(teams('SF 49ers (Yes)'), 'nfl sf winner null yes')
  assert.equal(teams('Tottenham Hotspur (Yes)'), 'epl tot winner null yes')
})

test('everything else World lists is left alone', () => {
  const others = [
    'BTC Up', 'Above 5.5% (Yes)', 'Pensacola Christian College Eagles (Yes)', 'Tulane (Yes)', 'Washington (Yes)',
    'Rennes (Yes)', 'Alexander Albon wins DC26', 'Donald Trump (Yes)', 'XXX Panthers (Yes)', '',
  ]
  for (const n of others) assert.equal(parseWorldName(n), null, n)
})

const M = { yesMint: 'YES', noMint: 'NO' }
const CASH = 'CASHx9KJUStyftLFWGvEVf59SGeG9sh5FfcnZMVPCASH'

function tx(changes: Record<string, Record<string, number>>, signer = 'user', err: unknown = null): WorldTx {
  return {
    blockTime: 1796040000,
    transaction: { message: { accountKeys: [{ pubkey: signer, signer: true }, { pubkey: 'maker', signer: false }] } },
    meta: {
      err,
      preTokenBalances: [],
      postTokenBalances: Object.entries(changes).flatMap(([owner, d]) =>
        Object.entries(d).map(([mint, n]) => ({ mint, owner, uiTokenAmount: { amount: String(Math.round(n * 1e6)) } }))),
    },
  }
}

// The balance changes of a real Newcastle United fill on mainnet.
const buy = tx({
  vault: { [CASH]: 10.840513 },
  fee1: { [CASH]: 0.283799 },
  fee2: { [CASH]: 0.028379 },
  fee3: { [CASH]: 0.01644 },
  user: { [CASH]: -5.0016, YES: 10.840513 },
  maker: { [CASH]: -6.167531, NO: 10.840513 },
})

test('a fill gives the price before fees and what the trader paid', () => {
  const f = readFill(buy, M)!
  assert.ok(Math.abs(f.yesPrice - 0.4311) < 0.0005)
  assert.equal(f.trader, 'user')
  assert.ok(Math.abs(f.dollars + 5.0016) < 1e-6)
  assert.equal(f.side, 'yes')
})

test('NO buys, inventory fills and sells read the right way round', () => {
  const no = readFill(tx({ vault: { [CASH]: 10 }, user: { [CASH]: -4, NO: 10 }, maker: { [CASH]: -6, YES: 10 } }), M)!
  assert.ok(Math.abs(no.yesPrice - 0.6) < 1e-9 && no.side === 'no')
  const stock = readFill(tx({ user: { [CASH]: -3, YES: 10 }, maker: { [CASH]: 3, YES: -10 } }), M)!
  assert.ok(Math.abs(stock.yesPrice - 0.3) < 1e-9)
  const sell = readFill(tx({ vault: { [CASH]: -10 }, user: { [CASH]: 7, YES: -10 }, maker: { [CASH]: 3, NO: -10 } }), M)!
  assert.ok(Math.abs(sell.yesPrice - 0.7) < 1e-9 && sell.shares === -10)
})

test('anything unclear is not priced', () => {
  assert.equal(readFill(tx({ user: { YES: 10, [CASH]: -3 } }, 'someone-else'), M), null)
  assert.equal(readFill(tx({ user: { YES: 10, NO: 10, [CASH]: -10 }, vault: { [CASH]: 10 } }), M), null, 'minting a set is not a trade')
  assert.equal(readFill(tx({ user: { YES: 10 }, maker: { YES: -10 } }), M), null, 'a transfer has no price')
  assert.equal(readFill({ ...buy!, meta: { ...buy!.meta!, err: { x: 1 } } }, M), null)
  assert.equal(readFill(null, M), null)
})

test('cost is known only when the trades add up to the balance', () => {
  const f = (shares: number, dollars: number): Fill => ({ yesPrice: 0.5, trader: 'user', side: 'yes', shares, dollars, at: 0 })
  assert.equal(averageCost([f(10, -5)], 'yes', 10), 5)
  assert.equal(averageCost([f(10, -5), f(10, -7), f(-10, 8)], 'yes', 10), 6)
  assert.equal(averageCost([f(10, -5)], 'yes', 25), null, 'shares arrived some other way')
  assert.equal(averageCost([f(10, 0)], 'yes', 10), null, 'paid in SOL')
  assert.equal(averageCost([], 'yes', 10), null)
})

test('soccer: home side first, and scores the other way round', () => {
  const p = parsePolymarketSlug('epl-new-mun-2026-12-02')!
  assert.deepEqual([p.home.code, p.away.code], ['new', 'mun'])
  assert.deepEqual(parseTitle('epl', 'Newcastle United vs Manchester United')!.map((t) => t.code), ['new', 'mun'])
  assert.deepEqual(parseTitle('nhl', 'Carolina Hurricanes @ New York Rangers')!.map((t) => t.code), ['car', 'nyr'])
  const s = parseScore({ eventId: 'x', leagueAbbreviation: 'epl', score: '2-1', live: true })
  assert.deepEqual([s.score?.home, s.score?.away], [2, 1])
})
