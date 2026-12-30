'use strict';
const assert = require('node:assert/strict'); const fs = require('node:fs');
const WIN = process.platform === 'win32';
module.exports = {
  WIN,
  // Project folders are written the way Cindy stores them: C:/folder on Windows
  slash: dir => (WIN ? dir.replaceAll('\\', '/') : dir),
  // Unix modes do not exist on Windows; windows.test.cjs covers what protects the files there
  assertMode: (file, mode) => { if (!WIN) assert.equal(fs.lstatSync(file).mode & 0o777, mode); },
};
