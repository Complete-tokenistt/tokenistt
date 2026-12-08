
const el = id => document.getElementById(id);
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
let state;
let busy = false;
const panel = el('chat-panel');
const launcher = el('chat-launcher');
let returnFocus = launcher;

function openChat(trigger) {
  returnFocus = trigger;
  panel.hidden = false;
  launcher.setAttribute('aria-expanded', 'true');
  el('message').focus();
}

function closeChat() {
  panel.hidden = true;
  launcher.setAttribute('aria-expanded', 'false');
  returnFocus.focus();
}

document.querySelectorAll('[data-open-chat]').forEach(button => {
  button.addEventListener('click', () => {
    if (button === launcher && !panel.hidden) closeChat();
    else openChat(button);
  });
});
el('close-chat').addEventListener('click', closeChat);
panel.addEventListener('keydown', event => { if (event.key === 'Escape') closeChat(); });
document.querySelectorAll('.chip').forEach(button => {
  button.addEventListener('click', () => {
    el('message').value = button.textContent;
    el('message').focus();
  });
});

function render() {
  el('send').disabled = busy || !state?.remaining;
  el('trial-button').disabled = busy || !state?.canConvert || state.stage !== 'visitor';
  el('upgrade').disabled = busy || state?.stage !== 'lead';
  if (!state) return;
  el('chat-mode').textContent = state.mock ? 'Local preview · mock model' : 'Product and pricing questions';
  el('trial-hint').textContent = {
    visitor: state.canConvert ? 'Your demo trial is ready to start.' : 'Open the chat and send a message to activate the demo trial flow.',
    lead: 'Your trial is active. You can upgrade when you are ready.',
    customer: 'Your Pro upgrade is active. No payment was collected.',
  }[state.stage];
  el('chat-cost').textContent = usd.format(state.chatCost);
  el('overhead').textContent = usd.format(state.overhead);
  for (const field of ['unpriced', 'stage', 'visitor', 'remaining']) el(field).textContent = state[field];
}

function addMessage(text, role) {
  const node = document.createElement('li');
  node.textContent = text;
  node.className = role;
  el('messages').append(node);
  node.scrollIntoView({ block: 'nearest' });
}

async function request(path, options) {
  busy = true;
  render();
  el('status').textContent = 'Working…';
  try {
    const response = await fetch('/api/' + path, options);
    const data = await response.json();
    if (data.visitor) state = data;
    if (!response.ok) throw new Error(data.error);
    el('status').textContent = ({
      chat: data.topic ? 'Conversation topic: ' + data.topic.replaceAll('_', ' ') : 'Reply received. Topic unavailable.',
      trial: 'Free trial started.', upgrade: 'Upgraded to Pro. No payment was collected.',
    })[path] ?? '';
    return data;
  } catch (error) {
    el('status').textContent = error.message;
  } finally {
    busy = false;
    render();
  }
}

el('chat').addEventListener('submit', async event => {
  event.preventDefault();
  const message = el('message').value.trim();
  if (!message || busy) return;
  const data = await request('chat', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message }),
  });
  if (data) {
    addMessage(message, 'visitor');
    addMessage(data.reply, 'assistant');
    el('message').value = '';
  }
});
el('trial').addEventListener('submit', event => { event.preventDefault(); if (!busy) request('trial', { method: 'POST' }); });
el('upgrade').addEventListener('click', () => { if (!busy) request('upgrade', { method: 'POST' }); });
request('state');
