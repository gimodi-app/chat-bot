// Allow self-signed SSL certificates for dev servers
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

import 'dotenv/config';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import * as openpgp from 'openpgp';

const __dirname = dirname(fileURLToPath(import.meta.url));
const IDENTITY_DIR = join(__dirname, 'data');
const IDENTITY_FILE = join(IDENTITY_DIR, 'identity.json');

// --- Config from env ---
const SERVER_ADDRESS = process.env.SERVER_ADDRESS || '127.0.0.1:6833';
const BOT_NAME = process.env.BOT_NAME || 'ChatBot';
const SERVER_PASSWORD = process.env.SERVER_PASSWORD || undefined;

const OLLAMA_BASE_URL = (process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || 'llama3.2';
const OLLAMA_API_KEY = process.env.OLLAMA_API_KEY || '';

const SYSTEM_PROMPT = process.env.SYSTEM_PROMPT || 'You are a helpful chat assistant. Keep responses concise and friendly.';
const MAX_CONTEXT_MESSAGES = parseInt(process.env.MAX_CONTEXT_MESSAGES || '20', 10);
const MAX_RESPONSE_LENGTH = parseInt(process.env.MAX_RESPONSE_LENGTH || '2000', 10);

const log = (...args) => console.log('[chat-bot]', ...args);
const err = (...args) => console.error('[chat-bot]', ...args);

// --- Persistent OpenPGP identity ---
async function loadOrCreateIdentity() {
  try {
    const raw = readFileSync(IDENTITY_FILE, 'utf-8');
    const { privateKey, publicKey } = JSON.parse(raw);
    log('Loaded identity from', IDENTITY_FILE);
    return { privateKey, publicKey };
  } catch {
    // Generate new identity
    log('Generating new OpenPGP identity...');
    const { privateKey, publicKey } = await openpgp.generateKey({
      type: 'ecc',
      curve: 'curve25519',
      userIDs: [{ name: BOT_NAME }],
      format: 'armored',
    });
    mkdirSync(IDENTITY_DIR, { recursive: true });
    writeFileSync(IDENTITY_FILE, JSON.stringify({ privateKey, publicKey }, null, 2));
    log('Identity saved to', IDENTITY_FILE);
    return { privateKey, publicKey };
  }
}

// --- WebSocket client with request/response ---
class BotConnection {
  constructor() {
    this.ws = null;
    this.clientId = null;
    this.userId = null;
    this._pendingRequests = new Map();
    this._requestId = 0;
    this._listeners = new Map();
    this._heartbeatInterval = null;
  }

  connect(address, nickname, password, publicKey) {
    return new Promise((resolve, reject) => {
      let url = address;
      if (!url.startsWith('ws://') && !url.startsWith('wss://')) {
        url = `wss://${url}`;
      }

      this.ws = new WebSocket(url);

      this.ws.on('open', async () => {
        try {
          const data = await this.request('server:connect', {
            nickname,
            password: password || undefined,
            publicKey: publicKey || undefined,
          });
          this.clientId = data.clientId;
          this.userId = data.userId || null;
          this._startHeartbeat();
          resolve(data);
        } catch (e) {
          reject(e);
        }
      });

      this.ws.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }
        this._handleMessage(msg);
      });

      this.ws.on('close', () => {
        this._stopHeartbeat();
        for (const [, { reject }] of this._pendingRequests) {
          reject(new Error('Connection closed'));
        }
        this._pendingRequests.clear();
        const handlers = this._listeners.get('_close');
        if (handlers) for (const h of handlers) h();
      });

      this.ws.on('error', (e) => {
        reject(e);
      });
    });
  }

  _startHeartbeat() {
    this._heartbeatInterval = setInterval(() => {
      this.send('server:ping', {});
    }, 8000);
  }

  _stopHeartbeat() {
    clearInterval(this._heartbeatInterval);
  }

  request(type, data = {}) {
    return new Promise((resolve, reject) => {
      const id = String(++this._requestId);
      this._pendingRequests.set(id, { resolve, reject });
      this.send(type, data, id);

      setTimeout(() => {
        if (this._pendingRequests.has(id)) {
          this._pendingRequests.delete(id);
          reject(new Error(`Request ${type} timed out`));
        }
      }, 10000);
    });
  }

  send(type, data = {}, id) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type, data, ...(id && { id }) }));
    }
  }

  on(type, handler) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(handler);
  }

  _handleMessage(msg) {
    const { type, data, id } = msg;

    if (type === 'server:ping') return;

    if (id && this._pendingRequests.has(id)) {
      const { resolve, reject } = this._pendingRequests.get(id);
      this._pendingRequests.delete(id);
      if (type === 'server:error') {
        const e = new Error(data.message || data.code);
        e.code = data.code;
        reject(e);
      } else {
        resolve(data);
      }
      return;
    }

    const handlers = this._listeners.get(type);
    if (handlers) {
      for (const h of handlers) h(data);
    }
  }

  close() {
    this._stopHeartbeat();
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}

