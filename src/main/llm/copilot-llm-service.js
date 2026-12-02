/**
 * copilot-llm-service.js — The LLM backend: GitHub Copilot via @github/copilot-sdk.
 *
 * KuroChan is Copilot-only. This service owns the whole LLM pipeline: it keeps a
 * persistent server-side Copilot session (conversation history lives in the CLI),
 * steers with `mode: 'immediate'` (never calling `session.abort()`, which would
 * cancel running background subagents), and streams ONLY root-agent assistant
 * reply text — reasoning, tool activity, and sub-agent chatter are suppressed.
 *
 * On-demand: configuring never spawns the CLI; the client/session start lazily and
 * asynchronously on the first message (or a Settings reset). Persistence: the
 * session id is written to the config file (via the injected onSessionId callback)
 * so the same conversation resumes across launches.
 */
const { approveAll } = require('@github/copilot-sdk');
const { createCopilotClient } = require('./copilot-auth.js');

class CopilotLLMService {
  constructor() {
    this._soul            = '';
    this._token           = '';
    this._model           = '';
    this._reasoningEffort = null;
    this._contextTier     = 'default';
    this._sessionId       = null;
    this._provider        = null; // BYOK ProviderConfig (normalized) or null
    this._client          = null;
    this._session         = null;
    this._sessionUnsubs   = [];
    this._initPromise     = null;
    this._onSessionId     = null; // (id: string|null) => void — persist to config
    this._handlers        = {};   // { onStart, onData, onFlush, onEnd, onError }
    this._pendingSends    = 0;    // user sends awaiting their user.message event
    this._outputActive    = false;
    this._streamed        = '';
    this._msgStreamed     = false;
    this._needsSep        = false;
  }

  /** Inject main-process dependencies (session-id persistence). */
  setDeps(deps = {}) {
    if (typeof deps.onSessionId === 'function') this._onSessionId = deps.onSessionId;
  }

  /** Register output stream callbacks (also updated on input()). */
  setHandlers(handlers = {}) {
    this._handlers = handlers || {};
  }

  /**
   * Store config only — never starts the CLI here (on-demand contract).
   * Tears down any existing client if material settings changed so the next
   * message re-initializes with the new values.
   */
  configure(llmConfig) {
    this._soul = (llmConfig && llmConfig.character) || '';
    const c = (llmConfig && llmConfig.copilot) || {};
    const newToken   = (c.token || '').trim();
    const newModel   = (c.model || '').trim();
    const newEffort  = c.reasoningEffort || null;
    const newTier    = c.contextTier || 'default';
    const newSession = (c.sessionId || '').trim() || null;
    const newProvider = this._normalizeProvider(c.provider);
    const newProviderKey = newProvider ? JSON.stringify(newProvider) : '';

    const changed =
      newToken   !== this._token ||
      newModel   !== this._model ||
      newEffort  !== this._reasoningEffort ||
      newTier    !== this._contextTier ||
      newSession !== this._sessionId ||
      newProviderKey !== (this._provider ? JSON.stringify(this._provider) : '');

    this._token           = newToken;
    this._model           = newModel;
    this._reasoningEffort = newEffort;
    this._contextTier     = newTier;
    this._sessionId       = newSession;
    this._provider        = newProvider;

    if (changed) this._teardown();
  }

  /**
   * Normalize the raw `copilot.provider` config from settings into a clean
   * BYOK descriptor, or null when BYOK is disabled / no endpoint is set.
   */
  _normalizeProvider(raw) {
    const p = raw || {};
    const baseUrl = (p.baseUrl || '').trim();
    if (!p.enabled || !baseUrl) return null;
    const toPosInt = (v) => (Number(v) > 0 ? Math.floor(Number(v)) : 0);
    return {
      type:    p.type || 'openai',
      baseUrl,
      apiKey:  (p.apiKey || '').trim(),
      model:   (p.model || '').trim(),
      wireApi: (p.wireApi || '').trim(),
      azureApiVersion: (p.azureApiVersion || '').trim(),
      reasoningEffort: (p.reasoningEffort || '').trim(),
      maxPromptTokens: toPosInt(p.maxPromptTokens),
      maxOutputTokens: toPosInt(p.maxOutputTokens),
    };
  }

  /** Build a CopilotClient appropriate for the active mode (BYOK vs GitHub). */
  _makeClient() {
    return this._provider
      ? createCopilotClient('', { noGitHubAuth: true })
      : createCopilotClient(this._token);
  }

