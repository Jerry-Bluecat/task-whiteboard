// Minimal browser-side mock of @modelcontextprotocol/ext-apps App for local preview in work/agy-preview/
// Communicates with parent host.html via window.parent.postMessage.

export class App {
  constructor(info, capabilities = {}, options = {}) {
    this._info = info;
    this._capabilities = capabilities;
    this._options = options;
    this._hostContext = {};
    this._hostCapabilities = {};
    this._pending = new Map();
    this._nextId = 1;
    this.onhostcontextchanged = null;
    this.ontoolresult = null;
    this.onteardown = null;
    this.ontoolcancelled = null;

    this._onMessage = (event) => {
      if (event.source !== window.parent) return;
      const msg = event.data;
      if (!msg || typeof msg !== "object" || msg.channel !== "mock-cindy-mcp-app") return;

      if (msg.type === "response" && this._pending.has(msg.id)) {
        const { resolve, reject } = this._pending.get(msg.id);
        this._pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error));
        else resolve(msg.result);
        return;
      }

      if (msg.type === "host-context-changed") {
        this._hostContext = { ...this._hostContext, ...(msg.context || {}) };
        if (typeof this.onhostcontextchanged === "function") {
          this.onhostcontextchanged(this._hostContext);
        }
        return;
      }

      if (msg.type === "tool-result") {
        if (typeof this.ontoolresult === "function") {
          this.ontoolresult(msg.result);
        }
        return;
      }

      if (msg.type === "teardown") {
        if (typeof this.onteardown === "function") {
          Promise.resolve(this.onteardown()).catch(() => {});
        }
      }
    };
    window.addEventListener("message", this._onMessage);
  }

  _request(method, params, options) {
    return new Promise((resolve, reject) => {
      const id = this._nextId++;
      const signal = options?.signal;
      const onAbort = () => {
        if (this._pending.has(id)) {
          this._pending.delete(id);
          window.parent.postMessage({ channel: "mock-cindy-mcp-app", type: "cancel", id }, "*");
          reject(new DOMException("Aborted", "AbortError"));
        }
      };
      if (signal?.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      this._pending.set(id, {
        resolve: (val) => {
          if (signal) signal.removeEventListener("abort", onAbort);
          resolve(val);
        },
        reject: (err) => {
          if (signal) signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      });

      window.parent.postMessage(
        { channel: "mock-cindy-mcp-app", type: "request", id, method, params },
        "*"
      );
    });
  }

  async connect() {
    const init = await this._request("ui/initialize", {
      appInfo: this._info,
      capabilities: this._capabilities,
      options: this._options,
    });
    this._hostContext = init.hostContext || {};
    this._hostCapabilities = init.hostCapabilities || {};
    return init;
  }

  getHostContext() {
    return this._hostContext;
  }

  getHostCapabilities() {
    return this._hostCapabilities;
  }

  callServerTool(params, options) {
    return this._request("tools/call", params, options);
  }

  updateModelContext(params, options) {
    return this._request("ui/update-model-context", params, options);
  }

  sendMessage(params, options) {
    return this._request("ui/message", params, options);
  }

  openLink(params, options) {
    return this._request("ui/open-link", params, options);
  }

  requestDisplayMode(params, options) {
    return this._request("ui/request-display-mode", params, options);
  }

  async close() {
    window.removeEventListener("message", this._onMessage);
  }
}
