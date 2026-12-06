// Run: node tests/ai-provider.cjs. HTTP, SDK, database and metering are mocked.
// No network requests, credentials, production data or paid API calls are used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Module } = require('node:module');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
const cache = new Map();
const metered = [];
const sdkRequests = [];
let setting;
const success = {
  choices: [{ message: { content: 'اتصال برقرار است' } }],
  usage: { prompt_tokens: 10, completion_tokens: 80, total_tokens: 90 },
  model: 'gpt-6-luna',
};
const mocks = {
  'z-ai-web-dev-sdk': { default: { create: async () => ({ chat: { completions: {
    create: async (payload) => { sdkRequests.push(payload); return success; },
  } } }) } },
  '@/lib/db': { db: { setting: { findUnique: async () => setting ? { value: JSON.stringify(setting) } : null } } },
  '@/lib/modules/tokens/meter': {
    extractProviderUsage: (res) => ({ hasUsage: true, inputTokens: res.usage.prompt_tokens, outputTokens: res.usage.completion_tokens, model: res.model }),
    addMeteredUsage: (usage) => metered.push(usage),
    estimateTokens: () => 1,
  },
};
function load(file) {
  if (cache.has(file)) return cache.get(file).exports;
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  cache.set(file, m);
  m.require = (id) => {
    if (mocks[id]) return mocks[id];
    if (id.startsWith('.')) return load(path.resolve(path.dirname(file), id) + '.ts');
    return require(id);
  };
  m._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, file);
  return m.exports;
}
const { chatCompletion, testCustomProvider, invalidateCustomProviderCache } = load(path.join(root, 'src/lib/modules/ai/zai.ts'));
const { requestOpenAIChat } = load(path.join(root, 'src/lib/modules/ai/openai-chat.ts'));
const config = { enabled: true, name: 'test', baseUrl: 'https://api.openai.com/v1/', format: 'openai', apiKey: 'test-placeholder', model: 'gpt-6-luna', maxTokens: 1024 };
const messages = [{ role: 'user', content: 'سلام' }];
const unsupported = (param, message) => ({ status: 400, body: { error: { param, message, code: 'unsupported_parameter' } } });
async function withResponses(responses, run) {
  const original = global.fetch;
  const calls = [];
  global.fetch = async (url, options) => {
    const response = responses[calls.length];
    calls.push({ url, ...options, payload: JSON.parse(options.body) });
    assert.ok(response, 'Unexpected extra HTTP request');
    if (response instanceof Error) throw response;
    return new Response(JSON.stringify(response.body ?? success), { status: response.status ?? 200 });
  };
  try { await run(calls); } finally { global.fetch = original; }
}
async function chat(cfg, opts = {}) {
  setting = cfg;
  invalidateCustomProviderCache();
  return chatCompletion(messages, opts);
}

