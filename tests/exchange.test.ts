// SpotExchange parsing: a filled resting stop must book the real commission.
import { test, expect } from 'bun:test'
process.env.DB_PATH = ':memory:'
process.env.MODE = 'test'
process.env.NO_WORKER = '1'
process.env.ACCESS_TOKEN = 'test-token'

test('a filled resting stop reads its commission from myTrades', async () => {
  const { SpotExchange } = await import('../src/exchange')
  const ex = new SpotExchange()
  const calls: string[] = []
  // GET /api/v3/order has no fills array; the commission only exists in myTrades.
  ;(ex as any).c = {
    call: async (_method: string, path: string) => {
      calls.push(path)
      if (path === '/api/v3/order') {
        return { symbol: 'BTCUSDT', orderId: 7, status: 'FILLED', executedQty: '1', cummulativeQuoteQty: '100' }
      }
      if (path === '/api/v3/myTrades') return [{ commissionAsset: 'USDT', commission: '0.1' }]
      throw new Error(`unexpected ${path}`)
    },
  }

  const s = await ex.orderStatus('BTCUSDT', '7')
  expect(calls).toEqual(['/api/v3/order', '/api/v3/myTrades'])
  expect(s.status).toBe('FILLED')
  expect(s.fill!.qty).toBe(1)
  expect(s.fill!.usdt).toBeCloseTo(99.9, 10)
  expect(s.fill!.feeUsdt).toBeCloseTo(0.1, 10)
  expect(s.fill!.price).toBeCloseTo(99.9, 10)
})

test('a failed myTrades lookup still books the fill (fee unknown, never dropped)', async () => {
  const { SpotExchange } = await import('../src/exchange')
  const ex = new SpotExchange()
  ;(ex as any).c = {
    call: async (_method: string, path: string) => {
      if (path === '/api/v3/order') {
        return { symbol: 'BTCUSDT', orderId: 8, status: 'FILLED', executedQty: '2', cummulativeQuoteQty: '50' }
      }
      throw new Error('myTrades unavailable')
    },
  }

  const s = await ex.orderStatus('BTCUSDT', '8')
  expect(s.status).toBe('FILLED')
  expect(s.fill!.qty).toBe(2)
  expect(s.fill!.usdt).toBeCloseTo(50, 10)
  expect(s.fill!.feeUsdt).toBe(0)
})

test('cancelOrder does not swallow an already-filled stop (the caller must reconcile, never double sell)', async () => {
  const { SpotExchange, ExchangeError } = await import('../src/exchange')
  const ex = new SpotExchange()
  ;(ex as any).c = {
    call: async () => { throw new ExchangeError('order does not exist', 400, -2011) },
  }
  await expect(ex.cancelOrder('BTCUSDT', '9')).rejects.toMatchObject({ code: -2011 })
})

test('an ambiguous order is recovered with its commission from myTrades', async () => {
  const { SpotExchange, ExchangeError } = await import('../src/exchange')
  const ex = new SpotExchange()
  let posted = 0
  ;(ex as any).c = {
    call: async (method: string, path: string, params: any) => {
      if (path === '/api/v3/exchangeInfo') return filters()
      if (path === '/api/v3/order' && method === 'POST') { posted++; throw new ExchangeError('timeout', 0, null, true) }
      if (path === '/api/v3/order' && method === 'GET') {
        expect(params.origClientOrderId).toBe('tb1b123')
        return { symbol: 'BTCUSDT', side: 'BUY', orderId: 21, status: 'FILLED', executedQty: '1', cummulativeQuoteQty: '100' }
      }
      if (path === '/api/v3/myTrades') return [{ commissionAsset: 'BTC', commission: '0.001' }]
      throw new Error(`unexpected ${path}`)
    },
  }

  const f = await ex.buy('BTCUSDT', 100, { clientId: 'tb1b123' })
  expect(posted).toBe(1) // never re-sends
  expect(f.qty).toBeCloseTo(0.999, 10) // base fee deducted like the normal path
  expect(f.feeUsdt).toBeCloseTo(0.1, 10)
  expect(f.usdt).toBeCloseTo(100, 10)
})

