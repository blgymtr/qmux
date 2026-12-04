// qmux browser client (stage 1): connects to the hub and shows link state.
// Authentication rides on the HttpOnly cookie set by the hub.
const $ = (id) => document.getElementById(id);
let retry = 0;

function setState(text, cls) {
  const el = $('state');
  el.textContent = text;
  el.className = cls || '';
}

function connect() {
  const ws = new WebSocket(`ws://${location.host}/ws`);
  ws.onopen = () => { retry = 0; };
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.t === 'hello') setState(`connected to qmux ${msg.version} (prefix ${msg.prefix})`, 'ok');
    else if (msg.t === 'clients') $('clients').textContent = `${msg.n} client${msg.n === 1 ? '' : 's'}`;
  };
  ws.onclose = () => {
    setState('disconnected, retrying...', 'bad');
    $('clients').textContent = '-';
    const delay = Math.min(10000, 500 * 2 ** retry++);
    setTimeout(connect, delay);
  };
}

function tick() {
  const d = new Date();
  $('clock').textContent = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

tick();
setInterval(tick, 10000);
connect();
