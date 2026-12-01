const crypto = require("crypto");

const COOKIE_NAME = "network_crm_session";
const SESSION_AGE_SECONDS = 60 * 60 * 24 * 30;
const REMEMBERED_AGE_SECONDS = 60 * 60 * 24 * 365;

function getSecret() {
  return process.env.NETWORK_CRM_AUTOMATION_TOKEN || "";
}

function sign(value) {
  return crypto.createHmac("sha256", getSecret()).update(value).digest("base64url");
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ""));
  const b = Buffer.from(String(right || ""));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function createSessionCookie(rememberDevice = false) {
  const age = rememberDevice === true ? REMEMBERED_AGE_SECONDS : SESSION_AGE_SECONDS;
  const expires = Math.floor(Date.now() / 1000) + age;
  const payload = rememberDevice === true ? `${expires}.remember` : String(expires);
  const value = `${payload}.${sign(payload)}`;
  return `${COOKIE_NAME}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${age}`;
}

function clearSessionCookie() {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

function parseCookies(request) {
  return String(request.headers?.cookie || "")
    .split(";")
    .map((part) => part.trim().split("="))
    .reduce((cookies, [key, ...value]) => {
      if (key) cookies[key] = value.join("=");
      return cookies;
    }, {});
}

function getSession(request) {
  const secret = getSecret();
  if (!secret) return null;
  const value = parseCookies(request)[COOKIE_NAME] || "";
  const parts = value.split('.');
  const rememberDevice = parts.length === 3 && parts[1] === 'remember';
  if (parts.length !== 2 && !rememberDevice) return null;
  const expiresText = parts[0], signature = parts[parts.length - 1];
  const expires = Number(expiresText);
  if (!/^\d+$/.test(expiresText) || !Number.isSafeInteger(expires) || expires <= Math.floor(Date.now() / 1000)) return null;
  const payload = rememberDevice ? `${expiresText}.remember` : expiresText;
  return safeEqual(signature, sign(payload)) ? {rememberDevice} : null;
}

function hasValidSession(request) {
  return !!getSession(request);
}

function tokenIsValid(token) {
  const secret = getSecret();
  const nextSecret = process.env.NETWORK_CRM_AUTOMATION_TOKEN_NEXT || "";
  return (!!secret && safeEqual(token, secret))
    || (!!nextSecret && safeEqual(token, nextSecret));
}

function messagesTokenIsValid(token) {
  const messagesSecret = process.env.NETWORK_CRM_MESSAGES_TOKEN || "";
  return (!!messagesSecret && safeEqual(token, messagesSecret)) || tokenIsValid(token);
}

module.exports = {
  clearSessionCookie,
  createSessionCookie,
  getSession,
  hasValidSession,
  messagesTokenIsValid,
  tokenIsValid
};
