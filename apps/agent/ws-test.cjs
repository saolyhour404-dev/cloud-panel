const WebSocket = require('ws');
const fs = require('fs');
const ticket = fs.readFileSync('../../data/ticket.txt', 'utf8');
const ws = new WebSocket('ws://127.0.0.1:8081/ws?ticket=' + encodeURIComponent(ticket));
let output = '';
ws.on('open', () => {
  ws.send(JSON.stringify({ type: 'input', data: 'echo CLOUD_PANEL_TERMINAL_OK; uname -a\n' }));
  setTimeout(() => ws.send(JSON.stringify({ type: 'input', data: 'exit\n' })), 800);
});
ws.on('message', (data) => {
  try {
    const msg = JSON.parse(data.toString());
    if (msg.type === 'output') output += msg.data;
    else console.log('MSG', JSON.stringify(msg).slice(0, 300));
  } catch (e) {
    console.log('RAW', data.toString().slice(0, 200));
  }
});
ws.on('close', () => {
  console.log('OUTPUT:', output.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').slice(0, 1200));
  process.exit(output.includes('CLOUD_PANEL_TERMINAL_OK') ? 0 : 1);
});
ws.on('error', (e) => { console.error('ERR', e.message); process.exit(2); });
setTimeout(() => { console.error('TIMEOUT', output.slice(0, 500)); process.exit(3); }, 12000);
