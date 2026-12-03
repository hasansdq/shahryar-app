// Run: node tests/payments.cjs. All writes use a new disposable SQLite DB.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { Module } = require('node:module');
const ts = require('typescript');
const { PrismaClient } = require('@prisma/client');
const root = path.resolve(__dirname, '..');

function loadSources(db) {
  const cache = new Map();
  const settings = { enabled: true, signupBonus: 0, dailyBonus: 10, zarinpal: { merchantId: 'test', sandbox: true } };
  const gateway = { ok: true, refId: 'ref-test', cardPan: '1234' };
  const mocks = {
    '@/lib/db': { db },
    '@/lib/modules/tokens/settings': { getTokenSettings: async () => settings },
    '@/lib/modules/tokens/zarinpal': { zarinpalVerify: async () => gateway },
    '@/lib/core/logger': { logActivity: async () => { throw Error('test log unavailable'); } },
  };
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const m = new Module(file, module);
    m.filename = file; m.paths = Module._nodeModulePaths(path.dirname(file)); cache.set(file, m);
    m.require = (id) => {
      if (mocks[id]) return mocks[id];
      if (id === './settings') return mocks['@/lib/modules/tokens/settings'];
      if (id === './usage') return { tehranMidnightUtc: () => new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z') };
      if (id.startsWith('@/')) return load(path.join(root, 'src', id.slice(2)) + '.ts');
      if (id.startsWith('.')) return load(path.resolve(path.dirname(file), id) + '.ts');
      return require(id);
    };
    m._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText, file);
    return m.exports;
  }
  return { load, gateway };
}

// A child exits halfway through a transaction, after setting paid but before credit.
if (process.argv[2] === '--crash-child') {
  const dbPath = process.argv[3];
  if (!path.basename(path.dirname(dbPath)).startsWith('shahryar-payment-test-')) throw Error('Non-test path');
  const raw = new PrismaClient({ datasources: { db: { url: 'file:' + dbPath } } });
  const db = raw.$extends({ query: { tokenWallet: { async update() { process.kill(process.pid, 'SIGKILL'); } } } });
  loadSources(db).load(path.join(root, 'src/lib/modules/tokens/payment-settlement.ts'))
    .settleVerifiedPayment({ orderId: process.argv[4], authority: process.argv[4] })
    .catch(e => { console.error(e); process.exit(1); });
} else {
  main().catch(e => { console.error(e); process.exitCode = 1; });
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shahryar-payment-test-'));
  const dbPath = path.join(dir, 'custom.db');
  execFileSync('python3', ['-c', 'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.executescript(open(sys.argv[2]).read()); c.close()', dbPath, path.join(root, 'db/schema.sql')]);
  const db = new PrismaClient({ datasources: { db: { url: 'file:' + dbPath } } });
  const { load, gateway } = loadSources(db);
  const { settleVerifiedPayment: settle } = load(path.join(root, 'src/lib/modules/tokens/payment-settlement.ts'));
  const { claimDailyBonus } = load(path.join(root, 'src/lib/modules/tokens/service.ts'));
  const { GET } = load(path.join(root, 'src/app/api/tokens/verify/route.ts'));
  async function fixture(id, status = 'pending') {
    await db.user.create({ data: { id, phone: id } });
    await db.tokenWallet.create({ data: { userId: id, balance: 50 } });
    await db.paymentOrder.create({ data: { id, userId: id, authority: id, packageTitle: 'test', tokens: 100, priceToman: 10, status } });
  }
  const input = id => ({ orderId: id, authority: id, refId: 'ref-test' });
  const wallet = userId => db.tokenWallet.findUnique({ where: { userId } });
  const order = id => db.paymentOrder.findUnique({ where: { id } });
  const ledger = userId => db.tokenTransaction.count({ where: { userId, type: 'purchase' } });
  const callback = (id, status = 'OK') => GET(new Request(`https://shahryarai.com/api/tokens/verify?Authority=${id}&Status=${status}`));
  try {
    await fixture('rollback');
    await db.$executeRawUnsafe(`CREATE TRIGGER reject_purchase BEFORE INSERT ON token_transactions WHEN NEW.type='purchase' BEGIN SELECT RAISE(ABORT,'forced test failure'); END`);
    await assert.rejects(() => settle(input('rollback')));
    assert.equal((await order('rollback')).status, 'pending');
    assert.equal((await order('rollback')).paidAt, null);
    assert.equal((await wallet('rollback')).balance, 50);
    assert.equal((await wallet('rollback')).lifetimePurchased, 0);
    assert.equal(await ledger('rollback'), 0);
    await db.$executeRawUnsafe('DROP TRIGGER reject_purchase');
    assert.equal((await settle(input('rollback'))).credited, true);
    assert.equal((await settle(input('rollback'))).credited, false);
    assert.equal((await wallet('rollback')).balance, 150);
    assert.equal(await ledger('rollback'), 1);
    console.log('PASS payment rollback, retry and duplicate callbacks');

    await fixture('parallel');
    const results = await Promise.all(Array.from({ length: 8 }, () => settle(input('parallel'))));
    assert.equal(results.filter(r => r.credited).length, 1);
    assert.equal((await wallet('parallel')).balance, 150);
    assert.equal(await ledger('parallel'), 1);
    console.log('PASS eight simultaneous payment settlements');

    await fixture('crash');
    const child = spawnSync(process.execPath, [__filename, '--crash-child', dbPath, 'crash'], { timeout: 15000 });
    assert.equal(child.signal, 'SIGKILL', child.stderr?.toString());
    assert.equal((await order('crash')).status, 'pending');
    assert.equal((await wallet('crash')).balance, 50);
    assert.equal(await ledger('crash'), 0);
    assert.equal((await settle(input('crash'))).credited, true);
    console.log('PASS killed process rolls back payment and permits retry');

    for (const status of ['failed', 'canceled']) {
      await fixture(status, status);
      const response = await callback(status);
      assert.match(response.headers.get('location'), /tokens=paid/);
      assert.equal((await wallet(status)).balance, 150);
      assert.equal(await ledger(status), 1);
    }
    await callback('failed', 'NOK');
    assert.equal((await order('failed')).status, 'paid');
    assert.equal(await ledger('failed'), 1);
    console.log('PASS verified failed/canceled orders recover; paid orders stay paid');

    await fixture('gateway-error'); gateway.ok = false;
    await callback('gateway-error');
    assert.equal((await order('gateway-error')).status, 'pending');
    assert.equal((await wallet('gateway-error')).balance, 50);
    gateway.ok = true;
    await assert.rejects(() => settle({ orderId: 'gateway-error', authority: 'wrong' }));
    console.log('PASS gateway failure and mismatched authority never credit');

    await fixture('daily');
    await db.$executeRawUnsafe(`CREATE TRIGGER reject_daily BEFORE INSERT ON token_transactions WHEN NEW.type='daily_bonus' BEGIN SELECT RAISE(ABORT,'forced test failure'); END`);
    await assert.rejects(() => claimDailyBonus('daily'));
    assert.equal((await wallet('daily')).balance, 50);
    assert.equal((await wallet('daily')).lastDailyBonusAt, null);
    await db.$executeRawUnsafe('DROP TRIGGER reject_daily');
    const daily = await Promise.all(Array.from({ length: 8 }, () => claimDailyBonus('daily')));
    assert.equal(daily.filter(r => r.granted > 0).length, 1);
    assert.equal((await wallet('daily')).balance, 60);
    console.log('PASS daily bonus rollback and concurrent claims');
  } finally {
    await db.$disconnect();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
