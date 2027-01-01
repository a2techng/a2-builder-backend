"use strict";

const express = require("express");
const crypto = require("node:crypto");
const { rateLimit } = require("express-rate-limit");
const { requireDatabase } = require("./database");
const { hashToken, hashPassword, verifyPassword } = require("./security");
const SESSION_COOKIE = process.env.SESSION_COOKIE_NAME || "a2_session";
const configuredSessionDays = Number.parseInt(process.env.AUTH_SESSION_DAYS || "14", 10);
const SESSION_DAYS = Number.isInteger(configuredSessionDays)
  ? Math.max(1, Math.min(30, configuredSessionDays))
  : 14;
const SESSION_MAX_AGE_SECONDS = SESSION_DAYS * 24 * 60 * 60;
const STAFF_ROLES = new Set(["super_admin", "technical_staff", "support_staff", "finance_staff", "monitoring_staff"]);
const MONITORING_ROLES = ["owner", "super_admin", "technical_staff", "monitoring_staff"];

function publicUser(row) {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    status: row.status,
    emailVerified: Boolean(row.email_verified_at),
    createdAt: row.created_at
  };
}

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function isValidEmail(value) {
  return value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function getCookie(req, name) {
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    if (key === name) return part.slice(index + 1).trim();
  }
  return "";
}

function cookieOptions() {
  const sameSiteValue = String(process.env.COOKIE_SAME_SITE || (process.env.NODE_ENV === "production" ? "None" : "Lax")).toLowerCase();
  const sameSite = ["lax", "strict", "none"].includes(sameSiteValue) ? sameSiteValue : "lax";
  const secure = process.env.COOKIE_SECURE === "true" || (process.env.COOKIE_SECURE !== "false" && process.env.NODE_ENV === "production");
  return { sameSite: sameSite[0].toUpperCase() + sameSite.slice(1), secure };
}

function setSessionCookie(res, token) {
  const options = cookieOptions();
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    `Max-Age=${SESSION_MAX_AGE_SECONDS}`,
    `SameSite=${options.sameSite}`
  ];
  if (options.secure) parts.push("Secure");
  if (process.env.COOKIE_DOMAIN) parts.push(`Domain=${process.env.COOKIE_DOMAIN}`);
  res.setHeader("Set-Cookie", parts.join("; "));
}

function clearSessionCookie(res) {
  const options = cookieOptions();
  const parts = [`${SESSION_COOKIE}=`, "Path=/", "HttpOnly", "Max-Age=0", `SameSite=${options.sameSite}`];
  if (options.secure) parts.push("Secure");
  if (process.env.COOKIE_DOMAIN) parts.push(`Domain=${process.env.COOKIE_DOMAIN}`);
  res.setHeader("Set-Cookie", parts.join("; "));
}

function mailConfigured() {
  return Boolean(process.env.BREVO_API_KEY && process.env.MAIL_FROM);
}

async function sendAuthEmail({ to, subject, text, html }) {
  if (!mailConfigured()) {
    const error = new Error("Email delivery is not configured. Set BREVO_API_KEY and MAIL_FROM first.");
    error.code = "EMAIL_DELIVERY_NOT_CONFIGURED";
    throw error;
  }

  const response = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: {
      "accept": "application/json",
      "api-key": process.env.BREVO_API_KEY,
      "content-type": "application/json"
    },
    body: JSON.stringify({
      sender: { email: process.env.MAIL_FROM, name: "A2 TECH" },
      to: [{ email: to }],
      subject,
      textContent: text,
      htmlContent: html
    }),
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    const responseText = await response.text();
    const error = new Error(`Brevo email API returned HTTP ${response.status}: ${responseText.slice(0, 400)}`);
    error.code = "BREVO_API_ERROR";
    error.responseCode = response.status;
    throw error;
  }
}

function makeActionUrl(pathname, token) {
  const base = String(process.env.AUTH_PUBLIC_URL || process.env.API_PUBLIC_URL || "").replace(/\/$/, "");
  if (!base) throw new Error("Set AUTH_PUBLIC_URL to the public HTTPS URL used for account verification links.");
  return `${base}${pathname}?token=${encodeURIComponent(token)}`;
}