  /**
   * Send (or steer with) a user message using `mode: 'immediate'`. Never calls
   * `session.abort()`, so background subagents stay alive. Any residual deltas
   * from an in-flight turn are suppressed until this user message is accepted.
   */
  input(text, handlers) {
    if (handlers) this._handlers = handlers;
    if (!text) {
      if (this._handlers.onError) this._handlers.onError(new Error('No user message to send.'));
      return;
    }

    this._pendingSends++;
    this._outputActive = false;
    this._streamed     = '';
    this._msgStreamed  = false;
    this._needsSep     = false;

    this._ensureSession()
      .then((session) => session.send({ prompt: text, mode: 'immediate' }))
      .catch((err) => {
        if (this._pendingSends > 0) this._pendingSends--;
        if (this._handlers.onError) {
          this._handlers.onError(err instanceof Error ? err : new Error(String(err)));
        }
      });
  }

  /** Build the SessionConfig / ResumeSessionConfig shared options. */
  _sessionConfig() {
    const config = {
      onPermissionRequest: approveAll, // auto-allow every tool
      streaming: true,                 // emit assistant.message_delta chunks as generated
    };
    if (this._provider) {
      // BYOK: route inference to the user's own endpoint. `model` is REQUIRED.
      const pv = { type: this._provider.type, baseUrl: this._provider.baseUrl };
      if (this._provider.apiKey)  pv.apiKey  = this._provider.apiKey;
      if (this._provider.wireApi) pv.wireApi = this._provider.wireApi;
      if (this._provider.type === 'azure' && this._provider.azureApiVersion) {
        pv.azure = { apiVersion: this._provider.azureApiVersion };
      }
      // The runtime can't infer a custom model's limits — let the user cap the
      // prompt (so the persistent conversation is compacted in time) and output.
      if (this._provider.maxPromptTokens) pv.maxPromptTokens = this._provider.maxPromptTokens;
      if (this._provider.maxOutputTokens) pv.maxOutputTokens = this._provider.maxOutputTokens;
      config.provider = pv;
      if (this._provider.model) config.model = this._provider.model;
      // Only meaningful if the custom model supports it (e.g. o-series, R1).
      if (this._provider.reasoningEffort) config.reasoningEffort = this._provider.reasoningEffort;
    } else {
      // GitHub Copilot: model + reasoning effort + context tier come from the
      // account's model metadata (default/long_context is a Copilot routing tier).
      if (this._model) config.model = this._model;
      if (this._reasoningEffort) config.reasoningEffort = this._reasoningEffort;
      if (this._contextTier) config.contextTier = this._contextTier;
    }
    if (this._soul) config.systemMessage = { mode: 'replace', content: this._soul };
    return config;
  }

  /**
   * Lazily (and asynchronously) start the client + session on first use.
   * Reuses an existing client if present. Resumes the saved session id when
   * available, otherwise creates a new session and persists its id.
   */
  async _ensureSession() {
    if (this._session) return this._session;
    if (this._initPromise) return this._initPromise;

    this._initPromise = (async () => {
      if (this._provider) {
        if (!this._provider.model) {
          throw new Error('Custom endpoint (BYOK) requires a model name. Open Settings → GitHub Copilot → Custom model endpoint and set the Model.');
        }
      } else if (!this._token) {
        throw new Error('GitHub Copilot is not logged in. Open Settings → GitHub Copilot → Log in (or enable a custom endpoint).');
      }
      if (!this._client) {
        const client = this._makeClient();
        await client.start();
        this._client = client;
      }
      const client = this._client;
      const cfg = this._sessionConfig();

      let session = null;
      if (this._sessionId) {
        try { session = await client.resumeSession(this._sessionId, cfg); }
        catch { session = null; } // stale/missing session id — fall through to create
      }
      if (!session) {
        session = await client.createSession(cfg);
        this._sessionId = session.sessionId;
        if (this._onSessionId) { try { this._onSessionId(session.sessionId); } catch { /* ignore */ } }
      }
      this._attachSession(session);
      return session;
    })();

    try {
      return await this._initPromise;
    } finally {
      this._initPromise = null;
    }
  }

  _startOutput() {
    this._outputActive = true;
    this._streamed     = '';
    this._msgStreamed  = false;
    this._needsSep     = false;
    if (this._handlers.onStart) this._handlers.onStart();
  }

