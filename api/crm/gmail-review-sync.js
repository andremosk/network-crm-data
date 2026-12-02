const { hasValidSession } = require("../../lib/crm-auth");
const { ensureSchema, getSql } = require("../../lib/crm-db");
const { runGmailReviewSync } = require("../../lib/gmail-review-sync");
const limits = require('../../lib/email-review-limits');
const {gmailMailbox}=require('../../lib/gmail-review-sync');

function createHandler(dependencies = {}) {
  const auth = dependencies.auth || hasValidSession;
  const sqlFactory = dependencies.getSql || getSql;
  const schema = dependencies.ensureSchema || ensureSchema;
  const sync = dependencies.runSync || runGmailReviewSync;
  return async function handler(request, response) {
    if (!auth(request)) return response.status(401).json({ error: { message: "Unauthorized" } });
    response.setHeader('Cache-Control','private, no-store');
    if (!['GET','POST'].includes(request.method)) {
      response.setHeader("Allow", "GET, POST");
      return response.status(405).json({ error: { message: "Method not allowed" } });
    }
    try {
      const sql = sqlFactory();
      await schema(sql);
      if(request.method==='GET') {
        await limits.ensureSchema(sql);
        return response.status(200).json({limits:await limits.status(sql,gmailMailbox())});
      }
      const result = await sync({ sql });
      return response.status(200).json({ status: "completed", ...result });
    } catch (error) {
      console.error("Gmail review sync error:", error);
      return response.status(503).json({ error: { message: error.message || "Gmail review sync failed." } });
    }
  };
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
