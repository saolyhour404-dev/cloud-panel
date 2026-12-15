const { chromium } = require('playwright-core');
const path = require('path');
(async () => {
  const browser = await chromium.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push('PAGEERROR ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('401')) errors.push('CONSOLE ' + m.text().slice(0, 200)); });
  await page.goto('http://localhost:3000/login', { waitUntil: 'networkidle' });
  await page.fill('#email', process.env.UI_EMAIL || 'admin@example.com');
  await page.fill('#password', process.env.UI_PASSWORD || 'CloudPanel!2026Secure');
  await page.click('button[type=submit]');
  await page.waitForURL('http://localhost:3000/', { timeout: 15000 });
  await page.waitForTimeout(1000);
  const ids = await page.evaluate(async () => {
    const db = await fetch('/backend/api/databases', { headers: { Accept: 'application/json' } }).then((r) => r.json());
    const g = await fetch('/backend/api/game-servers', { headers: { Accept: 'application/json' } }).then((r) => r.json());
    return { db: db.data?.[0]?.id, game: g.data?.[0]?.id };
  });
  const out = path.join(process.cwd(), 'data', 'screens');
  if (ids.db) { await page.goto(`http://localhost:3000/databases/${ids.db}`, { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(1800); await page.screenshot({ path: path.join(out, '18-database-detail.png') }); }
  if (ids.game) {
    await page.goto(`http://localhost:3000/game-servers/${ids.game}`, { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(2200); await page.screenshot({ path: path.join(out, '19-game-detail.png') });
    await page.getByRole('tab', { name: /files/i }).click(); await page.waitForTimeout(1200); await page.screenshot({ path: path.join(out, '20-game-files.png') });
  }
  console.log('detail errors:', [...new Set(errors)]);
  await browser.close();
})();