test('an ambiguous IOC that partially fills then expires books the executed quantity', async () => {
  const { SpotExchange, ExchangeError } = await import('../src/exchange')
  const ex = new SpotExchange()
  let posted = 0
  ;(ex as any).c = {
    call: async (method: string, path: string, params: any) => {
      if (path === '/api/v3/exchangeInfo') return filters()
      if (path === '/api/v3/order' && method === 'POST') { posted++; throw new ExchangeError('timeout', 0, null, true) }
      if (path === '/api/v3/order' && method === 'GET') {
        expect(params.origClientOrderId).toBe('tb1bpartial')
        return { symbol: 'BTCUSDT', side: 'BUY', orderId: 23, status: 'EXPIRED', executedQty: '0.4', cummulativeQuoteQty: '40' }
      }
      if (path === '/api/v3/myTrades') return [{ commissionAsset: 'BTC', commission: '0.0004' }]
      throw new Error(`unexpected ${path}`)
    },
  }

  const f = await ex.buy('BTCUSDT', 100, { clientId: 'tb1bpartial' })
  expect(posted).toBe(1) // never re-sends
  expect(f.qty).toBeCloseTo(0.3996, 10) // the executed quantity is booked, not dropped
  expect(f.usdt).toBeCloseTo(40, 10)
  expect(f.feeUsdt).toBeCloseTo(0.04, 10)
})

test('the STOP_LOSS_LIMIT fallback recovers by its own client id', async () => {
  const { SpotExchange, ExchangeError } = await import('../src/exchange')
  const ex = new SpotExchange()
  let getClientId = ''
  ;(ex as any).c = {
    call: async (method: string, path: string, params: any) => {
      if (path === '/api/v3/exchangeInfo') return filters()
      if (path === '/api/v3/order' && method === 'POST') {
        if (params.type === 'STOP_LOSS') throw new ExchangeError('rejected', 400, -1)
        throw new ExchangeError('timeout', 0, null, true) // the fallback order may exist
      }
      if (path === '/api/v3/order' && method === 'GET') {
        getClientId = params.origClientOrderId
        return { symbol: 'BTCUSDT', side: 'SELL', orderId: 22, status: 'NEW', executedQty: '0', cummulativeQuoteQty: '0' }
      }
      throw new Error(`unexpected ${path}`)
    },
  }

  const o = await ex.placeStop('BTCUSDT', 1, 90, { clientId: 'tb1sabc' })
  expect(getClientId).toBe('tb1sabcL')
  expect(o.orderRef).toBe('22')
})

const filters = (step = '0.00001000', tick = '0.01000000', minNotional = '5.00000000', minQty = '0.00001000') => ({
  symbols: [{
    symbol: 'BTCUSDT',
    filters: [
      { filterType: 'LOT_SIZE', stepSize: step, minQty },
      { filterType: 'PRICE_FILTER', tickSize: tick },
      { filterType: 'NOTIONAL', minNotional },
    ],
  }],
})

test('live buy guard sends a LIMIT IOC capped at the reference price before the order exists', async () => {
  const { SpotExchange } = await import('../src/exchange')
  const ex = new SpotExchange()
  let order: any
  ;(ex as any).c = {
    call: async (_method: string, path: string, params: any) => {
      if (path === '/api/v3/exchangeInfo') return filters()
      if (path === '/api/v3/order') {
        order = params
        return { symbol: 'BTCUSDT', side: 'BUY', orderId: 11, status: 'FILLED', executedQty: '0.99', cummulativeQuoteQty: '99.99', fills: [{ commissionAsset: 'BTC', commission: '0.00099' }] }
      }
      throw new Error(`unexpected ${path}`)
    },
  }
  const f = await ex.buy('BTCUSDT', 100, { refPrice: 100, maxSlipPct: 1 })
  expect(order.type).toBe('LIMIT')
  expect(order.timeInForce).toBe('IOC')
  expect(Number(order.price)).toBeLessThanOrEqual(101)
  expect(Number(order.quantity)).toBeGreaterThan(0)
  expect(f.qty).toBeGreaterThan(0)
})

