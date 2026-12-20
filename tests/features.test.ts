import { afterEach, describe, expect, it, vi } from 'vitest';
import { Budget } from '../src/core/budget.js';
import { processUpdate } from '../src/telegram/webhook.js';
import { buildProviderMessages } from '../src/agent/context.js';
import { buildOpenAiBody } from '../src/providers/openai.js';
import { buildAnthropicBody } from '../src/providers/anthropic.js';
import { buildResponsesBody } from '../src/providers/responses.js';
import type { ProviderMessage, ResolvedProvider } from '../src/providers/types.js';
import { extractFileText, MAX_MEDIA_BYTES } from '../src/media/extract.js';
import {
  base64ToBytes,
  deleteMediaFile,
  getMediaWithData,
  listMediaFiles,
  saveMediaFile,
} from '../src/media/store.js';
import { capUtf8Bytes, extractIncomingMedia, looksLikeSkillUpload } from '../src/media/incoming.js';
import {
  createAgentSkill,
  getSkill,
  installFromGitHub,
  installSkillFromUrl,
  installUploadedSkill,
  listSkills,
  rowTools,
  SkillError,
  updateSkill,
} from '../src/skills/manager.js';
import {
  callMcpTool,
  createMcpServer,
  getMcpServer,
  listMcpServers,
  McpServerError,
  parseMcpTools,
  refreshMcpServer,
  validateMcpHeaders,
} from '../src/mcp/servers.js';
import { McpHttpClient } from '../src/mcp/client.js';
import { getTool, runToolSafely } from '../src/tools/registry.js';
import {
  getMessagesAfter,
  getRun,
  getSettings,
  updateSession,
  updateSettings,
} from '../src/db/repo.js';
import { createProject, getFileRow, listProjects } from '../src/workspace/service.js';
import {
  addTestProvider,
  callbackUpdate,
  createHarness,
  FakeTelegram,
  installFetch,
  jsonResponse,
  makeToolContext,
  openAiText,
  startTestRun,
  telegramUpdate,
  TEST_BOT_TOKEN,
  TEST_OWNER_ID,
  TEST_PROVIDER_BASE,
  TEST_TELEGRAM_BASE,
  textResponse,
  type FetchCall,
  type FetchRoute,
  type Harness,
} from './helpers/harness.js';
import type { McpServerRow, MessageRow } from '../src/db/types.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

/* ------------------------------------------------------------------ helpers */

function zipStore(entries: Record<string, string>): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const names = Object.keys(entries);
  for (const name of names) {
    const nameBytes = enc.encode(name);
    const data = enc.encode(entries[name]!);
    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0, true);
    lv.setUint16(8, 0, true);
    lv.setUint32(14, 0, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    parts.push(local, data);
    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    central.push(cd);
    offset += local.length + data.length;
  }
  const cdSize = central.reduce((n, c) => n + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, names.length, true);
  ev.setUint16(10, names.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  const out = new Uint8Array(offset + cdSize + 22);
  let pos = 0;
  for (const part of [...parts, ...central, eocd]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

function createBot(h: Harness) {
  const tg = new FakeTelegram();
  let nextUpdateId = 1;
  return {
    tg,
    peekId: () => nextUpdateId,
    async text(text: string, extra: { languageCode?: string; userId?: number; chatId?: number } = {}) {
      const id = nextUpdateId++;
      await processUpdate(h.env, h.cfg, telegramUpdate(id, text, extra) as any, new Budget(42));
      return id;
    },
    async raw(update: unknown) {
      return processUpdate(h.env, h.cfg, update as any, new Budget(42));
    },
    async callback(data: string, messageId = 500) {
      const id = nextUpdateId++;
      await processUpdate(h.env, h.cfg, callbackUpdate(id, data, messageId) as any, new Budget(42));
      return id;
    },
  };
}

type Bot = ReturnType<typeof createBot>;

function mediaMessage(updateId: number, fields: Record<string, unknown>, caption?: string) {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      from: { id: Number(TEST_OWNER_ID), is_bot: false, first_name: 'Owner', language_code: 'en' },
      chat: { id: Number(TEST_OWNER_ID), type: 'private' },
      date: Math.floor(Date.now() / 1000),
      ...(caption !== undefined ? { caption } : {}),
      ...fields,
    },
  };
}

