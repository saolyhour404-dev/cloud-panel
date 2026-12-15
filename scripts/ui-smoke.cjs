const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');

(async () => {
  const outDir = path.join(process.cwd(), 'data', 'screens');
  fs.mkdirSync(outDir, { recursive: true });
  const browser = await chromium.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(`PAGEERROR: ${err.message}`));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(`CONSOLE: ${msg.text().slice(0, 300)}`); });
  page.on('response', (res) => { if (res.status() >= 500) errors.push(`HTTP ${res.status()} ${res.url()}`); });

  await page.goto('http://localhost:3000/login', { waitUntil: 'networkidle' });
  await page.screenshot({ path: path.join(outDir, '01-login.png'), fullPage: false });
  await page.fill('#email', process.env.UI_EMAIL || 'admin@example.com');
  await page.fill('#password', process.env.UI_PASSWORD || 'ChangeMe!Please1');
  await page.click('button[type=submit]');
  await page.waitForURL('http://localhost:3000/', { timeout: 15000 });
  await page.waitForTimeout(1800);
  await page.screenshot({ path: path.join(outDir, '02-overview.png'), fullPage: true });

  const routes = [
    ['/projects', '03-projects'],
    ['/projects/new', '04-project-new'],
    ['/deployments', '05-deployments'],
    ['/domains', '06-domains'],
    ['/databases', '07-databases'],
    ['/game-servers', '08-game-servers'],
    ['/game-servers/new', '09-game-new'],
    ['/nodes', '10-nodes'],
    ['/containers', '11-containers'],
    ['/backups', '12-backups'],
    ['/monitoring', '13-monitoring'],
    ['/terminal', '14-terminal'],
    ['/infrastructure', '15-infrastructure'],
    ['/settings', '16-settings'],
  ];
  for (const [route, name] of routes) {
    await page.goto(`http://localhost:3000${route}`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2200);
    await page.screenshot({ path: path.join(outDir, `${name}.png`), fullPage: false });
  }

  // Project detail
  const pid = fs.readFileSync(path.join(process.cwd(), 'data', 'project_id.txt'), 'utf8').trim();
  await page.goto(`http://localhost:3000/projects/${pid}`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1800);
  await page.screenshot({ path: path.join(outDir, '17-project-detail.png'), fullPage: false });

  console.log('URL after smoke:', page.url());
  console.log('ERRORS:', errors.length);
  for (const e of [...new Set(errors)]) console.log(e);
  await browser.close();
})();
