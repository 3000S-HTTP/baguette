#!/usr/bin/env node
/**
 * Manage the Telegram webhook for BAGUETTE without any extra dependencies.
 *
 * Reads TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET from the environment or from
 * `.dev.vars` in the project root (environment wins). The token is never printed.
 *
 * Usage:
 *   node scripts/set-webhook.mjs set <https://your-worker.workers.dev/telegram/webhook> [--drop]
 *   node scripts/set-webhook.mjs info
 *   node scripts/set-webhook.mjs delete [--drop]
 *
 * npm shortcuts: npm run webhook:set -- <url> | npm run webhook:info | npm run webhook:delete
 */
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseDevVars(text) {
  const out = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function loadEnv() {
  const fileEnv = existsSync(resolve(root, '.dev.vars')) ? parseDevVars(readFileSync(resolve(root, '.dev.vars'), 'utf8')) : {};
  const pick = (name) => process.env[name] || fileEnv[name] || '';
  return {
    token: pick('TELEGRAM_BOT_TOKEN'),
    secret: pick('TELEGRAM_WEBHOOK_SECRET'),
    webhookUrl: process.env.WEBHOOK_URL || fileEnv.WEBHOOK_URL || '',
  };
}

function redact(text, token) {
  let out = String(text ?? '');
  if (token && token.length >= 6) out = out.split(token).join('[bot-token]');
  return out;
}

function fail(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}

const [command, ...args] = process.argv.slice(2);
const env = loadEnv();
const token = env.token.trim();
if (!token) fail('TELEGRAM_BOT_TOKEN is not set (use `wrangler secret put` for the Worker; for this script set it in .dev.vars or the environment).');

const apiBase = `https://api.telegram.org/bot${token}`;

async function call(method, payload) {
  let response;
  try {
    response = await fetch(`${apiBase}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload ?? {}),
    });
  } catch (error) {
    fail(`network error calling ${method}: ${redact(error?.message ?? error, token)}`);
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    fail(`${method} returned non-JSON (HTTP ${response.status})`);
  }
  if (!data || data.ok !== true) {
    fail(`${method} failed (${data?.error_code ?? response.status}): ${redact(data?.description ?? 'unknown error', token)}`);
  }
  return data.result;
}

function requireSecret() {
  const secret = env.secret.trim();
  if (!secret) fail('TELEGRAM_WEBHOOK_SECRET is not set. Generate one with `npm run secrets:generate` and add it to the Worker secrets and .dev.vars.');
  if (secret.length < 16) fail('TELEGRAM_WEBHOOK_SECRET is too short (use at least 16 characters; `npm run secrets:generate` produces a strong one).');
  return secret;
}

function validateUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    fail('webhook URL is not a valid URL');
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1';
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    fail('Telegram requires an HTTPS webhook URL (http:// is only accepted for localhost testing).');
  }
  return url.toString();
}

async function main() {
  if (command === 'set') {
    const drop = args.includes('--drop');
    const urlArg = args.find((a) => !a.startsWith('--')) || env.webhookUrl;
    if (!urlArg) fail('usage: node scripts/set-webhook.mjs set <https://your-worker.workers.dev/telegram/webhook> [--drop]');
    const url = validateUrl(urlArg);
    if (!url.endsWith('/telegram/webhook')) {
      console.warn('Warning: the URL does not end with /telegram/webhook — BAGUETTE only handles that path.');
    }
    const secret = requireSecret();
    const result = await call('setWebhook', {
      url,
      secret_token: secret,
      allowed_updates: ['message', 'callback_query'],
      drop_pending_updates: drop,
    });
    console.log('Webhook registered:', url);
    console.log('Telegram reply:', redact(typeof result === 'string' ? result : JSON.stringify(result), token));
    return;
  }

  if (command === 'info') {
    const info = await call('getWebhookInfo', {});
    const safe = {
      url: info.url ?? '',
      has_custom_certificate: info.has_custom_certificate ?? false,
      pending_update_count: info.pending_update_count ?? 0,
      last_error_date: info.last_error_date ?? null,
      last_error_message: info.last_error_message ? redact(info.last_error_message, token) : null,
      max_connections: info.max_connections ?? null,
      allowed_updates: info.allowed_updates ?? null,
    };
    console.log(JSON.stringify(safe, null, 2));
    return;
  }

  if (command === 'delete') {
    const drop = args.includes('--drop');
    const result = await call('deleteWebhook', { drop_pending_updates: drop });
    console.log('Webhook deleted:', redact(typeof result === 'string' ? result : JSON.stringify(result), token));
    return;
  }

  console.log('Usage: node scripts/set-webhook.mjs <set <url> | info | delete> [--drop]');
  process.exitCode = 1;
}

main().catch((error) => fail(redact(error?.message ?? error, token)));