function binaryRoute(path: string, bytes: Uint8Array): FetchRoute {
  return (call) => {
    if (call.url === `${TEST_TELEGRAM_BASE}/file/bot${TEST_BOT_TOKEN}/${path}`) {
      return new Response(bytes as unknown as BodyInit, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    }
    return undefined;
  };
}

async function setupBot(
  opts: {
    provider?: boolean;
    script?: Array<() => Response>;
    routes?: FetchRoute[];
  } = {},
) {
  const h = await createHarness();
  const bot = createBot(h);
  const providerCalls: FetchCall[] = [];
  const script = [...(opts.script ?? [])];
  if (opts.provider !== false) await addTestProvider(h);
  installFetch([
    bot.tg.route,
    (call) => {
      if (call.url.startsWith(TEST_PROVIDER_BASE)) {
        providerCalls.push(call);
        const next = script.shift();
        if (!next) throw new Error('No scripted provider response left');
        return next();
      }
      return undefined;
    },
    ...(opts.routes ?? []),
  ]);
  return { h, bot, tg: bot.tg, providerCalls, script };
}

async function pendingState(h: Harness): Promise<any> {
  const raw = (await getSettings(h.db, h.ownerId))!.pending_state;
  return raw ? JSON.parse(raw) : null;
}

function latestUserMessage(rows: MessageRow[]): MessageRow | undefined {
  return [...rows].reverse().find((r) => r.role === 'user');
}

/* ------------------------------------------------------------------ tests */

describe('media extraction and storage', () => {
  it('extracts text, DOCX, XLSX and PPTX content without external libraries', async () => {
    const enc = new TextEncoder();
    const text = await extractFileText({ fileName: 'notes.md', mime: 'text/markdown', bytes: enc.encode('# Title\n\nHello') });
    expect(text).toEqual({ kind: 'text', text: '# Title\n\nHello', truncated: false });

    const binary = await extractFileText({ fileName: 'data.bin', mime: 'application/octet-stream', bytes: new Uint8Array([0, 1, 2, 3, 255]) });
    expect(binary.kind).toBe('unsupported');

    const docxXml =
      '<w:document><w:body><w:p><w:r><w:t>Hello &amp; welcome</w:t></w:r></w:p><w:p><w:r><w:t>Second paragraph</w:t></w:r></w:p></w:body></w:document>';
    const docx = await extractFileText({
      fileName: 'report.docx',
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      bytes: zipStore({ 'word/document.xml': docxXml, 'docProps/core.xml': '<x/>' }),
    });
    expect(docx.kind).toBe('office');
    if (docx.kind === 'office') {
      expect(docx.format).toBe('docx');
      expect(docx.text).toContain('Hello & welcome');
      expect(docx.text).toContain('Second paragraph');
    }

    const xlsx = await extractFileText({
      fileName: 'sheet.xlsx',
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      bytes: zipStore({
        'xl/workbook.xml': '<workbook><sheets><sheet name="Sales" sheetId="1" r:id="rId1"/></sheets></workbook>',
        'xl/sharedStrings.xml': '<sst><si><t>Item</t></si><si><t>Price</t></si><si><t>Pen</t></si></sst>',
        'xl/worksheets/sheet1.xml':
          '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>12.5</v></c></row></sheetData></worksheet>',
      }),
    });
    expect(xlsx.kind).toBe('office');
    if (xlsx.kind === 'office') {
      expect(xlsx.format).toBe('xlsx');
      expect(xlsx.text).toContain('## Sales');
      expect(xlsx.text).toContain('Item\tPrice');
      expect(xlsx.text).toContain('Pen\t12.5');
    }

    const pptx = await extractFileText({
      fileName: 'deck.pptx',
      mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      bytes: zipStore({
        'ppt/slides/slide1.xml': '<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Slide One Title</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
        'ppt/slides/slide2.xml': '<p:sld><a:p><a:r><a:t>Slide Two</a:t></a:r></a:p></p:sld>',
      }),
    });
    expect(pptx.kind).toBe('office');
    if (pptx.kind === 'office') {
      expect(pptx.format).toBe('pptx');
      expect(pptx.text).toContain('## Slide 1');
      expect(pptx.text).toContain('Slide One Title');
      expect(pptx.text).toContain('## Slide 2');
    }

    const broken = await extractFileText({ fileName: 'broken.docx', mime: '', bytes: new Uint8Array([1, 2, 3]) });
    expect(broken.kind).toBe('unsupported');
  });

  it('stores base64 media in D1, lists metadata, and deletes it', async () => {
    const h = await createHarness();
    const bytes = new Uint8Array([1, 2, 3, 4, 250, 251]);
    const saved = await saveMediaFile(h.db, { ownerId: h.ownerId, kind: 'document', fileName: 'a.bin', mime: 'application/octet-stream', bytes });
    expect(saved.id).toMatch(/^med_/);
    expect(saved.size).toBe(6);
    const loaded = await getMediaWithData(h.db, h.ownerId, saved.id);
    expect(loaded).toBeTruthy();
    expect(Array.from(base64ToBytes(loaded!.data_b64))).toEqual(Array.from(bytes));
    const list = await listMediaFiles(h.db, h.ownerId);
    expect(list.length).toBe(1);
    expect(list[0]).not.toHaveProperty('data_b64');
    expect(await deleteMediaFile(h.db, h.ownerId, saved.id)).toBe(true);
    expect(await deleteMediaFile(h.db, h.ownerId, saved.id)).toBe(false);
    await expect(
      saveMediaFile(h.db, { ownerId: h.ownerId, kind: 'document', fileName: 'big.bin', mime: '', bytes: new Uint8Array(MAX_MEDIA_BYTES + 1) }),
    ).rejects.toThrow(/too large/);
  });

  it('detects incoming media refs, skill uploads, and caps UTF-8 bytes', () => {
    const photo = extractIncomingMedia({
      message_id: 1,
      chat: { id: 1, type: 'private' },
      date: 0,
      photo: [
        { file_id: 's', width: 90, height: 90, file_size: 100 },
        { file_id: 'l', width: 800, height: 600, file_size: 9000 },
      ],
    } as any);
    expect(photo).toEqual({ kind: 'photo', fileId: 'l', fileName: null, mime: 'image/jpeg', size: 9000 });
    const doc = extractIncomingMedia({
      message_id: 2,
      chat: { id: 1, type: 'private' },
      date: 0,
      document: { file_id: 'd1', file_name: 'SKILL.md', mime_type: 'text/markdown', file_size: 10 },
    } as any);
    expect(doc?.kind).toBe('document');
    expect(looksLikeSkillUpload(doc!)).toBe(true);
    const capped = capUtf8Bytes('سلام '.repeat(100), 40);
    expect(capped.truncated).toBe(true);
    expect(new TextEncoder().encode(capped.text.split('\n\n…')[0]!).length).toBeLessThanOrEqual(40);
  });
});

describe('vision attachments across providers', () => {
  const provider: ResolvedProvider = {
    id: 'p1',
    name: 'TestAI',
    protocol: 'openai',
    baseUrl: 'https://ai.test/v1',
    apiKey: 'sk-test',
    headers: {},
    defaultModel: 'vision-model',
    temperature: null,
    maxTokens: null,
  };

  it('builds image content blocks for OpenAI, Anthropic and Responses protocols', () => {
    const image = { mime: 'image/png', dataB64: 'iVBORw0KGgo=' };
    const messages: ProviderMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'What is this?', images: [image] },
    ];
    const oa = buildOpenAiBody(provider, { model: 'vision-model', messages, tools: [] });
    const oaUser = (oa.messages as any[]).find((m) => m.role === 'user');
    expect(Array.isArray(oaUser.content)).toBe(true);
    expect(oaUser.content[0]).toEqual({ type: 'text', text: 'What is this?' });
    expect(oaUser.content[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } });

    const an = buildAnthropicBody(provider, { model: 'vision-model', messages, tools: [] });
    const anUser = (an.messages as any[])[0];
    expect(anUser.content[0]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } });
    expect(anUser.content[1]).toEqual({ type: 'text', text: 'What is this?' });

    const rs = buildResponsesBody(provider, { model: 'vision-model', messages, tools: [] });
    const rsUser = (rs.input as any[]).find((m) => m.role === 'user');
    expect(rsUser.content[0]).toEqual({ type: 'input_text', text: 'What is this?' });
    expect(rsUser.content[1]).toEqual({ type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=' });
  });

  it('attaches stored images to the matching user message in provider history', () => {
    const rows = [
      { id: 'm1', seq: 1, role: 'user', content: 'first', tool_calls: null } as any,
      { id: 'm2', seq: 2, role: 'assistant', content: 'ok', tool_calls: null } as any,
      { id: 'm3', seq: 3, role: 'user', content: 'look', tool_calls: null } as any,
    ];
    const images = new Map([['m3', [{ mime: 'image/jpeg', dataB64: 'AAAA' }]]]);
    const out = buildProviderMessages(rows, { summary: null, summary_upto: 0 } as any, images);
    expect(out[0]).toEqual({ role: 'user', content: 'first' });
    expect(out[2]).toEqual({ role: 'user', content: 'look', images: [{ mime: 'image/jpeg', dataB64: 'AAAA' }] });
  });
});

