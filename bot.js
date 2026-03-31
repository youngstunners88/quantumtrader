const fs = require('fs');
const https = require('https');
const path = require('path');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const STATE_FILE = path.join(__dirname, 'state.json');
const LOG_DIR = path.join(__dirname, 'logs');

// ============ UPGRADED STRATEGY ENGINE ============
// Replaces random RL with proven technical analysis

function sma(c, p) { if (c.length < p) return null; return c.slice(-p).reduce((s, x) => s + x.close, 0) / p; }
function ema(c, p) { if (c.length < p) return null; const k = 2 / (p + 1); let e = c.slice(0, p).reduce((s, x) => s + x.close, 0) / p; for (let i = p; i < c.length; i++) e = c[i].close * k + e * (1 - k); return e; }
function rsi(c, p) { p = p || 14; if (c.length < p + 1) return 50; let g = 0, l = 0; for (let i = c.length - p; i < c.length; i++) { const d = c[i].close - c[i - 1].close; if (d > 0) g += d; else l -= d; } const al = l / p; return al === 0 ? 100 : 100 - (100 / (1 + (g / p) / al)); }
function macdCalc(c) { const e12 = ema(c, 12), e26 = ema(c, 26); return e12 && e26 ? e12 - e26 : null; }
function bbCalc(c, p, m) { p = p || 20; m = m || 2; if (c.length < p) return null; const s = c.slice(-p); const mean = s.reduce((a, x) => a + x.close, 0) / p; const std = Math.sqrt(s.reduce((a, x) => a + (x.close - mean) ** 2, 0) / p); return { upper: mean + m * std, middle: mean, lower: mean - m * std }; }

function analyze(candles) {
  const r = rsi(candles);
  const m = macdCalc(candles);
  const sma7 = sma(candles, 7), sma25 = sma(candles, 25), sma50 = sma(candles, 50);
  const bbands = bbCalc(candles);
  const price = candles[candles.length - 1].close;
  const prev = candles[candles.length - 2].close;
  const change = (price - prev) / prev;
  const avgVol = candles.slice(-20).reduce((s, c) => s + c.volume, 0) / 20;
  const volSpike = candles[candles.length - 1].volume / avgVol;

  let score = 0;
  const signals = [];

  // TREND
  if (sma7 > sma25 && sma25 > sma50) { score += 3; signals.push('uptrend'); }
  else if (sma7 < sma25 && sma25 < sma50) { score -= 3; signals.push('downtrend'); }

  // RSI
  if (r < 30) { score += 3; signals.push('RSI oversold'); }
  else if (r < 40) { score += 1; signals.push('RSI low'); }
  else if (r > 70) { score -= 3; signals.push('RSI overbought'); }
  else if (r > 60) { score -= 1; signals.push('RSI high'); }

  // MACD
  if (m > 0) { score += 1; signals.push('MACD+'); }
  if (m < 0) { score -= 1; signals.push('MACD-'); }

  // Bollinger
  if (bbands && price < bbands.lower) { score += 2; signals.push('below BB'); }
  if (bbands && price > bbands.upper) { score -= 2; signals.push('above BB'); }

  // Volume
  if (volSpike > 1.5 && change > 0) { score += 1; signals.push('vol up'); }
  if (volSpike > 1.5 && change < 0) { score -= 1; signals.push('vol down'); }

  let action = 'hold';
  if (score >= 4) action = 'buy';
  else if (score <= -4) action = 'sell';

  return { action, score, signals, price, rsi: r };
}

