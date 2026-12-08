const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const logs = [], calls = [];
const fakeSecret = 'TEST_ONLY_OTP_SENTINEL';
const moduleUnderTest = { exports: {} };
const api = { async generateSession(...args) { calls.push(args); return { data: { jwtToken: 'TEST_ONLY_TOKEN' } }; }, async getProfile() { return { data: { name: 'TEST_ONLY_PROFILE' } }; } };
const mocks = {
  'smartapi-javascript': { SmartAPI: function () { return api; } },
  'totp-generator': () => fakeSecret, dotenv: { config() {} },
  '../services/angelFeed': { setSessionStatus() {} },
};
vm.runInNewContext(fs.readFileSync('src/common/controllers/authorizationController.js', 'utf8'), {
  module: moduleUnderTest, exports: moduleUnderTest.exports,
  require(name) { assert.ok(Object.hasOwn(mocks, name)); return mocks[name]; },
  process: { env: { ANGEL_ONE_USERNAME: 'test-user', ANGEL_ONE_PIN: 'test-pin', ANGEL_ONE_TOTP_SECRET: 'test-seed' } },
  console: Object.fromEntries(['log', 'error'].map(level => [level, (...args) => logs.push(args)])),
});
(async () => {
  const result = await moduleUnderTest.exports.autoLogin();
  assert.equal(calls[0][2], fakeSecret, 'login must still use generated OTP');
  assert.equal(result.data.jwtToken, 'TEST_ONLY_TOKEN');
  assert.ok(!JSON.stringify(logs).includes(fakeSecret), 'OTP must not enter logs');
  assert.ok(!JSON.stringify(logs).includes('TEST_ONLY_TOKEN'), 'session token must not enter logs');
  assert.ok(!JSON.stringify(logs).includes('TEST_ONLY_PROFILE'), 'profile must not enter logs');
  console.log('PASS: auto-login credentials and profile excluded from logs; broker call and return preserved');
})().catch(error => { console.error(error); process.exitCode = 1; });