describe('skills: agent creation, URL install, upload and wizard', () => {
  const skillMd = `---\nname: url-skill\ndescription: Installed from a direct HTTPS URL\ntools: file_read file_search\ntriggers: url, remote\n---\n\nFollow the URL skill workflow carefully.\n`;

  it('creates agent skills with frontmatter and protects built-in / non-agent skills', async () => {
    const h = await createHarness();
    const created = await createAgentSkill({
      db: h.db,
      ownerId: h.ownerId,
      name: 'Release Notes Writer',
      description: 'Writes release notes from merged changes',
      instructions: 'Read the change list, group changes by type, and write concise release notes.',
      tools: ['file_read', 'file_search', 'not_a_real_tool'],
      triggers: ['release', 'changelog'],
    });
    expect(created.content).toMatch(/^---\n/);
    expect(created.content).toContain('name: Release Notes Writer');
    expect(created.skill.updated).toBe(false);
    expect(created.skill.warnings.join(' ')).toMatch(/not_a_real_tool/);
    const row = (await getSkill(h.db, h.ownerId, created.skill.name))!;
    expect(row.source).toBe('agent');
    expect(row.source_ref).toBeNull();
    expect(rowTools(row)).toEqual(['file_read', 'file_search']);

    // Agent-created skills can be updated by the agent without overwrite=true.
    const updated = await createAgentSkill({
      db: h.db,
      ownerId: h.ownerId,
      name: 'Release Notes Writer',
      description: 'Writes release notes from merged changes',
      instructions: 'Updated instructions: read changes, group them, and write a summary table.',
    });
    expect(updated.skill.updated).toBe(true);
    expect(updated.skill.tools).toBeNull();

    await expect(
      createAgentSkill({ db: h.db, ownerId: h.ownerId, name: 'coding', description: 'Tries to overwrite a builtin skill', instructions: 'Long enough instructions for the builtin overwrite test.' }),
    ).rejects.toThrow(/built-in/);

    await installUploadedSkill(h.db, h.ownerId, skillMd.replace('url-skill', 'manual-skill'), 'SKILL.md');
    await expect(
      createAgentSkill({ db: h.db, ownerId: h.ownerId, name: 'manual-skill', description: 'Overwrite manual skill', instructions: 'Long enough instructions for the manual overwrite guard test.' }),
    ).rejects.toThrow(/already exists/);
    const forced = await createAgentSkill({
      db: h.db,
      ownerId: h.ownerId,
      name: 'manual-skill',
      description: 'Overwrite manual skill when owner asked',
      instructions: 'Long enough instructions for the manual overwrite guard test.',
      overwrite: true,
    });
    expect(forced.skill.updated).toBe(true);
  });

  it('installs a raw SKILL.md from an HTTPS URL and refreshes it with /skill update', async () => {
    const h = await createHarness();
    let served = skillMd;
    const calls: FetchCall[] = [];
    installFetch([
      (call) => {
        if (call.url.startsWith('https://raw.githubusercontent.com/example/skills/main/')) {
          calls.push(call);
          return textResponse(served, 200, 'text/markdown; charset=utf-8');
        }
        return undefined;
      },
    ]);
    const result = await installSkillFromUrl({
      db: h.db,
      ownerId: h.ownerId,
      url: 'https://raw.githubusercontent.com/example/skills/main/SKILL.md',
      budget: new Budget(20),
    });
    expect(result.skill.name).toBe('url-skill');
    expect(result.skill.updated).toBe(false);
    const row = (await getSkill(h.db, h.ownerId, 'url-skill'))!;
    expect(row.source).toBe('url');
    expect(row.source_ref).toBe('https://raw.githubusercontent.com/example/skills/main/SKILL.md');
    expect(calls.length).toBe(1);

    served = skillMd.replace('Follow the URL skill workflow carefully.', 'Updated URL workflow instructions.');
    const message = await updateSkill({ db: h.db, cfg: h.cfg, ownerId: h.ownerId, skill: row, budget: new Budget(20), token: null });
    expect(message).toMatch(/Updated "url-skill"/);
    expect((await getSkill(h.db, h.ownerId, 'url-skill'))!.instructions).toContain('Updated URL workflow instructions.');

    await expect(
      installSkillFromUrl({ db: h.db, ownerId: h.ownerId, url: 'http://raw.githubusercontent.com/example/skills/main/SKILL.md', budget: new Budget(20) }),
    ).rejects.toThrow(/https/);
  });

  it('runs the /skill new wizard end-to-end and /skill upload with an uploaded document', async () => {
    const h = await createHarness();
    const bot = createBot(h);
    const tg = bot.tg;
    tg.override = (method, params) => {
      if (method === 'getFile') return jsonResponse({ ok: true, result: { file_id: params.file_id, file_size: 200, file_path: 'docs/SKILL.md' } });
      return null;
    };
    const uploadBytes = new TextEncoder().encode(skillMd.replace('url-skill', 'uploaded-skill'));
    installFetch([tg.route, binaryRoute('docs/SKILL.md', uploadBytes)]);

    await bot.text('/skill new');
    expect(tg.lastText()).toContain('New skill');
    expect((await pendingState(h)).step).toBe('name');

    await bot.text('wizard-skill');
    expect((await pendingState(h)).step).toBe('description');
    await bot.text('A skill created through the Telegram wizard');
    await bot.text('/skip'); // tools
    expect((await pendingState(h)).step).toBe('triggers');
    await bot.text('/skip'); // triggers
    expect((await pendingState(h)).step).toBe('instructions');
    await bot.text('Follow the wizard instructions: always be precise and concise.');
    expect(await pendingState(h)).toBeNull();
    expect(tg.lastText()).toContain('wizard-skill');
    const wizardSkill = (await getSkill(h.db, h.ownerId, 'wizard-skill'))!;
    expect(wizardSkill.source).toBe('agent');
    expect(wizardSkill.description).toBe('A skill created through the Telegram wizard');

    await bot.text('/skill upload');
    expect(await pendingState(h)).toMatchObject({ kind: 'skill_upload' });
    const updateId = bot.peekId();
    await bot.raw(
      mediaMessage(updateId, {
        document: { file_id: 'skill-doc', file_name: 'SKILL.md', mime_type: 'text/markdown', file_size: uploadBytes.length },
      }),
    );
    expect(await pendingState(h)).toBeNull();
    const uploaded = (await getSkill(h.db, h.ownerId, 'uploaded-skill'))!;
    expect(uploaded.source).toBe('upload');
    expect(uploaded.source_ref).toBe('SKILL.md');
    expect(tg.lastText()).toMatch(/uploaded-skill|saved to D1/);
  });
});