function getDb(req, res) {
  try { return requireDatabase(); }
  catch (error) {
    res.status(503).json({ success: false, code: error.code || "DATABASE_UNAVAILABLE", error: error.message });
    return null;
  }
}

function validatePassword(password) {
  return typeof password === "string" && password.length >= 12 && password.length <= 200;
}

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 8, standardHeaders: "draft-7", legacyHeaders: false, message: { success: false, error: "Too many login attempts. Try again in 15 minutes." } });
const registrationLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 5, standardHeaders: "draft-7", legacyHeaders: false, message: { success: false, error: "Too many registration attempts. Try again later." } });
const recoveryLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 5, standardHeaders: "draft-7", legacyHeaders: false, message: { success: false, error: "Too many recovery attempts. Try again later." } });

const authenticate = asyncRoute(async (req, res, next) => {
  const pool = getDb(req, res);
  if (!pool) return;
  const token = getCookie(req, SESSION_COOKIE);
  if (!token || token.length > 200) return res.status(401).json({ success: false, error: "Please sign in to continue." });

  const tokenHash = hashToken(token);
  const result = await pool.query(
    `SELECT s.id AS session_id, s.user_id, s.last_seen_at, u.email, u.display_name, u.role, u.status, u.email_verified_at, u.created_at
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > NOW()
      LIMIT 1`,
    [tokenHash]
  );
  if (!result.rowCount || result.rows[0].status !== "active") {
    clearSessionCookie(res);
    return res.status(401).json({ success: false, error: "Your session is invalid or expired. Please sign in again." });
  }
  const row = result.rows[0];
  req.user = { id: row.user_id, email: row.email, displayName: row.display_name, role: row.role, status: row.status };
  req.sessionId = row.session_id;
  if (!row.last_seen_at || Date.now() - new Date(row.last_seen_at).getTime() > 5 * 60 * 1000) {
    pool.query("UPDATE sessions SET last_seen_at = NOW() WHERE id = $1", [row.session_id]).catch(() => {});
  }
  next();
});

function requireRoles(...roles) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ success: false, error: "Authentication required." });
    if (!roles.includes(req.user.role)) return res.status(403).json({ success: false, error: "You do not have permission to access this resource." });
    next();
  };
}

async function writeAudit(pool, req, action, resourceType, resourceId, targetUserId, metadata = {}) {
  await pool.query(
    `INSERT INTO audit_logs(id, actor_user_id, target_user_id, action, resource_type, resource_id, metadata, ip_address)
     VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8)`,
    [crypto.randomUUID(), req.user?.id || null, targetUserId || null, action, resourceType, resourceId || null, JSON.stringify(metadata), req.ip || null]
  );
}

