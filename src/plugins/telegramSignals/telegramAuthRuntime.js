function defaultClient(credentials) {
  const { TelegramClient, Api } = require("telegram");
  const { StringSession } = require("telegram/sessions");
  const { computeCheck } = require("telegram/Password");
  const client = new TelegramClient(new StringSession(""), credentials.apiId, credentials.apiHash,
    // GramJS needs another attempt after switching to the phone's Telegram data center.
    { connectionRetries: 2, requestRetries: 5, floodSleepThreshold: 0 });
  client.setLogLevel("none");
  return {
    connect: () => client.connect(),
    sendCode: phone => client.sendCode(credentials, phone),
    async signIn(phone, hash, code) {
      const result = await client.invoke(new Api.auth.SignIn({ phoneNumber: phone, phoneCodeHash: hash, phoneCode: code }));
      return { authenticated: result instanceof Api.auth.Authorization && Boolean(result.user?.id) };
    },
    async password(password) {
      const parameters = await client.invoke(new Api.account.GetPassword());
      const check = await computeCheck(parameters, password);
      const result = await client.invoke(new Api.auth.CheckPassword({ password: check }));
      return { authenticated: result instanceof Api.auth.Authorization && Boolean(result.user?.id) };
    },
    authorized: () => client.isUserAuthorized(),
    session: () => client.session.save(),
    destroy: () => client.destroy(),
  };
}
module.exports = { defaultClient };