describe('MCP servers over Streamable HTTP', () => {
  const MCP_URL = 'https://mcp.test/mcp';

  function mcpRoutes(state: { calls: FetchCall[]; tools: Array<Record<string, unknown>> }): FetchRoute {
    return (call) => {
      if (!call.url.startsWith('https://mcp.test/')) return undefined;
      state.calls.push(call);
      const body = call.json();
      if (body.method === 'initialize') {
        return jsonResponse(
          { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1.0' } } },
          200,
          { 'mcp-session-id': 'sess-1' },
        );
      }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (body.method === 'tools/list') return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { tools: state.tools } });
      if (body.method === 'tools/call') {
        const name = body.params?.name;
        if (name === 'echo') {
          return jsonResponse({
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: `echo:${body.params?.arguments?.text}` }] },
          });
        }
        if (name === 'sse_tool') {
          const payload = JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'from-sse' }] } });
          return textResponse(`event: message\ndata: ${payload}\n\n`, 200, 'text/event-stream');
        }
        if (name === 'failing') {
          return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { isError: true, content: [{ type: 'text', text: 'tool exploded' }] } });
        }
      }
      return jsonResponse({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } });
    };
  }

  it('validates URLs and headers, encrypts headers, and refreshes tools with a full handshake', async () => {
    const h = await createHarness();
    const state = { calls: [] as FetchCall[], tools: [{ name: 'echo', description: 'Echo text', inputSchema: { type: 'object' } }, { name: 'sse_tool', description: 'SSE answer' }] };
    installFetch([mcpRoutes(state)]);

    expect(validateMcpHeaders('Content-Type: text/plain').error).toMatch(/managed/);
    expect(validateMcpHeaders('Authorization: Bearer abc\nX-Tenant: t1')).toEqual({
      headers: { Authorization: 'Bearer abc', 'X-Tenant': 't1' },
    });
    await expect(
      createMcpServer({ db: h.db, ownerId: h.ownerId, name: 'x', url: 'http://mcp.test/mcp', box: h.box }),
    ).rejects.toThrow(McpServerError);
    await expect(
      createMcpServer({ db: h.db, ownerId: h.ownerId, name: 'x', url: 'https://127.0.0.1/mcp', box: h.box }),
    ).rejects.toThrow(McpServerError);

    const server = await createMcpServer({
      db: h.db,
      ownerId: h.ownerId,
      name: 'weather',
      url: MCP_URL,
      headers: { Authorization: 'Bearer super-secret-token' },
      box: h.box,
    });
    expect(server.id).toBe('mcp_weather');
    expect(server.headers_enc).toBeTruthy();
    expect(server.headers_enc).not.toContain('super-secret-token');

    const refreshed = await refreshMcpServer({ db: h.db, ownerId: h.ownerId, server, budget: new Budget(20), box: h.box });
    expect(refreshed.tools.map((t) => t.name)).toEqual(['echo', 'sse_tool']);
    const row = (await getMcpServer(h.db, h.ownerId, 'weather'))!;
    expect(row.last_status).toBe('ok');
    expect(row.last_error).toBeNull();
    expect(parseMcpTools(row).map((t) => t.name)).toEqual(['echo', 'sse_tool']);

    // Handshake order and headers.
    expect(state.calls.map((c) => c.json().method)).toEqual(['initialize', 'notifications/initialized', 'tools/list']);
    expect(state.calls[0]!.headers.authorization).toBe('Bearer super-secret-token');
    expect(state.calls[0]!.headers.accept).toContain('application/json');
    expect(state.calls[0]!.headers.accept).toContain('text/event-stream');
    expect(state.calls[0]!.headers['mcp-protocol-version']).toBeUndefined();
    expect(state.calls[1]!.headers['mcp-protocol-version']).toBe('2025-06-18');
    expect(state.calls[1]!.headers['mcp-session-id']).toBe('sess-1');

    // JSON and SSE tool results plus error flag.
    const echoed = await callMcpTool({ server: row, tool: 'echo', toolArgs: { text: 'hi' }, budget: new Budget(20), box: h.box });
    expect(echoed).toEqual({ text: 'echo:hi', isError: false });
    const sse = await callMcpTool({ server: row, tool: 'sse_tool', toolArgs: {}, budget: new Budget(20), box: h.box });
    expect(sse.text).toBe('from-sse');
    const failing = await callMcpTool({ server: row, tool: 'failing', toolArgs: {}, budget: new Budget(20), box: h.box });
    expect(failing.isError).toBe(true);
    expect(failing.text).toContain('tool exploded');

    // Client reports transport errors cleanly.
    const badClient = new McpHttpClient({ url: 'https://unreachable.test/mcp', budget: new Budget(5) });
    await expect(badClient.listTools()).rejects.toThrow(/Could not reach MCP server/);
  });

  it('exposes mcp_list, mcp_call and mcp_refresh tools to the agent', async () => {
    const h = await createHarness();
    const state = { calls: [] as FetchCall[], tools: [{ name: 'echo', description: 'Echo text' }] };
    installFetch([mcpRoutes(state)]);
    const fx = await startTestRun(h, 'use mcp');
    const ctx = await makeToolContext(h, fx);
    const run = async (name: string, args: Record<string, unknown>) => runToolSafely(getTool(name)!, args, ctx);

    const empty = await run('mcp_list', {});
    expect(empty.ok).toBe(true);
    expect(empty.content).toMatch(/No MCP servers/);

    const server = await createMcpServer({ db: h.db, ownerId: h.ownerId, name: 'weather', url: MCP_URL, box: h.box });
    expect((await run('mcp_list', {})).content).toMatch(/not refreshed/);

    const refreshed = await run('mcp_refresh', { server: 'weather' });
    expect(refreshed.ok).toBe(true);
    expect(refreshed.content).toContain('echo');
    expect((await run('mcp_list', {})).content).toMatch(/ready/);

    const called = await run('mcp_call', { server: 'weather', tool: 'echo', arguments: '{"text":"hello"}' });
    expect(called.ok).toBe(true);
    expect(called.content).toBe('echo:hello');

    const missing = await run('mcp_call', { server: 'nope', tool: 'echo' });
    expect(missing.ok).toBe(false);
    expect(missing.content).toMatch(/was not found/);

    const badArgs = await run('mcp_call', { server: 'weather', tool: 'echo', arguments: '[1,2]' });
    expect(badArgs.ok).toBe(false);
    expect(badArgs.content).toMatch(/JSON object/);

    await h.db.run('UPDATE mcp_servers SET enabled = 0 WHERE id = ?', server.id);
    const disabled = await run('mcp_call', { server: 'weather', tool: 'echo' });
    expect(disabled.ok).toBe(false);
    expect(disabled.content).toMatch(/disabled/);
  });

  it('adds an MCP server through /mcp add, lists, disables and removes it', async () => {
    const h = await createHarness();
    const bot = createBot(h);
    const tg = bot.tg;
    const state = { calls: [] as FetchCall[], tools: [{ name: 'echo', description: 'Echo text' }] };
    installFetch([tg.route, mcpRoutes(state)]);

    await bot.text('/mcp');
    expect(tg.lastText()).toMatch(/No MCP servers/);

    await bot.text('/mcp add');
    expect((await pendingState(h)).step).toBe('name');
    await bot.text('weather');
    expect((await pendingState(h)).step).toBe('url');
    await bot.text('https://mcp.test/mcp');
    expect((await pendingState(h)).step).toBe('headers');
    await bot.callback('fl:skip');
    expect(await pendingState(h)).toBeNull();
    const row = (await getMcpServer(h.db, h.ownerId, 'weather'))!;
    expect(row.last_status).toBe('ok');
    expect(parseMcpTools(row).map((t) => t.name)).toEqual(['echo']);
    expect(tg.allTexts().join('\n')).toContain('weather');

    await bot.text('/mcp list');
    expect(tg.lastText()).toContain('mcp_weather');
    expect(tg.lastText()).toContain('echo');

    await bot.text('/mcp refresh weather');
    expect(tg.lastText()).toContain('1 tool');

    await bot.text('/mcp disable weather');
    expect((await getMcpServer(h.db, h.ownerId, 'weather'))!.enabled).toBe(0);
    await bot.text('/mcp enable weather');
    expect((await getMcpServer(h.db, h.ownerId, 'weather'))!.enabled).toBe(1);

    await bot.text('/mcp remove weather');
    expect((await listMcpServers(h.db, h.ownerId)).length).toBe(0);
  });
});

