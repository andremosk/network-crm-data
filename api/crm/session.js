const {
  clearSessionCookie,
  createSessionCookie,
  getSession,
  tokenIsValid
} = require("../../lib/crm-auth");

module.exports = async function handler(request, response) {
  response.setHeader('Cache-Control', 'private, no-store');
  if (request.method === "GET") {
    const session = getSession(request);
    return response.status(session ? 200 : 401).json({ authenticated: !!session, rememberDevice: session?.rememberDevice || false });
  }
  if (request.method === "DELETE") {
    response.setHeader("Set-Cookie", clearSessionCookie());
    return response.status(200).json({ authenticated: false });
  }
  if (!['POST', 'PATCH'].includes(request.method)) {
    response.setHeader("Allow", "GET, POST, PATCH, DELETE");
    return response.status(405).json({ error: { message: "Method not allowed" } });
  }
  const body = typeof request.body === 'string' ? (() => {try {return JSON.parse(request.body);} catch {return null;}})() : request.body;
  if (!body || (body.rememberDevice !== undefined && typeof body.rememberDevice !== 'boolean') || (request.method === 'PATCH' && typeof body.rememberDevice !== 'boolean')) {
    return response.status(400).json({error:{message:'Choose whether to remember this device.'}});
  }
  if (request.method === 'PATCH' ? !getSession(request) : !tokenIsValid(body.token || '')) {
    return response.status(401).json({ error: { message: "That access key is not valid." } });
  }
  const rememberDevice = body.rememberDevice === true;
  response.setHeader("Set-Cookie", createSessionCookie(rememberDevice));
  return response.status(200).json({ authenticated: true, rememberDevice });
};
