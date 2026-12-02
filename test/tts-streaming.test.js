const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { TextSplitterStream } = require('kokoro-js');
const { CopilotLLMService } = require('../src/main/llm/copilot-llm-service.js');
const { createCopilotClient } = require('../src/main/llm/copilot-auth.js');
const { OpenAITTSService } = require('../src/main/tts/openai-tts-service.js');

/** Minimal fake CopilotSession that supports session.on(type, fn) + send(). */
function makeFakeSession() {
  const ee = new EventEmitter();
  const sent = [];
  let aborted = 0;
  return {
    sessionId: 'fake-session',
    sent,
    get aborted() { return aborted; },
    on(type, fn) {
      ee.on(type, fn);
      return () => ee.off(type, fn);
    },
    emit(type, evt) { ee.emit(type, evt); },
    async send(opts) {
      sent.push(opts);
      return `msg-${sent.length}`;
    },
    abort() { aborted++; return Promise.resolve(); },
  };
}

test('multi-output Copilot turn flushes Kokoro TextSplitterStream between outputs and separates them', async () => {
  const session = makeFakeSession();
  const svc = new CopilotLLMService();
  svc._attachSession(session);

  const splitter = new TextSplitterStream();
  const emitted = [];
  const drain = () => { while (splitter.sentences.length) emitted.push(splitter.sentences.shift()); };

  let chunks = '';
  let flushes = 0;
  let doneReply = null;
  const done = new Promise((resolve, reject) => {
    svc.input('check my files', {
      onData:  (c) => { chunks += c; splitter.push(c); drain(); },
      onFlush: ()  => { flushes++; splitter.flush(); drain(); },
      onEnd:   (r) => { doneReply = r; splitter.close(); drain(); resolve(); },
      onError: reject,
    });
  });

  await new Promise((r) => setImmediate(r));
  assert.deepEqual(session.sent, [{ prompt: 'check my files', mode: 'immediate' }]);
  assert.equal(session.aborted, 0);
  session.emit('user.message', { data: { content: 'check my files' } });

  // Output 1 (before tool call): 2 sentences. Without flush, sentence 2 stays stuck in _buffer.
  session.emit('assistant.message_delta', { data: { deltaContent: 'Sure, one sec. ' } });
  session.emit('assistant.message_delta', { data: { deltaContent: 'Let me check.' } });
  assert.deepEqual(emitted, ['Sure, one sec.']);

  session.emit('assistant.message', { data: { content: 'Sure, one sec. Let me check.' } });
  assert.equal(flushes, 1);
  assert.deepEqual(emitted, ['Sure, one sec.', 'Let me check.']);

  // Tool-only message and sub-agent chatter must be ignored.
  session.emit('assistant.message_delta', { agentId: 'sub-1', data: { deltaContent: 'subagent noise.' } });
  session.emit('assistant.message', { agentId: 'sub-1', data: { content: 'subagent noise.' } });
  session.emit('assistant.message', { data: { content: '' } });
  assert.equal(flushes, 1);

  // Output 2 (after tool call): must not glue onto Output 1 and must flush before session.idle.
  session.emit('assistant.message_delta', { data: { deltaContent: 'Here is the answer! ' } });
  session.emit('assistant.message_delta', { data: { deltaContent: 'All done.' } });
  session.emit('assistant.message', { data: { content: 'Here is the answer! All done.' } });
  assert.equal(flushes, 2);
  assert.deepEqual(emitted, ['Sure, one sec.', 'Let me check.', 'Here is the answer!', 'All done.']);

  session.emit('session.idle', { data: {} });
  await done;

  assert.equal(chunks, 'Sure, one sec. Let me check.\nHere is the answer! All done.');
  assert.equal(doneReply, chunks);
  assert.deepEqual(emitted, ['Sure, one sec.', 'Let me check.', 'Here is the answer!', 'All done.']);
});

test('non-streaming assistant.message emits content once and flushes', async () => {
  const session = makeFakeSession();
  const svc = new CopilotLLMService();
  svc._attachSession(session);

  const events = [];
  const done = new Promise((resolve, reject) => {
    svc.input('hi', {
      onData:  (c) => events.push(['data', c]),
      onFlush: ()  => events.push(['flush']),
      onEnd:   (r) => { events.push(['end', r]); resolve(); },
      onError: reject,
    });
  });

  await new Promise((r) => setImmediate(r));
  session.emit('user.message', { data: { content: 'hi' } });
  session.emit('assistant.message', { data: { content: 'Working on it' } });
  session.emit('assistant.message', { data: { content: 'Finished!' } });
  session.emit('session.idle', { data: {} });
  await done;

  assert.deepEqual(events, [
    ['data', 'Working on it'],
    ['flush'],
    ['data', '\n'],
    ['data', 'Finished!'],
    ['flush'],
    ['end', 'Working on it\nFinished!'],
  ]);
});