function createAuthRouter() {
  const router = express.Router();

  router.get("/status", (req, res) => {
    res.json({ success: true, registration: mailConfigured(), emailVerificationRequired: true, sessionCookie: SESSION_COOKIE });
  });

  // One-time owner setup. This endpoint cannot create a second owner.
  router.post("/bootstrap-owner", registrationLimiter, asyncRoute(async (req, res) => {
    const pool = getDb(req, res);
    if (!pool) return;
    const configuredSecret = process.env.OWNER_BOOTSTRAP_SECRET || "";
    const configuredEmail = normalizeEmail(process.env.OWNER_BOOTSTRAP_EMAIL);
    const suppliedSecret = String(req.body?.bootstrapSecret || "");
    const email = normalizeEmail(req.body?.email);
    const password = req.body?.password;
    if (configuredSecret.length < 32 || !configuredEmail) {
      return res.status(503).json({ success: false, error: "Owner bootstrap is not configured. Add OWNER_BOOTSTRAP_EMAIL and a 32+ character OWNER_BOOTSTRAP_SECRET to the backend environment." });
    }
    const suppliedSecretBuffer = Buffer.from(suppliedSecret);
    const configuredSecretBuffer = Buffer.from(configuredSecret);
    const secretOk = suppliedSecretBuffer.length === configuredSecretBuffer.length && crypto.timingSafeEqual(suppliedSecretBuffer, configuredSecretBuffer);
    if (!secretOk || email !== configuredEmail) return res.status(403).json({ success: false, error: "Owner bootstrap credentials are invalid." });
    if (!validatePassword(password)) return res.status(400).json({ success: false, error: "Password must be between 12 and 200 characters." });
    const ownerExists = await pool.query("SELECT 1 FROM users WHERE role = 'owner' LIMIT 1");
    if (ownerExists.rowCount) return res.status(409).json({ success: false, error: "The owner account has already been created." });
    const id = crypto.randomUUID();
    const displayName = String(req.body?.displayName || "A2 TECH Owner").trim().slice(0, 100);
    const passwordHash = await hashPassword(password);
    const inserted = await pool.query(
      `INSERT INTO users(id,email,display_name,password_hash,role,status,email_verified_at)
       VALUES($1,$2,$3,$4,'owner','active',NOW()) RETURNING id,email,display_name,role,status,email_verified_at,created_at`,
      [id, email, displayName, passwordHash]
    );
    await pool.query(
      `INSERT INTO audit_logs(id,actor_user_id,target_user_id,action,resource_type,resource_id,metadata)
       VALUES($1,$2,$2,'owner.bootstrap','user',$2,'{"method":"one_time_environment_secret"}'::jsonb)`,
      [crypto.randomUUID(), id]
    );
    return res.status(201).json({ success: true, message: "Owner account created. Sign in using the configured owner email and password.", user: publicUser(inserted.rows[0]) });
  }));

  router.post("/register", registrationLimiter, asyncRoute(async (req, res) => {
    const pool = getDb(req, res);
    if (!pool) return;
    if (!mailConfigured()) return res.status(503).json({ success: false, code: "EMAIL_DELIVERY_NOT_CONFIGURED", error: "Email verification is required. Configure Brevo email delivery before enabling public registration." });
    const email = normalizeEmail(req.body?.email);
    const password = req.body?.password;
    const displayName = String(req.body?.displayName || "").trim().slice(0, 100);
    if (!isValidEmail(email)) return res.status(400).json({ success: false, error: "Enter a valid email address." });
    if (!validatePassword(password)) return res.status(400).json({ success: false, error: "Password must be between 12 and 200 characters." });
    const passwordHash = await hashPassword(password);
    const id = crypto.randomUUID();
    const token = crypto.randomBytes(32).toString("base64url");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "INSERT INTO users(id,email,display_name,password_hash) VALUES($1,$2,$3,$4)",
        [id, email, displayName, passwordHash]
      );
      await client.query(
        `INSERT INTO auth_tokens(id,user_id,token_hash,purpose,expires_at)
         VALUES($1,$2,$3,'email_verification',NOW() + INTERVAL '24 hours')`,
        [crypto.randomUUID(), id, hashToken(token)]
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      if (error.code === "23505") return res.status(409).json({ success: false, error: "An account with this email already exists." });
      throw error;
    } finally { client.release(); }

    try {
      const url = makeActionUrl("/api/auth/verify-email", token);
      await sendAuthEmail({ to: email, subject: "Verify your A2 TECH account", text: `Verify your A2 TECH account: ${url}`, html: `<p>Welcome to A2 TECH.</p><p><a href="${url}">Verify your email address</a></p><p>This link expires in 24 hours.</p>` });
    } catch (error) {
      console.error("Verification email delivery failed:", {
        code: error.code || "UNKNOWN",
        command: error.command || null,
        responseCode: error.responseCode || null,
        message: String(error.message || "Unknown email delivery error").slice(0, 500)
      });
      await pool.query("DELETE FROM users WHERE id = $1 AND email_verified_at IS NULL", [id]);
      return res.status(503).json({ success: false, error: "The verification email could not be sent. Please try again after email delivery is fixed." });
    }
    return res.status(201).json({ success: true, message: "Account created. Check your email to verify your address before signing in." });
  }));

  router.get("/verify-email", asyncRoute(async (req, res) => {
    const pool = getDb(req, res);
    if (!pool) return;
    const token = String(req.query?.token || "");
    if (token.length < 20 || token.length > 200) return res.status(400).json({ success: false, error: "Verification link is invalid." });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const tokenRow = await client.query(
        `SELECT id,user_id FROM auth_tokens WHERE token_hash=$1 AND purpose='email_verification' AND used_at IS NULL AND expires_at>NOW() FOR UPDATE`,
        [hashToken(token)]
      );
      if (!tokenRow.rowCount) { await client.query("ROLLBACK"); return res.status(400).json({ success: false, error: "Verification link is invalid or expired." }); }
      await client.query("UPDATE users SET status='active',email_verified_at=NOW(),updated_at=NOW() WHERE id=$1", [tokenRow.rows[0].user_id]);
      await client.query("UPDATE auth_tokens SET used_at=NOW() WHERE id=$1", [tokenRow.rows[0].id]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
    return res.json({ success: true, message: "Email verified. You can now sign in to A2 TECH." });
  }));

  router.post("/login", loginLimiter, asyncRoute(async (req, res) => {
    const pool = getDb(req, res);
    if (!pool) return;
    const email = normalizeEmail(req.body?.email);
    const password = String(req.body?.password || "");
    if (!isValidEmail(email) || !password || password.length > 200) return res.status(400).json({ success: false, error: "Enter your email and password." });
    const found = await pool.query("SELECT * FROM users WHERE email=$1 LIMIT 1", [email]);
    if (!found.rowCount || !(await verifyPassword(password, found.rows[0].password_hash))) {
      return res.status(401).json({ success: false, error: "Email or password is incorrect." });
    }
    const user = found.rows[0];
    if (user.status !== "active") {
      const message = user.status === "pending_verification" ? "Verify your email address before signing in." : "This account is not currently active. Contact A2 TECH support.";
      return res.status(403).json({ success: false, error: message });
    }
    const rawToken = crypto.randomBytes(32).toString("base64url");
    const sessionId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + SESSION_MAX_AGE_SECONDS * 1000);
    await pool.query(
      `INSERT INTO sessions(id,user_id,token_hash,user_agent,ip_address,expires_at)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [sessionId, user.id, hashToken(rawToken), String(req.headers["user-agent"] || "").slice(0, 500), req.ip || null, expiresAt]
    );
    await pool.query("UPDATE users SET last_login_at=NOW(),updated_at=NOW() WHERE id=$1", [user.id]);
    setSessionCookie(res, rawToken);
    return res.json({ success: true, user: publicUser(user), expiresAt });
  }));

  router.post("/logout", authenticate, asyncRoute(async (req, res) => {
    const pool = getDb(req, res);
    if (!pool) return;
    await pool.query("UPDATE sessions SET revoked_at=NOW() WHERE id=$1 AND user_id=$2", [req.sessionId, req.user.id]);
    clearSessionCookie(res);
    return res.json({ success: true, message: "Signed out." });
  }));

  router.get("/me", authenticate, asyncRoute(async (req, res) => {
    const pool = getDb(req, res);
    if (!pool) return;
    const result = await pool.query("SELECT id,email,display_name,role,status,email_verified_at,created_at FROM users WHERE id=$1", [req.user.id]);
    if (!result.rowCount) return res.status(401).json({ success: false, error: "Account not found." });
    return res.json({ success: true, user: publicUser(result.rows[0]) });
  }));

  router.get("/sessions", authenticate, asyncRoute(async (req, res) => {
    const pool = getDb(req, res);
    if (!pool) return;
    const result = await pool.query(
      `SELECT id,user_agent,ip_address,created_at,last_seen_at,expires_at,(id=$2) AS current
       FROM sessions WHERE user_id=$1 AND revoked_at IS NULL AND expires_at>NOW() ORDER BY last_seen_at DESC`,
      [req.user.id, req.sessionId]
    );
    return res.json({ success: true, sessions: result.rows });
  }));

  router.delete("/sessions/:id", authenticate, asyncRoute(async (req, res) => {
    const pool = getDb(req, res);
    if (!pool) return;
    const result = await pool.query("UPDATE sessions SET revoked_at=NOW() WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL RETURNING id", [req.params.id, req.user.id]);
    if (!result.rowCount) return res.status(404).json({ success: false, error: "Session not found." });
    if (req.params.id === req.sessionId) clearSessionCookie(res);
    return res.json({ success: true, message: "Session revoked." });
  }));

  router.post("/forgot-password", recoveryLimiter, asyncRoute(async (req, res) => {
    const pool = getDb(req, res);
    if (!pool) return;
    const generic = { success: true, message: "If an active account matches that email, password-reset instructions will be sent." };
    const email = normalizeEmail(req.body?.email);
    if (!isValidEmail(email) || !mailConfigured()) return res.json(generic);
    const found = await pool.query("SELECT id FROM users WHERE email=$1 AND status='active' LIMIT 1", [email]);
    if (!found.rowCount) return res.json(generic);
    const token = crypto.randomBytes(32).toString("base64url");
    await pool.query("UPDATE auth_tokens SET used_at=NOW() WHERE user_id=$1 AND purpose='password_reset' AND used_at IS NULL", [found.rows[0].id]);
    await pool.query(
      `INSERT INTO auth_tokens(id,user_id,token_hash,purpose,expires_at)
       VALUES($1,$2,$3,'password_reset',NOW() + INTERVAL '30 minutes')`,
      [crypto.randomUUID(), found.rows[0].id, hashToken(token)]
    );
    try {
      const url = makeActionUrl("/api/auth/reset-password", token);
      await sendAuthEmail({ to: email, subject: "Reset your A2 TECH password", text: `Reset your A2 TECH password: ${url}`, html: `<p>A password reset was requested for your A2 TECH account.</p><p><a href="${url}">Reset password</a></p><p>This link expires in 30 minutes. Ignore it if you did not request this.</p>` });
    } catch (error) {
      console.error("Password reset email delivery failed:", error.message);
    }
    return res.json(generic);
  }));

  router.get("/reset-password", (req, res) => {
    const token = String(req.query?.token || "");
    if (!/^[A-Za-z0-9_-]{20,200}$/.test(token)) return res.status(400).type("text").send("This password reset link is invalid or expired.");
    res.type("html").send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Reset A2 TECH password</title><body style="margin:0;background:#05070d;color:#f8fafc;font:16px system-ui;display:grid;min-height:100vh;place-items:center"><form method="post" action="/api/auth/reset-password" style="width:min(92vw,420px);padding:28px;background:#0b1020;border:1px solid #2563eb;border-radius:16px;box-sizing:border-box"><h1>Reset your password</h1><p style="color:#94a3b8">Choose a new password with at least 12 characters.</p><input type="hidden" name="token" value="${token}"><label>New password</label><input required minlength="12" maxlength="200" type="password" name="password" autocomplete="new-password" style="display:block;box-sizing:border-box;width:100%;padding:12px;margin:8px 0 18px;background:#05070d;color:white;border:1px solid #334155;border-radius:8px"><button style="width:100%;padding:12px;background:#2563eb;color:white;border:0;border-radius:8px;font-weight:700">Change password</button></form></body></html>`);
  });

  router.post("/reset-password", recoveryLimiter, asyncRoute(async (req, res) => {
    const pool = getDb(req, res);
    if (!pool) return;
    const token = String(req.body?.token || "");
    const password = req.body?.password;
    if (token.length < 20 || token.length > 200) return res.status(400).json({ success: false, error: "Password reset link is invalid or expired." });
    if (!validatePassword(password)) return res.status(400).json({ success: false, error: "New password must be between 12 and 200 characters." });
    const passwordHash = await hashPassword(password);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const found = await client.query(`SELECT id,user_id FROM auth_tokens WHERE token_hash=$1 AND purpose='password_reset' AND used_at IS NULL AND expires_at>NOW() FOR UPDATE`, [hashToken(token)]);
      if (!found.rowCount) { await client.query("ROLLBACK"); return res.status(400).json({ success: false, error: "Password reset link is invalid or expired." }); }
      const userId = found.rows[0].user_id;
      await client.query("UPDATE users SET password_hash=$1,updated_at=NOW() WHERE id=$2", [passwordHash, userId]);
      await client.query("UPDATE auth_tokens SET used_at=NOW() WHERE id=$1", [found.rows[0].id]);
      await client.query("UPDATE sessions SET revoked_at=NOW() WHERE user_id=$1 AND revoked_at IS NULL", [userId]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
    clearSessionCookie(res);
    return res.json({ success: true, message: "Password changed. Sign in again using your new password." });
  }));

  // Owner/Super Admin staff-management endpoints.
  router.post("/staff/invitations", authenticate, requireRoles("owner", "super_admin"), asyncRoute(async (req, res) => {
    const pool = getDb(req, res);
    if (!pool) return;
    if (!mailConfigured()) return res.status(503).json({ success: false, error: "Configure Brevo email delivery before inviting staff." });
    const email = normalizeEmail(req.body?.email);
    const role = String(req.body?.role || "");
    const displayName = String(req.body?.displayName || "").trim().slice(0, 100);
    if (!isValidEmail(email)) return res.status(400).json({ success: false, error: "Enter a valid staff email address." });
    if (!STAFF_ROLES.has(role) || (req.user.role === "super_admin" && role === "super_admin")) return res.status(403).json({ success: false, error: "You cannot assign that staff role." });
    const existing = await pool.query("SELECT id FROM users WHERE email=$1", [email]);
    if (existing.rowCount) return res.status(409).json({ success: false, error: "An account already exists with this email." });
    const userId = crypto.randomUUID();
    const token = crypto.randomBytes(32).toString("base64url");
    const placeholderHash = await hashPassword(crypto.randomBytes(48).toString("hex"));
    await pool.query("INSERT INTO users(id,email,display_name,password_hash,role,status) VALUES($1,$2,$3,$4,$5,'pending_verification')", [userId, email, displayName, placeholderHash, role]);
    await pool.query(
      `INSERT INTO auth_tokens(id,user_id,token_hash,purpose,metadata,expires_at)
       VALUES($1,$2,$3,'staff_invitation',$4::jsonb,NOW() + INTERVAL '72 hours')`,
      [crypto.randomUUID(), userId, hashToken(token), JSON.stringify({ role, invitedBy: req.user.id })]
    );
    try {
      const url = makeActionUrl("/api/auth/accept-staff-invite", token);
      await sendAuthEmail({ to: email, subject: "A2 TECH staff invitation", text: `You have been invited to A2 TECH as ${role}. Accept the invitation: ${url}`, html: `<p>You have been invited to join A2 TECH as <strong>${role.replace(/_/g, " ")}</strong>.</p><p><a href="${url}">Accept staff invitation</a></p><p>This link expires in 72 hours.</p>` });
    } catch (error) {
      await pool.query("DELETE FROM users WHERE id=$1", [userId]);
      return res.status(503).json({ success: false, error: "Invitation email could not be sent. No staff account was created." });
    }
    await writeAudit(pool, req, "staff.invitation_created", "user", userId, userId, { role });
    return res.status(201).json({ success: true, message: "Staff invitation sent.", email, role });
  }));

  router.get("/accept-staff-invite", (req, res) => {
    const token = String(req.query?.token || "");
    if (!/^[A-Za-z0-9_-]{20,200}$/.test(token)) return res.status(400).type("text").send("This staff invitation is invalid or expired.");
    res.type("html").send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Accept A2 TECH invitation</title><body style="margin:0;background:#05070d;color:#f8fafc;font:16px system-ui;display:grid;min-height:100vh;place-items:center"><form method="post" action="/api/auth/accept-staff-invite" style="width:min(92vw,420px);padding:28px;background:#0b1020;border:1px solid #2563eb;border-radius:16px;box-sizing:border-box"><h1>Join A2 TECH</h1><p style="color:#94a3b8">Set your name and password to accept your staff invitation.</p><input type="hidden" name="token" value="${token}"><label>Full name</label><input maxlength="100" type="text" name="displayName" autocomplete="name" style="display:block;box-sizing:border-box;width:100%;padding:12px;margin:8px 0 16px;background:#05070d;color:white;border:1px solid #334155;border-radius:8px"><label>Password</label><input required minlength="12" maxlength="200" type="password" name="password" autocomplete="new-password" style="display:block;box-sizing:border-box;width:100%;padding:12px;margin:8px 0 18px;background:#05070d;color:white;border:1px solid #334155;border-radius:8px"><button style="width:100%;padding:12px;background:#2563eb;color:white;border:0;border-radius:8px;font-weight:700">Accept invitation</button></form></body></html>`);
  });

  router.post("/accept-staff-invite", recoveryLimiter, asyncRoute(async (req, res) => {
    const pool = getDb(req, res);
    if (!pool) return;
    const token = String(req.body?.token || req.query?.token || "");
    const password = req.body?.password;
    const displayName = String(req.body?.displayName || "").trim().slice(0, 100);
    if (token.length < 20 || token.length > 200) return res.status(400).json({ success: false, error: "Invitation link is invalid or expired." });
    if (!validatePassword(password)) return res.status(400).json({ success: false, error: "Password must be between 12 and 200 characters." });
    const passwordHash = await hashPassword(password);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query(`SELECT t.id,t.user_id,t.metadata,u.email FROM auth_tokens t JOIN users u ON u.id=t.user_id WHERE t.token_hash=$1 AND t.purpose='staff_invitation' AND t.used_at IS NULL AND t.expires_at>NOW() FOR UPDATE`, [hashToken(token)]);
      if (!result.rowCount) { await client.query("ROLLBACK"); return res.status(400).json({ success: false, error: "Invitation link is invalid or expired." }); }
      const invite = result.rows[0];
      await client.query("UPDATE users SET password_hash=$1,display_name=CASE WHEN $2='' THEN display_name ELSE $2 END,status='active',email_verified_at=NOW(),updated_at=NOW() WHERE id=$3", [passwordHash, displayName, invite.user_id]);
      await client.query("UPDATE auth_tokens SET used_at=NOW() WHERE id=$1", [invite.id]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
    return res.json({ success: true, message: "Staff invitation accepted. You can now sign in." });
  }));

  router.get("/staff", authenticate, requireRoles("owner", "super_admin"), asyncRoute(async (req, res) => {
    const pool = getDb(req, res);
    if (!pool) return;
    const result = await pool.query(
      `SELECT id,email,display_name,role,status,email_verified_at,last_login_at,created_at
       FROM users WHERE role <> 'user' ORDER BY created_at DESC`
    );
    return res.json({ success: true, staff: result.rows.map(publicUser) });
  }));

  router.patch("/staff/:id/role", authenticate, requireRoles("owner"), asyncRoute(async (req, res) => {
    const pool = getDb(req, res);
    if (!pool) return;
    const role = String(req.body?.role || "");
    if (!STAFF_ROLES.has(role)) return res.status(400).json({ success: false, error: "Choose an approved staff role. Ownership cannot be assigned through staff management." });
    const result = await pool.query("UPDATE users SET role=$1,updated_at=NOW() WHERE id=$2 AND role NOT IN ('owner','user') RETURNING id,email,display_name,role,status,email_verified_at,created_at", [role, req.params.id]);
    if (!result.rowCount) return res.status(404).json({ success: false, error: "Staff account not found." });
    await writeAudit(pool, req, "staff.role_changed", "user", req.params.id, req.params.id, { role });
    return res.json({ success: true, staff: publicUser(result.rows[0]) });
  }));

  router.patch("/staff/:id/status", authenticate, requireRoles("owner"), asyncRoute(async (req, res) => {
    const pool = getDb(req, res);
    if (!pool) return;
    const status = String(req.body?.status || "");
    if (!new Set(["active", "suspended", "deactivated"]).has(status)) return res.status(400).json({ success: false, error: "Status must be active, suspended or deactivated." });
    const result = await pool.query(
      `UPDATE users SET status=$1,updated_at=NOW()
       WHERE id=$2 AND role NOT IN ('owner','user')
         AND ($1 <> 'active' OR email_verified_at IS NOT NULL)
       RETURNING id,email,display_name,role,status,email_verified_at,created_at`,
      [status, req.params.id]
    );
    if (!result.rowCount) {
      const staff = await pool.query("SELECT email_verified_at FROM users WHERE id=$1 AND role NOT IN ('owner','user')", [req.params.id]);
      if (staff.rowCount && status === "active" && !staff.rows[0].email_verified_at) {
        return res.status(409).json({ success: false, error: "This staff member must accept the invitation and verify their email before activation." });
      }
      return res.status(404).json({ success: false, error: "Staff account not found." });
    }
    if (status !== "active") await pool.query("UPDATE sessions SET revoked_at=NOW() WHERE user_id=$1 AND revoked_at IS NULL", [req.params.id]);
    await writeAudit(pool, req, "staff.status_changed", "user", req.params.id, req.params.id, { status });
    return res.json({ success: true, staff: publicUser(result.rows[0]) });
  }));

  router.get("/monitoring/overview", authenticate, requireRoles(...MONITORING_ROLES), asyncRoute(async (req, res) => {
    const pool = getDb(req, res);
    if (!pool) return;
    const [users, sessions, projects, monitors, checks, events] = await Promise.all([
      pool.query("SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status='active')::int AS active FROM users"),
      pool.query("SELECT COUNT(*)::int AS active FROM sessions WHERE revoked_at IS NULL AND expires_at>NOW()"),
      pool.query("SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE publish_status='published')::int AS published FROM projects"),
      pool.query("SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE enabled)::int AS enabled FROM website_monitors"),
      pool.query("SELECT COUNT(*)::int AS total_24h, COUNT(*) FILTER (WHERE NOT is_online)::int AS offline_24h FROM monitor_checks WHERE checked_at>NOW()-INTERVAL '24 hours'"),
      pool.query("SELECT COUNT(*) FILTER (WHERE severity IN ('error','critical'))::int AS errors_24h FROM platform_events WHERE created_at>NOW()-INTERVAL '24 hours'")
    ]);
    return res.json({
      success: true,
      scope: "operational_metadata_only",
      generatedAt: new Date().toISOString(),
      platform: { users: users.rows[0], activeSessions: sessions.rows[0].active, projects: projects.rows[0], platformErrorsLast24Hours: events.rows[0].errors_24h },
      publishedWebsites: { tracked: monitors.rows[0].total, monitoringEnabled: monitors.rows[0].enabled, checksLast24Hours: checks.rows[0].total_24h, offlineChecksLast24Hours: checks.rows[0].offline_24h }
    });
  }));

  router.get("/audit-logs", authenticate, requireRoles("owner"), asyncRoute(async (req, res) => {
    const pool = getDb(req, res);
    if (!pool) return;
    const limit = Math.max(1, Math.min(100, Number.parseInt(req.query.limit, 10) || 50));
    const result = await pool.query(
      `SELECT a.id,a.actor_user_id,a.target_user_id,a.action,a.resource_type,a.resource_id,a.metadata,a.ip_address,a.created_at,
              actor.email AS actor_email,target.email AS target_email
       FROM audit_logs a LEFT JOIN users actor ON actor.id=a.actor_user_id LEFT JOIN users target ON target.id=a.target_user_id
       ORDER BY a.created_at DESC LIMIT $1`, [limit]
    );
    return res.json({ success: true, logs: result.rows });
  }));

  return router;
}

module.exports = {
  createAuthRouter,
  authenticate,
  requireRoles,
  getCookie
};