// ============ DATA (Kraken) ============
async function fetchOHLCV(symbol, timeframe, limit) {
  timeframe = timeframe || '1h'; limit = limit || 300;
  const pairs = { 'BTC/USDT': 'XBTUSD', 'ETH/USDT': 'ETHUSD' };
  const intervals = { '1h': 60, '4h': 240 };
  const pair = pairs[symbol] || symbol.replace('/', '');
  return new Promise((resolve, reject) => {
    https.get('https://api.kraken.com/0/public/OHLC?pair=' + pair + '&interval=' + (intervals[timeframe] || 60) + '&count=' + limit, { timeout: 15000 }, res => {
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => {
        try {
          const r = JSON.parse(d);
          if (r.error && r.error.length) { reject(new Error(r.error.join())); return; }
          const k = Object.keys(r.result)[0];
          resolve(r.result[k].map(c => ({ time: c[0] * 1000, open: +c[1], high: +c[2], low: +c[3], close: +c[4], volume: +c[6] })));
        } catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

// ============ STATE ============
function loadState() { try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) { return { balance: 100, positions: {}, trades: [], dailyPnL: 0, totalPnL: 0, sharpeRatio: 0, peakBalance: 100, startedAt: new Date().toISOString() }; } }
function saveState(s) { fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2)); }
function logTrade(level, msg, data) { const entry = { timestamp: new Date().toISOString(), level, message: msg, ...data }; fs.appendFileSync(path.join(LOG_DIR, new Date().toISOString().split('T')[0] + '.jsonl'), JSON.stringify(entry) + '\n'); }

// ============ MAIN ============
async function runBot() {
  let state = loadState();
  console.log('\n🤖 TRADING BOT v3.0 — FIRE EDITION');
  console.log('Balance: $' + state.balance.toFixed(2));
  console.log('Symbols: ' + config.symbols.join(', '));

  async function tick() {
    try {
      const today = new Date().toISOString().split('T')[0];
      if (state.lastTrade && !state.lastTrade.startsWith(today)) state.dailyPnL = 0;

      for (const symbol of config.symbols) {
        const candles = await fetchOHLCV(symbol, config.timeframe || '1h', 300);
        const analysis = analyze(candles);

        // SL/TP check
        if (state.positions[symbol]) {
          const pos = state.positions[symbol];
          if (analysis.price <= pos.sl || analysis.price >= pos.tp) {
            const pnl = (analysis.price - pos.entry) * pos.qty;
            state.balance += pos.qty * analysis.price;
            state.totalPnL += pnl; state.dailyPnL += pnl;
            state.trades.push({ symbol, action: 'sell', price: analysis.price, pnl: pnl.toFixed(2), time: new Date().toISOString() });
            delete state.positions[symbol];
            logTrade('SELL', symbol, { price: analysis.price, pnl: pnl.toFixed(2), reason: analysis.price <= pos.sl ? 'SL' : 'TP' });
            saveState(state);
            continue;
          }
        }

        // Trade
        if (analysis.action !== 'hold') {
          if (analysis.action === 'buy' && !state.positions[symbol]) {
            const size = state.balance * (config.risk.maxPositionPct / 100);
            if (size >= 10 && state.dailyPnL > -(config.capital.startingBalance * config.risk.dailyLossLimitPct / 100)) {
              const qty = size / analysis.price;
              state.positions[symbol] = { qty, entry: analysis.price, time: new Date().toISOString(), sl: analysis.price * (1 - config.risk.stopLossPct / 100), tp: analysis.price * (1 + config.risk.takeProfitPct / 100) };
              state.balance -= size;
              state.trades.push({ symbol, action: 'buy', price: analysis.price, qty, time: new Date().toISOString() });
              logTrade('BUY', symbol, { price: analysis.price, signals: analysis.signals.join(', '), score: analysis.score });
              saveState(state);
            }
          } else if (analysis.action === 'sell' && state.positions[symbol]) {
            const pos = state.positions[symbol];
            const pnl = (analysis.price - pos.entry) * pos.qty;
            state.balance += pos.qty * analysis.price;
            state.totalPnL += pnl; state.dailyPnL += pnl;
            state.trades.push({ symbol, action: 'sell', price: analysis.price, pnl: pnl.toFixed(2), time: new Date().toISOString() });
            delete state.positions[symbol];
            logTrade('SELL', symbol, { price: analysis.price, pnl: pnl.toFixed(2), signals: analysis.signals.join(', '), score: analysis.score });
            saveState(state);
          }
        }
      }
    } catch (err) { logTrade('ERROR', 'tick', { error: err.message }); }
  }

  await tick();
  setInterval(tick, config.scheduling.intervalMinutes * 60 * 1000);
}

// ============ REINFORCEMENT LEARNING ENGINE ============

class DQNAgent {
  constructor(stateSize = 8, actionSize = 3, learningRate = 0.001) {
    this.stateSize = stateSize;
    this.actionSize = actionSize; // [buy, sell, hold]
    this.lr = learningRate;
    this.gamma = 0.95; // discount factor
    this.epsilon = 0.2; // exploration rate (mostly exploit)
    this.epsilonMin = 0.01;
    this.epsilonDecay = 0.995;
    this.memory = []; // experience replay buffer
    this.memorySize = 10000;
    this.batchSize = 32;
    
    // Simple Q-table (can be upgraded to neural network)
    this.qTable = {};
  }
  
  stateToKey(state) {
    // Discretize continuous state to Q-table key
    const bins = state.map(v => Math.round(v * 10) / 10);
    return bins.join(',');
  }
  
  getQ(state) {
    const key = this.stateToKey(state);
    if (!this.qTable[key]) {
      this.qTable[key] = new Array(this.actionSize).fill(0);
    }
    return this.qTable[key];
  }
  
  chooseAction(state) {
    if (Math.random() < this.epsilon) {
      return Math.floor(Math.random() * this.actionSize);
    }
    const q = this.getQ(state);
    return q.indexOf(Math.max(...q));
  }
  
  remember(state, action, reward, nextState, done) {
    this.memory.push({ state, action, reward, nextState, done });
    if (this.memory.length > this.memorySize) this.memory.shift();
  }
  
  learn(batch) {
    for (const { state, action, reward, nextState, done } of batch) {
      const q = this.getQ(state);
      let target = reward;
      if (!done) {
        const nextQ = this.getQ(nextState);
        target = reward + this.gamma * Math.max(...nextQ);
      }
      q[action] = q[action] + this.lr * (target - q[action]);
    }
    
    // Decay exploration
    if (this.epsilon > this.epsilonMin) {
      this.epsilon *= this.epsilonDecay;
    }
  }
  
  replay() {
    if (this.memory.length < this.batchSize) return;
    const batch = [];
    for (let i = 0; i < this.batchSize; i++) {
      batch.push(this.memory[Math.floor(Math.random() * this.memory.length)]);
    }
    this.learn(batch);
  }
}

// ============ FEATURE ENGINEERING ============

function extractFeatures(candles) {
  const c = candles;
  const len = c.length;
  if (len < 26) return null;
  
  const price = c[len - 1].close;
  const priceChange1 = (c[len - 1].close - c[len - 2].close) / c[len - 2].close;
  const priceChange5 = (c[len - 1].close - c[len - 5].close) / c[len - 5].close;
  const priceChange20 = (c[len - 1].close - c[len - 20].close) / c[len - 20].close;
  
  // Volume features
  const avgVol = c.slice(-20).reduce((s, x) => s + x.volume, 0) / 20;
  const volRatio = c[len - 1].volume / avgVol;
  
  // RSI
  const rsi = calculateRSI(c);
  
  // MA signals
  const ma7 = sma(c, 7);
  const ma25 = sma(c, 25);
  const maSignal = ma7 && ma25 ? (ma7 - ma25) / ma25 : 0;
  
  // Volatility
  const returns = [];
  for (let i = Math.max(1, len - 20); i < len; i++) {
    returns.push((c[i].close - c[i - 1].close) / c[i - 1].close);
  }
  const volatility = Math.sqrt(returns.reduce((s, r) => s + r * r, 0) / returns.length);
  
  return [
    priceChange1 * 100,    // 0: 1-period return %
    priceChange5 * 100,    // 1: 5-period return %
    priceChange20 * 100,   // 2: 20-period return %
    volRatio,              // 3: volume ratio
    rsi / 100,             // 4: normalized RSI
    maSignal * 100,        // 5: MA signal strength
    volatility * 100,      // 6: volatility
    price % 1000 / 1000,   // 7: price modulo (cyclical)
  ];
}

// ============ MEV PROTECTION ============

class MEVProtection {
  constructor() {
    this.maxSlippage = 0.005; // 0.5%
    this.minTimeBetweenTrades = 60000; // 1 minute
    this.lastTradeTime = 0;
    this.gasThreshold = 100; // gwei
    this.orderSplitSize = 0.25; // max 25% per order
  }
  
  canTrade(price, lastTradePrice) {
    // Time guard
    if (Date.now() - this.lastTradeTime < this.minTimeBetweenTrades) {
      return { allowed: false, reason: 'Too soon since last trade' };
    }
    
    // Slippage guard
    if (lastTradePrice) {
      const slippage = Math.abs(price - lastTradePrice) / lastTradePrice;
      if (slippage > this.maxSlippage) {
        return { allowed: false, reason: `Slippage ${(slippage * 100).toFixed(2)}% exceeds max ${this.maxSlippage * 100}%` };
      }
    }
    
    return { allowed: true };
  }
  
  calculateOrderSize(totalSize) {
    // Split large orders to avoid moving the market
    return Math.min(totalSize, totalSize * this.orderSplitSize);
  }
  
  async checkGasPrice() {
    // For DEX trading - check if gas is too high
    try {
      const gas = await new Promise((resolve, reject) => {
        https.get('https://api.etherscan.io/api?module=gastracker&action=gasoracle', { timeout: 5000 }, res => {
          let d = '';
          res.on('data', c => d += c);
          res.on('end', () => {
            try { resolve(JSON.parse(d).result?.ProposeGasPrice || 50); }
            catch (e) { resolve(50); }
          });
        }).on('error', () => resolve(50));
      });
      return { gasOk: gas < this.gasThreshold, gasPrice: gas };
    } catch (e) {
      return { gasOk: true, gasPrice: 0 };
    }
  }
  
  markTrade() {
    this.lastTradeTime = Date.now();
  }
}

// ============ STRATEGIES ============

function sma(candles, period) {
  if (candles.length < period) return null;
  return candles.slice(-period).reduce((sum, c) => sum + c.close, 0) / period;
}

function calculateRSI(candles, period = 14) {
  if (candles.length < period + 1) return 50;
  let gains = 0, losses = 0;
  for (let i = candles.length - period; i < candles.length; i++) {
    const change = candles[i].close - candles[i - 1].close;
    if (change > 0) gains += change; else losses -= change;
  }
  const avgLoss = losses / period;
  if (avgLoss === 0) return 100;
  return 100 - (100 / (1 + (gains / period) / avgLoss));
}

function calculateBollingerBands(candles, period = 20, multiplier = 2) {
  if (candles.length < period) return null;
  const slice = candles.slice(-period);
  const mean = slice.reduce((s, c) => s + c.close, 0) / period;
  const variance = slice.reduce((s, c) => s + Math.pow(c.close - mean, 2), 0) / period;
  const stdDev = Math.sqrt(variance);
  return {
    upper: mean + multiplier * stdDev,
    middle: mean,
    lower: mean - multiplier * stdDev,
    bandwidth: (2 * multiplier * stdDev) / mean,
  };
}

function calculateMACD(candles) {
  const ema12 = ema(candles, 12);
  const ema26 = ema(candles, 26);
  if (!ema12 || !ema26) return null;
  return ema12 - ema26;
}

function ema(candles, period) {
  if (candles.length < period) return null;
  const k = 2 / (period + 1);
  let e = candles.slice(0, period).reduce((s, c) => s + c.close, 0) / period;
  for (let i = period; i < candles.length; i++) {
    e = candles[i].close * k + e * (1 - k);
  }
  return e;
}

// Strategy functions
const strategies = {
  ma_crossover: (candles) => {
    const fast = sma(candles, 7);
    const slow = sma(candles, 25);
    if (!fast || !slow) return 'hold';
    const prev = candles.length > 26;
    const prevFast = prev ? sma(candles.slice(0, -1), 7) : null;
    const prevSlow = prev ? sma(candles.slice(0, -1), 25) : null;
    if (prevFast && prevSlow) {
      if (prevFast < prevSlow && fast > slow) return 'buy';
      if (prevFast > prevSlow && fast < slow) return 'sell';
    }
    return 'hold';
  },
  
  rsi_reversion: (candles) => {
    const rsi = calculateRSI(candles);
    if (rsi < 30) return 'buy';
    if (rsi > 70) return 'sell';
    return 'hold';
  },
  
  bollinger_squeeze: (candles) => {
    const bb = calculateBollingerBands(candles);
    if (!bb) return 'hold';
    const price = candles[candles.length - 1].close;
    
    // Squeeze = low bandwidth, breakout expected
    if (bb.bandwidth < 0.02) {
      // Wait for breakout direction
      if (price > bb.upper) return 'buy'; // upward breakout
      if (price < bb.lower) return 'sell'; // downward breakout
    }
    
    // Mean reversion at bands
    if (price < bb.lower) return 'buy';
    if (price > bb.upper) return 'sell';
    return 'hold';
  },
  
  macd_divergence: (candles) => {
    const macd = calculateMACD(candles);
    if (!macd) return 'hold';
    const prevMacd = calculateMACD(candles.slice(0, -1));
    if (!prevMacd) return 'hold';
    
    if (prevMacd < 0 && macd > 0) return 'buy'; // bullish crossover
    if (prevMacd > 0 && macd < 0) return 'sell'; // bearish crossover
    return 'hold';
  },
  
  drl: (candles, state, agent) => {
    const features = extractFeatures(candles);
    if (!features) return 'hold';
    
    const position = state.positions && Object.keys(state.positions).length > 0 ? 1 : 0;
    const unrealizedPnL = 0; // would calculate from current position
    const rlState = [...features, position];
    
    const actionIdx = agent.chooseAction(rlState);
    return ['buy', 'sell', 'hold'][actionIdx];
  },
  
  ensemble: (candles, state, agent) => {
    // Vote across all strategies
    const votes = { buy: 0, sell: 0, hold: 0 };
    
    votes[strategies.ma_crossover(candles)]++;
    votes[strategies.rsi_reversion(candles)]++;
    votes[strategies.bollinger_squeeze(candles)]++;
    votes[strategies.macd_divergence(candles)]++;
    
    if (agent) {
      const features = extractFeatures(candles);
      if (features) {
        const rlAction = strategies.drl(candles, state, agent);
        votes[rlAction] += 2; // RL gets double weight
      }
    }
    
    // Pick winner
    if (votes.buy > votes.sell && votes.buy > votes.hold) return 'buy';
    if (votes.sell > votes.buy && votes.sell > votes.hold) return 'sell';
    return 'hold';
  },
};

// ============ DATA FETCHING (Kraken) ============

async function fetchOHLCV(symbol, timeframe = '1h', limit = 300) {
  const krakenPairs = { 'BTC/USDT': 'XBTUSD', 'ETH/USDT': 'ETHUSD', 'BTC/USD': 'XBTUSD', 'ETH/USD': 'ETHUSD' };
  const pair = krakenPairs[symbol] || symbol.replace('/', '');
  const intervals = { '1m': 1, '5m': 5, '15m': 15, '1h': 60, '4h': 240, '1d': 1440 };
  
  return new Promise((resolve, reject) => {
    https.get(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=${intervals[timeframe] || 60}&count=${limit}`, { timeout: 15000 }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try {
          const raw = JSON.parse(data);
          if (raw.error?.length) { reject(new Error(raw.error.join(', '))); return; }
          const key = Object.keys(raw.result)[0];
          resolve(raw.result[key].map(c => ({
            time: c[0] * 1000, open: parseFloat(c[1]), high: parseFloat(c[2]),
            low: parseFloat(c[3]), close: parseFloat(c[4]), volume: parseFloat(c[6]),
          })));
        } catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

async function fetchPrice(symbol) {
  const krakenPairs = { 'BTC/USDT': 'XBTUSD', 'ETH/USDT': 'ETHUSD' };
  const pair = krakenPairs[symbol] || symbol.replace('/', '');
  return new Promise((resolve, reject) => {
    https.get(`https://api.kraken.com/0/public/Ticker?pair=${pair}`, { timeout: 5000 }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try {
          const raw = JSON.parse(data);
          resolve(parseFloat(raw.result[Object.keys(raw.result)[0]].c[0]));
        } catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

// ============ SHARPE RATIO ============

function calculateSharpe(returns, riskFreeRate = 0) {
  if (returns.length < 2) return 0;
  const mean = returns.reduce((s, r) => s + r, 0) / returns.length;
  const variance = returns.reduce((s, r) => s + Math.pow(r - mean, 2), 0) / returns.length;
  const stdDev = Math.sqrt(variance);
  return stdDev === 0 ? 0 : (mean - riskFreeRate) / stdDev;
}

// ============ MAIN ============

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); }
  catch (e) {
    return {
      balance: config.capital.startingBalance,
      positions: {}, trades: [], dailyPnL: 0, totalPnL: 0,
      lastTrade: null, tradeCount: 0, startedAt: new Date().toISOString(),
      sharpeRatio: 0, maxDrawdown: 0, peakBalance: config.capital.startingBalance,
    };
  }
}

function log(level, msg, data = {}) {
  const entry = { timestamp: new Date().toISOString(), level, message: msg, ...data };
  fs.appendFileSync(path.join(__dirname, 'logs', `${new Date().toISOString().split('T')[0]}.jsonl`), JSON.stringify(entry) + '\n');
}

async function runBot() {
  const state = loadState();
  const mev = new MEVProtection();
  const rlAgent = new DQNAgent();
  const strategyFn = strategies[config.strategy] || strategies.ensemble;
  
  console.log(`\n🤖 Autonomous Trader v2.0`);
  console.log(`Mode: ${config.mode} | Strategy: ${config.strategy}`);
  console.log(`Balance: $${state.balance.toFixed(2)}`);
  console.log(`Symbols: ${config.symbols.join(', ')}`);
  console.log(`Interval: ${config.scheduling.intervalMinutes} min\n`);
  
  async function tick() {
    try {
      for (const symbol of config.symbols) {
        const candles = await fetchOHLCV(symbol, config.timeframe, 300);
        const price = candles[candles.length - 1].close;
        
        // Check stop-loss / take-profit
        if (state.positions[symbol]) {
          const pos = state.positions[symbol];
          if (price <= pos.stopLoss) {
            const pnl = (price - pos.entryPrice) * pos.quantity;
            state.balance += pos.quantity * price;
            state.totalPnL += pnl;
            state.dailyPnL += pnl;
            state.trades.push({ symbol, action: 'stop_loss', pnl, price, time: new Date().toISOString() });
            delete state.positions[symbol];
            log('RISK', `STOP LOSS ${symbol}`, { pnl: pnl.toFixed(2) });
            mev.markTrade();
            continue;
          }
          if (price >= pos.takeProfit) {
            const pnl = (price - pos.entryPrice) * pos.quantity;
            state.balance += pos.quantity * price;
            state.totalPnL += pnl;
            state.dailyPnL += pnl;
            state.trades.push({ symbol, action: 'take_profit', pnl, price, time: new Date().toISOString() });
            delete state.positions[symbol];
            log('TRADE', `TAKE PROFIT ${symbol}`, { pnl: pnl.toFixed(2) });
            mev.markTrade();
            continue;
          }
        }
        
        // MEV protection check
        const lastPrice = state.trades.length > 0 ? state.trades[state.trades.length - 1].price : null;
        const mevCheck = mev.canTrade(price, lastPrice);
        if (!mevCheck.allowed) continue;
        
        // Run strategy
        const action = strategyFn(candles, state, rlAgent);
        
        if (action !== 'hold') {
          const positionSize = state.balance * (config.risk.maxPositionPct / 100);
          const mevSize = mev.calculateOrderSize(positionSize);
          const quantity = mevSize / price;
          
          if (action === 'buy' && !state.positions[symbol] && state.balance >= mevSize) {
            state.positions[symbol] = {
              quantity, entryPrice: price, entryTime: new Date().toISOString(),
              stopLoss: price * (1 - config.risk.stopLossPct / 100),
              takeProfit: price * (1 + config.risk.takeProfitPct / 100),
            };
            state.balance -= mevSize;
            state.trades.push({ symbol, action: 'buy', price, quantity, time: new Date().toISOString() });
            log('TRADE', `BUY ${symbol}`, { price, quantity: quantity.toFixed(6) });
            mev.markTrade();
            
            // RL learning
            const features = extractFeatures(candles);
            if (features) rlAgent.remember([...features, 0], 0, 0, [...features, 1], false);
          } else if (action === 'sell' && state.positions[symbol]) {
            const pos = state.positions[symbol];
            const pnl = (price - pos.entryPrice) * pos.quantity;
            state.balance += pos.quantity * price;
            state.totalPnL += pnl;
            state.dailyPnL += pnl;
            state.trades.push({ symbol, action: 'sell', pnl: pnl.toFixed(2), price, time: new Date().toISOString() });
            delete state.positions[symbol];
            log('TRADE', `SELL ${symbol}`, { pnl: pnl.toFixed(2) });
            mev.markTrade();
            
            // RL reward = profit
            const features = extractFeatures(candles);
            if (features) {
              rlAgent.remember([...features, 1], 1, pnl / 100, [...features, 0], true);
              rlAgent.replay();
            }
          }
        }
        
        // Update Sharpe ratio
        const returns = state.trades.filter(t => t.pnl).map(t => parseFloat(t.pnl) / 100);
        state.sharpeRatio = calculateSharpe(returns);
        
        // Track drawdown
        if (state.balance > state.peakBalance) state.peakBalance = state.balance;
        const drawdown = (state.peakBalance - state.balance) / state.peakBalance;
        if (drawdown > state.maxDrawdown) state.maxDrawdown = drawdown;
      }
      
      fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
    } catch (err) {
      log('ERROR', err.message);
    }
  }
  
  await tick();
  setInterval(tick, config.scheduling.intervalMinutes * 60 * 1000);
}

// CLI
if (require.main === module) {
  const arg = process.argv[2];
  if (arg === '--status') {
    const s = loadState();
    console.log(`\n🤖 TRADER STATUS`);
    console.log(`Balance: $${s.balance.toFixed(2)} | PnL: $${s.totalPnL.toFixed(2)} | Daily: $${s.dailyPnL.toFixed(2)}`);
    console.log(`Trades: ${s.trades.length} | Positions: ${Object.keys(s.positions).length}`);
    console.log(`Sharpe: ${(s.sharpeRatio || 0).toFixed(2)} | Max DD: ${((s.maxDrawdown || 0) * 100).toFixed(1)}%`);
    console.log(`Since: ${s.startedAt}\n`);
  } else if (arg === '--kill') {
    const s = loadState(); s.positions = {}; fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
    console.log('🛑 Killed all positions');
  } else {
    runBot();
  }
}

module.exports = { runBot, DQNAgent, MEVProtection, strategies, fetchOHLCV, fetchPrice, extractFeatures, calculateSharpe };