  _emitChunk(chunk) {
    if (!this._outputActive) this._startOutput();
    if (this._needsSep && this._streamed && !/\s$/.test(this._streamed)) {
      this._streamed += '\n';
      if (this._handlers.onData) this._handlers.onData('\n');
    }
    this._needsSep    = false;
    this._msgStreamed = true;
    this._streamed   += chunk;
    if (this._handlers.onData) this._handlers.onData(chunk);
  }

  /**
   * Attach persistent listeners to `session` for the root agent's output.
   * Stays attached across turns and background subagent wake-ups so steering
   * and subagent completion notifications stream cleanly without `session.abort()`.
   */
  _attachSession(session) {
    this._detachSession();
    this._session = session;

    const sub = (type, fn) => {
      const u = session.on(type, fn);
      if (typeof u === 'function') this._sessionUnsubs.push(u);
    };

    sub('user.message', (e) => {
      if (e && (e.agentId || (e.data && (e.data.source || e.data.isAutopilotContinuation)))) return;
      if (this._pendingSends > 0) this._pendingSends--;
      if (this._pendingSends === 0) this._startOutput();
    });

    sub('system.notification', (e) => {
      if (e && e.agentId) return;
      // Background agent completed: next assistant reply gets a fresh chat/TTS start.
      if (this._pendingSends === 0 && !this._msgStreamed) this._outputActive = false;
    });

    sub('assistant.message_delta', (e) => {
      if ((e && e.agentId) || this._pendingSends > 0) return;
      const d = e && e.data && e.data.deltaContent;
      if (d) this._emitChunk(d);
    });

    sub('assistant.message', (e) => {
      if ((e && e.agentId) || this._pendingSends > 0) return;
      const content = e && e.data && e.data.content;
      if (!this._msgStreamed && content) this._emitChunk(content);
      if (this._msgStreamed) {
        this._msgStreamed = false;
        this._needsSep    = true;
        if (this._handlers.onFlush) this._handlers.onFlush();
      }
    });

    sub('session.idle', () => {
      if (this._pendingSends > 0) return;
      if (this._outputActive) {
        const reply = this._streamed;
        this._outputActive = false;
        this._msgStreamed  = false;
        this._needsSep     = false;
        if (this._handlers.onEnd) this._handlers.onEnd(reply);
      }
    });

    sub('session.error', (e) => {
      if (e && e.agentId) return;
      this._pendingSends = 0;
      this._outputActive = false;
      this._msgStreamed  = false;
      this._needsSep     = false;
      if (this._handlers.onError) {
        this._handlers.onError(new Error((e && e.data && e.data.message) || 'Copilot session error'));
      }
    });
  }

  _detachSession() {
    for (const u of this._sessionUnsubs) { try { u(); } catch { /* ignore */ } }
    this._sessionUnsubs = [];
    this._session       = null;
    this._pendingSends  = 0;
    this._outputActive  = false;
    this._streamed      = '';
    this._msgStreamed   = false;
    this._needsSep      = false;
  }

  /**
   * Reset: delete the current session and start a brand-new one. Used by the
   * "Reset / New session" button in Settings. Returns the new session id.
   */
  async resetSession() {
    const oldId = this._sessionId;
    this._detachSession();
    this._initPromise = null;
    if (!this._client && (this._token || this._provider)) {
      try { this._client = this._makeClient(); await this._client.start(); }
      catch { this._client = null; }
    }
    if (this._client && oldId) { try { await this._client.deleteSession(oldId); } catch { /* ignore */ } }
    this._sessionId = null;
    if (this._onSessionId) { try { this._onSessionId(null); } catch { /* ignore */ } }
    if (this._token || this._provider) { await this._ensureSession(); } // create + persist fresh id
    return this._sessionId;
  }

  /** Stop the client without deleting the session (config changed / shutdown). */
  _teardown() {
    const client = this._client;
    this._client = null;
    this._detachSession();
    this._initPromise = null;
    if (client) { client.stop().catch(() => {}); }
  }

  /** Graceful shutdown — stop the spawned CLI to avoid orphan processes. */
  async dispose() {
    const client = this._client;
    this._client = null;
    this._detachSession();
    this._initPromise = null;
    if (client) { try { await client.stop(); } catch { /* ignore */ } }
  }
}

module.exports = { CopilotLLMService };
