'use strict';
// Loaded with `node -r` when the test suite runs on Windows. It only adapts test fixtures written for macOS:
// temporary folders, the HOME variable of child processes, and mock servers that listen on board.sock.
// Product code never asks for these names on Windows, so it is exercised as shipped. No effect on other systems.
if (process.platform === 'win32') {
  const fs = require('node:fs'); const os = require('node:os'); const net = require('node:net'); const path = require('node:path');
  const cp = require('node:child_process'); const crypto = require('node:crypto');
  const mkdtemp = fs.mkdtempSync;
  // The runner's temp path uses a short name (RUNNER~1); resolve it so paths compare equal
  fs.mkdtempSync = (prefix, ...rest) => fs.realpathSync.native(mkdtemp(String(prefix).replace(/^(?:\/private)?\/tmp\//, () => os.tmpdir() + path.sep), ...rest));
  const childEnv = options => {
    if (!options?.env?.HOME) return options;
    const { HOME } = options.env;
    const pass = Object.fromEntries(['SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP'].filter(key => process.env[key]).map(key => [key, process.env[key]]));
    return { ...options, env: { ...pass, ...options.env, USERPROFILE: HOME, LOCALAPPDATA: path.join(HOME, 'AppData', 'Local') } };
  };
  for (const name of ['spawn', 'spawnSync']) {
    const real = cp[name];
    cp[name] = (file, args, options) => (Array.isArray(args) ? real(file, args, childEnv(options)) : real(file, childEnv(args)));
  }
  const SOCK = /board\.sock$/;
  const pipeFile = file => file.replace(SOCK, 'board.pipe');
  const target = arg => (typeof arg === 'string' ? arg : arg?.path);
  const isSock = arg => typeof target(arg) === 'string' && SOCK.test(target(arg));
  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (arg, ...rest) {
    if (!isSock(arg)) return listen.call(this, arg, ...rest);
    const name = `\\\\.\\pipe\\cindy-whiteboard-${crypto.randomBytes(16).toString('hex')}`;
    fs.writeFileSync(pipeFile(target(arg)), name);
    return listen.call(this, name, ...rest);
  };
  for (const name of ['connect', 'createConnection']) {
    const real = net[name];
    net[name] = (arg, ...rest) => {
      if (!isSock(arg)) return real(arg, ...rest);
      const pipe = fs.readFileSync(pipeFile(target(arg)), 'utf8');
      return real(typeof arg === 'string' ? pipe : { ...arg, path: pipe }, ...rest);
    };
  }
  const exists = fs.existsSync;
  fs.existsSync = file => exists(isSock(file) ? pipeFile(file) : file);
}