test('steering barge-in never calls session.abort(), suppresses stale deltas, and receives subagent notifications', async () => {
  const session = makeFakeSession();
  const svc = new CopilotLLMService();
  svc._attachSession(session);

  const events = [];
  svc.setHandlers({
    onStart: ()  => events.push(['start']),
    onData:  (c) => events.push(['data', c]),
    onFlush: ()  => events.push(['flush']),
    onEnd:   (r) => events.push(['end', r]),
    onError: (e) => events.push(['error', e.message]),
  });

  // Turn 1 starts streaming.
  svc.input('first');
  await new Promise((r) => setImmediate(r));
  session.emit('user.message', { data: { content: 'first' } });
  session.emit('assistant.message_delta', { data: { deltaContent: 'Old reply ' } });

  // User barges in mid-turn: steers with mode:'immediate', never aborts session.
  svc.input('steer now');
  await new Promise((r) => setImmediate(r));
  assert.equal(session.aborted, 0);
  assert.deepEqual(session.sent[1], { prompt: 'steer now', mode: 'immediate' });

  // Residual deltas / idle from Turn 1 before the steering user.message are suppressed.
  session.emit('assistant.message_delta', { data: { deltaContent: 'stale tail.' } });
  session.emit('assistant.message', { data: { content: 'Old reply stale tail.' } });
  session.emit('session.idle', { data: {} });

  // Copilot accepts steering message and replies.
  session.emit('user.message', { data: { content: 'steer now' } });
  session.emit('assistant.message_delta', { data: { deltaContent: 'Steered reply.' } });
  session.emit('assistant.message', { data: { content: 'Steered reply.' } });

  // Later, a background subagent completes and wakes the root agent.
  session.emit('system.notification', { data: { content: 'Agent completed' } });
  session.emit('assistant.message_delta', { data: { deltaContent: 'Subagent done.' } });
  session.emit('assistant.message', { data: { content: 'Subagent done.' } });
  session.emit('session.idle', { data: {} });

  assert.deepEqual(events, [
    ['start'],
    ['data', 'Old reply '],
    ['start'],
    ['data', 'Steered reply.'],
    ['flush'],
    ['start'],
    ['data', 'Subagent done.'],
    ['flush'],
    ['end', 'Subagent done.'],
  ]);
});

test('TTSService.stop() suppresses residual push() until next begin()', async () => {
  const svc = new OpenAITTSService();
  const spoken = [];
  svc.setWindow({ isDestroyed: () => false, webContents: { send: () => {} } });
  svc.configure({ openai: { apiKey: 'test-key' } });
  svc._synthOne = async (sentence) => { spoken.push(sentence); };

  svc.begin();
  svc.stop();
  svc.push('Should not speak after barge-in.');
  svc.flush();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(spoken, []);

  svc.begin();
  svc.push('Fresh turn.');
  svc.end();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(spoken, ['Fresh turn.']);
});

test('OpenAITTSService.flush() synthesizes buffered text without ending the utterance', async () => {
  const svc = new OpenAITTSService();
  const spoken = [];
  let ended = 0;
  svc.setWindow({
    isDestroyed: () => false,
    webContents: { send: (ch) => { if (ch === 'tts:end') ended++; } },
  });
  svc.configure({ openai: { apiKey: 'test-key' } });
  svc._synthOne = async (sentence) => { spoken.push(sentence); };

  svc.begin();
  svc.push('Checking that now'); // no terminal punctuation
  assert.deepEqual(spoken, []);

  svc.flush();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(spoken, ['Checking that now']);
  assert.equal(ended, 0, 'flush must not end the utterance');

  svc.push('All set.');
  svc.end();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(spoken, ['Checking that now', 'All set.']);
  assert.equal(ended, 1);
});

test('createCopilotClient strips inherited COPILOT_* env vars so bundled CLI is used', () => {
  const prev = process.env.COPILOT_CLI_PATH;
  process.env.COPILOT_CLI_PATH = 'C:\\fake\\other-copilot.exe';
  try {
    const client = createCopilotClient('', { noGitHubAuth: true });
    assert.equal(client.resolvedEnv.COPILOT_CLI_PATH, undefined);
    assert.notEqual(client.resolvedCliPath, 'C:\\fake\\other-copilot.exe');
    assert.match(client.resolvedCliPath.replace(/\\/g, '/'), /@github\/copilot\/index\.js$/);
  } finally {
    if (prev === undefined) delete process.env.COPILOT_CLI_PATH;
    else process.env.COPILOT_CLI_PATH = prev;
  }
});