async function main() {
  await withResponses([{}], async (calls) => {
    const result = await testCustomProvider(config);
    assert.equal(result.ok, true);
    assert.equal(result.reply, success.choices[0].message.content);
    assert.equal(calls[0].url, 'https://api.openai.com/v1/chat/completions');
    assert.equal(calls[0].payload.max_completion_tokens, 4096);
    assert.equal(calls[0].payload.max_tokens, undefined);
    assert.equal(calls[0].payload.temperature, undefined);
  });
  await withResponses([{}], async (calls) => {
    const result = await chat(config, { maxTokens: 2000, temperature: 0.3 });
    assert.equal(calls[0].payload.max_completion_tokens, 1024);
    assert.deepEqual(result.usage, success.usage);
    assert.equal(result.model, success.model);
    assert.deepEqual(metered.at(-1), { inputTokens: 10, outputTokens: 80, model: success.model });
    assert.equal(sdkRequests.length, 0, 'Valid OpenAI response must not fall back to ZAI');
  });
  for (const model of ['gpt-5', 'gpt-5.2', 'gpt-6.2-sol', 'o1', 'o3-mini', 'o4-mini-2025-04-16', 'ft:gpt-5-2025-08-07:test']) {
    await withResponses([{}], async (calls) => {
      assert.equal((await testCustomProvider({ ...config, model })).ok, true);
      assert.equal(calls[0].payload.temperature, undefined, model);
      assert.equal(calls[0].payload.max_completion_tokens, 4096, model);
    });
  }
  await withResponses([{}], async (calls) => {
    assert.equal((await testCustomProvider({ ...config, model: 'gpt-4o' })).ok, true);
    assert.equal(calls[0].payload.temperature, 0);
    assert.equal(calls[0].payload.max_completion_tokens, 32);
  });
  console.log('PASS official GPT-6 Luna, GPT-5+, o-series, legacy models, token cap and metering');

  const compatible = { ...config, baseUrl: 'https://compatible.example/v1', model: 'glm-4.5' };
  await withResponses([{}], async (calls) => {
    await chat(compatible, { maxTokens: 512, temperature: 0.3 });
    assert.equal(calls[0].payload.max_tokens, 512);
    assert.equal(calls[0].payload.max_completion_tokens, undefined);
    assert.equal(calls[0].payload.temperature, 0.3);
  });
  await withResponses([
    unsupported('max_tokens', "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead."),
    unsupported('temperature', "Unsupported value: 'temperature' does not support 0.8 with this model."),
    {},
  ], async (calls) => {
    const result = await requestOpenAIChat(compatible, messages, {}, 110000);
    assert.deepEqual(result.usage, success.usage);
    assert.equal(calls.length, 3);
    assert.equal(calls[1].payload.max_completion_tokens, 1024);
    assert.equal(calls[1].payload.max_tokens, undefined);
    assert.equal(calls[2].payload.temperature, undefined);
    assert.ok(calls.every((c) => c.signal === calls[0].signal), 'One deadline across corrections');
    assert.ok(calls.every((c) => c.payload.model === compatible.model));
  });
  console.log('PASS compatible provider legacy payload and bounded parameter corrections');

  for (const response of [
    { status: 401 }, { status: 429 }, { status: 500 },
    { status: 400, body: { error: { param: 'model', message: 'Unknown model' } } },
    { status: 400, body: { error: { param: 'temperature', message: 'Value must be between 0 and 2' } } },
    { status: 400, body: 'unsupported max_tokens: use max_completion_tokens' },
    new Error('test network failure'),
  ]) {
    await withResponses([response], async (calls) => {
      await assert.rejects(() => requestOpenAIChat(compatible, messages, {}, 110000));
      assert.equal(calls.length, 1);
    });
  }
  await withResponses([
    unsupported('max_tokens', 'Unsupported parameter; use max_completion_tokens'),
    unsupported('temperature', 'Unsupported temperature'),
    unsupported('temperature', 'Unsupported temperature'),
  ], async (calls) => {
    await assert.rejects(() => requestOpenAIChat(compatible, messages, {}, 110000), /custom-api 400/);
    assert.equal(calls.length, 3);
  });
  console.log('PASS no retries for auth, limits, server, network or unrelated validation failures');

  await withResponses([{ body: { content: [{ type: 'text', text: 'اتصال برقرار است' }] } }], async (calls) => {
    assert.equal((await testCustomProvider({ ...config, baseUrl: 'https://anthropic.example', format: 'anthropic', model: 'claude-test' })).ok, true);
    assert.equal(calls[0].url, 'https://anthropic.example/v1/messages');
    assert.equal(calls[0].payload.max_tokens, 32);
    assert.equal(calls[0].payload.max_completion_tokens, undefined);
    assert.equal(calls[0].headers['x-api-key'], config.apiKey);
  });
  await withResponses([], async () => {
    await chat(null, { maxTokens: 123, temperature: 0.2 });
    assert.equal(sdkRequests.at(-1).max_tokens, 123);
    assert.equal(sdkRequests.at(-1).temperature, 0.2);
  });
  await withResponses([{ body: { choices: [{ message: { content: null } }] } }], async (calls) => {
    assert.equal((await testCustomProvider(config)).ok, false);
    assert.equal(calls.length, 1, 'Never regenerate a successful but empty response');
  });
  console.log('PASS Anthropic and ZAI unchanged; empty connection test reports failure');
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