describe('webhook media handling and /files', () => {
  it('stores an incoming photo, runs vision end-to-end, and forwards the image to the provider', async () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
    const s = await setupBot({ script: [() => openAiText('I see a cat.')], routes: [binaryRoute('photos/cat.jpg', jpeg)] });
    s.tg.override = (method, params) => {
      if (method === 'getFile') return jsonResponse({ ok: true, result: { file_id: params.file_id, file_size: jpeg.length, file_path: 'photos/cat.jpg' } });
      return null;
    };
    const updateId = s.bot.peekId();
    await s.bot.raw(
      mediaMessage(updateId, {
        photo: [
          { file_id: 'small', width: 90, height: 90, file_size: 100 },
          { file_id: 'large', width: 900, height: 700, file_size: jpeg.length },
        ],
      }),
    );

    expect(s.providerCalls.length).toBe(1);
    const body = s.providerCalls[0]!.json();
    const userWithImage = (body.messages as any[]).find((m) => m.role === 'user' && Array.isArray(m.content));
    expect(userWithImage).toBeTruthy();
    expect(userWithImage.content.some((p: any) => p.type === 'image_url' && p.image_url.url === `data:image/jpeg;base64,${Buffer.from(jpeg).toString('base64')}`)).toBe(true);

    const media = await listMediaFiles(s.h.db, s.h.ownerId);
    expect(media.length).toBe(1);
    expect(media[0]!.kind).toBe('photo');
    const attachments = await s.h.db.all<{ message_id: string; media_id: string; kind: string }>('SELECT * FROM message_attachments');
    expect(attachments.length).toBe(1);
    expect(attachments[0]!.media_id).toBe(media[0]!.id);
    expect(attachments[0]!.kind).toBe('photo');
    const runs = await s.h.db.all<{ id: string; status: string }>('SELECT id, status FROM runs');
    expect(runs.length).toBe(1);
    expect(runs[0]!.status).toBe('completed');
    expect(s.tg.allTexts().join('\n')).toMatch(/cat|final|answer/i);
  });

  it('imports uploaded text files into an auto-created uploads project for the agent', async () => {
    const content = '# Meeting notes\n\n- Ship the release\n- Test the bot\n';
    const bytes = new TextEncoder().encode(content);
    const s = await setupBot({ script: [() => openAiText('Notes imported.')], routes: [binaryRoute('docs/notes.md', bytes)] });
    s.tg.override = (method, params) => {
      if (method === 'getFile') return jsonResponse({ ok: true, result: { file_id: params.file_id, file_size: bytes.length, file_path: 'docs/notes.md' } });
      return null;
    };
    const updateId = s.bot.peekId();
    await s.bot.raw(
      mediaMessage(
        updateId,
        { document: { file_id: 'doc-1', file_name: 'notes.md', mime_type: 'text/markdown', file_size: bytes.length } },
        'Import these notes and list the action items.',
      ),
    );

    const settings = (await getSettings(s.h.db, s.h.ownerId))!;
    const projects = await listProjects(s.h.db, s.h.ownerId);
    expect(projects.map((p) => p.name)).toContain('uploads');
    const project = projects.find((p) => p.name === 'uploads')!;
    expect(settings.active_project_id).toBe(project.id);
    const file = await getFileRow(s.h.db, project.id, 'uploads/notes.md');
    expect(file).toBeTruthy();
    expect(file!.content).toBe(content.trim());

    expect(s.providerCalls.length).toBe(1);
    const session = await s.h.db.first<{ id: string }>('SELECT id FROM sessions LIMIT 1');
    const messages = await getMessagesAfter(s.h.db, session!.id, 0, 20);
    const user = latestUserMessage(messages)!;
    expect(user.content).toContain('Import these notes and list the action items.');
    expect(user.content).toContain('uploads/notes.md');
    const body = s.providerCalls[0]!.json();
    expect(JSON.stringify(body.messages)).toContain('uploads/notes.md');
  });

  it('extracts Office documents before importing them into the active project', async () => {
    const docx = zipStore({
      'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>Quarterly report text</w:t></w:r></w:p></w:body></w:document>',
    });
    const s = await setupBot({ script: [() => openAiText('Report read.')], routes: [binaryRoute('docs/q.docx', docx)] });
    s.tg.override = (method, params) => {
      if (method === 'getFile') return jsonResponse({ ok: true, result: { file_id: params.file_id, file_size: docx.length, file_path: 'docs/q.docx' } });
      return null;
    };
    const h = s.h;
    const project = await createProject(h.db, h.ownerId, { name: 'reports' });
    await updateSettings(h.db, String(TEST_OWNER_ID), { active_project_id: project.id });
    const session = await h.db.first<{ id: string }>('SELECT id FROM sessions LIMIT 1');
    if (session) await updateSession(h.db, h.ownerId, session.id, { project_id: project.id });
    const updateId = s.bot.peekId();
    await s.bot.raw(
      mediaMessage(updateId, {
        document: {
          file_id: 'docx-1',
          file_name: 'q3.docx',
          mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          file_size: docx.length,
        },
      }),
    );
    const file = await getFileRow(h.db, project.id, 'uploads/q3.docx');
    expect(file).toBeTruthy();
    expect(file!.content).toContain('Quarterly report text');
    expect(s.providerCalls.length).toBe(1);
  });

  it('stores video/audio media, lists it, re-sends it and deletes it with /files', async () => {
    const videoBytes = new Uint8Array(2048).fill(7);
    const s = await setupBot({ provider: false, routes: [binaryRoute('videos/clip.mp4', videoBytes)] });
    s.tg.override = (method, params) => {
      if (method === 'getFile') return jsonResponse({ ok: true, result: { file_id: params.file_id, file_size: videoBytes.length, file_path: 'videos/clip.mp4' } });
      return null;
    };
    const updateId = s.bot.peekId();
    await s.bot.raw(
      mediaMessage(updateId, { video: { file_id: 'vid-1', file_name: 'clip.mp4', mime_type: 'video/mp4', file_size: videoBytes.length } }),
    );
    expect(s.providerCalls.length).toBe(0);
    expect(s.tg.allTexts().join('\n')).toContain('clip.mp4');
    const media = await listMediaFiles(s.h.db, s.h.ownerId);
    expect(media.length).toBe(1);
    expect(media[0]!.kind).toBe('video');
    const id = media[0]!.id;

    await s.bot.text('/files');
    expect(s.tg.lastText()).toContain(id);
    expect(s.tg.lastText()).toContain('video');

    await s.bot.text(`/files send ${id}`);
    const videos = s.tg.methods('sendVideo');
    expect(videos.length).toBe(1);
    expect(String(videos[0]!.params.chat_id)).toBe(TEST_OWNER_ID);
    expect(s.tg.lastText()).toContain('clip.mp4 sent');

    await s.bot.text(`/files info ${id}`);
    expect(s.tg.lastText()).toContain('video/mp4');

    await s.bot.text(`/files delete ${id}`);
    expect((await listMediaFiles(s.h.db, s.h.ownerId)).length).toBe(0);
    await s.bot.text(`/files send ${id}`);
    expect(s.tg.lastText()).toContain('not found');
  });

  it('rejects oversized media before downloading and acknowledges voice notes', async () => {
    const s = await setupBot({ provider: false });
    let getFileCalls = 0;
    s.tg.override = (method, params) => {
      if (method === 'getFile') {
        getFileCalls++;
        return jsonResponse({ ok: true, result: { file_id: params.file_id, file_size: 4, file_path: 'voice/v.ogg' } });
      }
      return null;
    };
    installFetch([
      s.tg.route,
      binaryRoute('voice/v.ogg', new Uint8Array([1, 2, 3, 4])),
    ]);
    const tooBig = s.bot.peekId();
    await s.bot.raw(
      mediaMessage(tooBig, { document: { file_id: 'big', file_name: 'huge.pdf', mime_type: 'application/pdf', file_size: MAX_MEDIA_BYTES + 1 } }),
    );
    expect(getFileCalls).toBe(0);
    expect(s.tg.lastText()).toMatch(/too large/i);

    const voiceId = tooBig + 1;
    await s.bot.raw(
      mediaMessage(voiceId, { voice: { file_id: 'voice-1', mime_type: 'audio/ogg', file_size: 4 } }),
    );
    expect(getFileCalls).toBe(1);
    const media = await listMediaFiles(s.h.db, s.h.ownerId);
    const voice = media.find((m) => m.kind === 'voice' && m.mime === 'audio/ogg');
    expect(voice).toBeTruthy();
    const allTexts = s.tg.allTexts().join('\n');
    expect(allTexts).toContain(voice!.id);
    expect(allTexts).toContain(`voice-${voiceId}`);
  });
});
