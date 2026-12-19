#!/usr/bin/env node
/**
 * Generates the two random secrets BAGUETTE needs:
 *   - MASTER_ENCRYPTION_KEY : base64-encoded 32 random bytes (AES-256-GCM key)
 *   - TELEGRAM_WEBHOOK_SECRET : URL-safe random token sent by Telegram with each update
 *
 * Usage: npm run secrets:generate
 */
import { randomBytes } from 'node:crypto';

const masterKey = randomBytes(32).toString('base64');
const webhookSecret = randomBytes(32).toString('base64url');

console.log('Generated secrets — store them with `npx wrangler secret put <NAME>` (never commit them):\n');
console.log(`MASTER_ENCRYPTION_KEY=${masterKey}`);
console.log(`TELEGRAM_WEBHOOK_SECRET=${webhookSecret}`);
console.log('\nFor local development, copy these into `.dev.vars`.');
console.log('Changing MASTER_ENCRYPTION_KEY later makes saved provider API keys undecryptable (re-enter them with /apikey).');