// --- Ollama API client ---
async function chatCompletion(messages) {
  const headers = { 'Content-Type': 'application/json' };
  if (OLLAMA_API_KEY) {
    headers['Authorization'] = `Bearer ${OLLAMA_API_KEY}`;
  }

  const res = await fetch(`${OLLAMA_BASE_URL}/api/chat`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: OLLAMA_MODEL,
      messages,
      stream: false,
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Ollama API error ${res.status}: ${body}`);
  }

  const data = await res.json();
  return data.message?.content || '';
}

// --- Per-channel conversation context ---
// Stores recent messages per channel for multi-turn context
const channelContexts = new Map();

function getContext(channelId) {
  if (!channelContexts.has(channelId)) {
    channelContexts.set(channelId, []);
  }
  return channelContexts.get(channelId);
}

function addToContext(channelId, role, name, content) {
  const ctx = getContext(channelId);
  ctx.push({ role, ...(name && { name }), content });
  // Trim to max context size
  while (ctx.length > MAX_CONTEXT_MESSAGES) {
    ctx.shift();
  }
}

// --- Mention detection ---
// Client resolves @nickname into @u(userId) when using autocomplete mentions,
// so we need to match both the plain @BOT_NAME and the structured @u(userId) form.
function isMentioned(content, userId) {
  const namePattern = new RegExp(`@${escapeRegex(BOT_NAME)}\\b`, 'i');
  if (namePattern.test(content)) return true;
  if (userId && content.includes(`@u(${userId})`)) return true;
  return false;
}

function stripMention(content, userId) {
  let result = content;
  if (userId) {
    result = result.replace(new RegExp(`@u\\(${escapeRegex(userId)}\\)\\s*`, 'g'), '');
  }
  result = result.replace(new RegExp(`@${escapeRegex(BOT_NAME)}\\s*`, 'gi'), '');
  return result.trim();
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// --- Reconnect config ---
const RECONNECT_BASE_DELAY = 3000;   // 3 seconds
const RECONNECT_MAX_DELAY = 60000;   // 60 seconds
const RECONNECT_BACKOFF = 2;         // exponential factor

// --- Main ---
async function main() {
  log(`Starting "${BOT_NAME}" connecting to ${SERVER_ADDRESS}`);
  log(`Ollama: ${OLLAMA_BASE_URL} model=${OLLAMA_MODEL}`);

  const { publicKey } = await loadOrCreateIdentity();

  let stopped = false;
  let reconnectDelay = RECONNECT_BASE_DELAY;

  const shutdown = () => {
    log('Shutting down...');
    stopped = true;
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  while (!stopped) {
    let conn;
    let banned = false;

    try {
      conn = new BotConnection();
      const welcomeData = await conn.connect(SERVER_ADDRESS, BOT_NAME, SERVER_PASSWORD, publicKey);
      log(`Connected (clientId=${conn.clientId}, userId=${conn.userId})`);

      // Subscribe to all text-capable channels
      const channels = welcomeData.channels || [];
      const subscribedChannels = new Set();

      for (const ch of channels) {
        if (ch.type === 'group') continue;
        try {
          await conn.request('chat:subscribe', { channelId: ch.id });
          subscribedChannels.add(ch.id);
          log(`Subscribed to #${ch.name}`);
        } catch (e) {
          log(`Could not subscribe to #${ch.name}: ${e.message}`);
        }
      }

      // Subscribe to newly created channels
      conn.on('channel:created', async (data) => {
        if (data.type === 'group') return;
        try {
          await conn.request('chat:subscribe', { channelId: data.id });
          subscribedChannels.add(data.id);
          log(`Subscribed to new channel #${data.name}`);
        } catch (e) {
          log(`Could not subscribe to #${data.name}: ${e.message}`);
        }
      });

      // Track pending requests per channel to avoid concurrent LLM calls
      const pendingChannels = new Set();

      // Handle incoming chat messages
      conn.on('chat:receive', async (data) => {
        const { channelId, clientId, nickname, content } = data;

        if (clientId === conn.clientId) return;

        addToContext(channelId, 'user', nickname, content);

        if (!isMentioned(content, conn.userId)) return;

        const userMessage = stripMention(content, conn.userId);
        if (!userMessage) return;

        log(`[#${channelId.slice(0, 8)}] ${nickname}: ${userMessage}`);

        if (pendingChannels.has(channelId)) {
          log(`Already processing in channel ${channelId.slice(0, 8)}, skipping`);
          return;
        }

        pendingChannels.add(channelId);

        conn.send('chat:typing', { channelId });
        const typingInterval = setInterval(() => {
          conn.send('chat:typing', { channelId });
        }, 2000);

        try {
          const context = getContext(channelId);
          const ollamaMessages = [
            {
              role: 'system',
              content: `${SYSTEM_PROMPT}\n\nYou are "${BOT_NAME}" in a group chat. Users mention you with @${BOT_NAME}. The current user asking is "${nickname}". Respond directly without prefixing your name. Keep responses under ${MAX_RESPONSE_LENGTH} characters.`,
            },
            ...context.map(msg => ({
              role: msg.role,
              content: msg.name ? `${msg.name}: ${msg.content}` : msg.content,
            })),
          ];

          const response = await chatCompletion(ollamaMessages);
          if (!response) return;

          const reply = response.length > MAX_RESPONSE_LENGTH
            ? response.slice(0, MAX_RESPONSE_LENGTH - 3) + '...'
            : response;

          conn.send('chat:send', { channelId, content: reply });
          addToContext(channelId, 'assistant', null, reply);
          log(`[#${channelId.slice(0, 8)}] Replied (${reply.length} chars)`);
        } catch (e) {
          err(`LLM error: ${e.message}`);
          conn.send('chat:send', {
            channelId,
            content: `Sorry, I encountered an error: ${e.message}`,
          });
        } finally {
          clearInterval(typingInterval);
          pendingChannels.delete(channelId);
        }
      });

      // Handle server chat messages (lobby/global chat)
      conn.on('chat:server-receive', async (data) => {
        const { clientId, nickname, content } = data;

        if (clientId === conn.clientId) return;

        addToContext('__server__', 'user', nickname, content);

        if (!isMentioned(content, conn.userId)) return;

        const userMessage = stripMention(content, conn.userId);
        if (!userMessage) return;

        log(`[server] ${nickname}: ${userMessage}`);

        if (pendingChannels.has('__server__')) return;
        pendingChannels.add('__server__');

        try {
          const context = getContext('__server__');
          const ollamaMessages = [
            {
              role: 'system',
              content: `${SYSTEM_PROMPT}\n\nYou are "${BOT_NAME}" in a server-wide chat. Users mention you with @${BOT_NAME}. The current user asking is "${nickname}". Respond directly without prefixing your name. Keep responses under ${MAX_RESPONSE_LENGTH} characters.`,
            },
            ...context.map(msg => ({
              role: msg.role,
              content: msg.name ? `${msg.name}: ${msg.content}` : msg.content,
            })),
          ];

          const response = await chatCompletion(ollamaMessages);
          if (!response) return;

          const reply = response.length > MAX_RESPONSE_LENGTH
            ? response.slice(0, MAX_RESPONSE_LENGTH - 3) + '...'
            : response;

          conn.send('chat:server-send', { content: reply });
          addToContext('__server__', 'assistant', null, reply);
          log(`[server] Replied (${reply.length} chars)`);
        } catch (e) {
          err(`LLM error: ${e.message}`);
          conn.send('chat:server-send', {
            content: `Sorry, I encountered an error: ${e.message}`,
          });
        } finally {
          pendingChannels.delete('__server__');
        }
      });

      // Detect kick - reconnect after
      conn.on('server:kicked', (data) => {
        log(`Kicked from server: ${data.reason || 'no reason'}`);
      });

      // Detect ban - do NOT reconnect
      conn.on('server:banned', (data) => {
        log(`Banned from server: ${data.reason || 'no reason'}`);
        banned = true;
      });

      reconnectDelay = RECONNECT_BASE_DELAY; // reset after fully operational
      log(`Bot is running. Mention @${BOT_NAME} in chat to interact.`);

      // Wait until the connection closes
      await new Promise((resolve) => {
        conn.on('_close', resolve);
      });

      conn.close();

      if (banned) {
        log('Bot was banned, not reconnecting.');
        break;
      }
    } catch (e) {
      err(`Connection error: ${e.message}`);
      if (conn) conn.close();
    }

    if (stopped) break;

    log(`Reconnecting in ${reconnectDelay / 1000}s...`);
    await new Promise(r => setTimeout(r, reconnectDelay));
    reconnectDelay = Math.min(reconnectDelay * RECONNECT_BACKOFF, RECONNECT_MAX_DELAY);
  }

  process.exit(0);
}

main().catch((e) => {
  err(`Fatal: ${e.message}`);
  process.exit(1);
});