test('live buy without a reference price stays a MARKET order', async () => {
  const { SpotExchange } = await import('../src/exchange')
  const ex = new SpotExchange()
  let order: any
  ;(ex as any).c = {
    call: async (_method: string, path: string, params: any) => {
      if (path === '/api/v3/exchangeInfo') return filters()
      if (path === '/api/v3/order') {
        order = params
        return { symbol: 'BTCUSDT', side: 'BUY', orderId: 12, status: 'FILLED', executedQty: '1', cummulativeQuoteQty: '100', fills: [{ commissionAsset: 'BTC', commission: '0.001' }] }
      }
      throw new Error(`unexpected ${path}`)
    },
  }
  await ex.buy('BTCUSDT', 100)
  expect(order.type).toBe('MARKET')
  expect(order.quoteOrderQty).toBe('100')
})

test('a BNB commission on a sell is valued in USDT and deducted from the proceeds', async () => {
  const { SpotExchange } = await import('../src/exchange')
  const ex = new SpotExchange()
  ;(ex as any).bnbPx = { at: Date.now(), px: 600 }
  ;(ex as any).c = {
    call: async (_method: string, path: string) => {
      if (path === '/api/v3/order') return { symbol: 'BTCUSDT', side: 'SELL', orderId: 13, status: 'FILLED', executedQty: '1', cummulativeQuoteQty: '100' }
      if (path === '/api/v3/myTrades') return [{ commissionAsset: 'BNB', commission: '0.01' }]
      throw new Error(`unexpected ${path}`)
    },
  }
  const s = await ex.orderStatus('BTCUSDT', '13')
  expect(s.fill!.qty).toBe(1)
  expect(s.fill!.feeUsdt).toBeCloseTo(6, 10)
  expect(s.fill!.usdt).toBeCloseTo(94, 10)
})

test('a BNB commission on a buy is added to the cost basis', async () => {
  const { SpotExchange } = await import('../src/exchange')
  const ex = new SpotExchange()
  ;(ex as any).bnbPx = { at: Date.now(), px: 600 }
  ;(ex as any).c = {
    call: async (_method: string, path: string) => {
      if (path === '/api/v3/exchangeInfo') return filters()
      if (path === '/api/v3/order') return { symbol: 'BTCUSDT', side: 'BUY', orderId: 14, status: 'FILLED', executedQty: '1', cummulativeQuoteQty: '100', fills: [{ commissionAsset: 'BNB', commission: '0.01' }] }
      throw new Error(`unexpected ${path}`)
    },
  }
  const f = await ex.buy('BTCUSDT', 100)
  expect(f.qty).toBe(1)
  expect(f.usdt).toBeCloseTo(106, 10)
  expect(f.feeUsdt).toBeCloseTo(6, 10)
})

test('a live buy floors the booked quantity to the lot step so the exit leaves no dust', async () => {
  const { SpotExchange } = await import('../src/exchange')
  const ex = new SpotExchange()
  ;(ex as any).c = {
    call: async (_method: string, path: string) => {
      if (path === '/api/v3/exchangeInfo') return filters('0.00100000', '0.01000000', '5.00000000', '0.00100000')
      if (path === '/api/v3/order') return { symbol: 'BTCUSDT', side: 'BUY', orderId: 15, status: 'FILLED', executedQty: '1.23456789', cummulativeQuoteQty: '100', fills: [{ commissionAsset: 'BTC', commission: '0.00000001' }] }
      throw new Error(`unexpected ${path}`)
    },
  }
  const f = await ex.buy('BTCUSDT', 100)
  expect(f.qty).toBeCloseTo(1.234, 10)
  expect(f.price).toBeCloseTo(100 / 1.234, 10)
})
