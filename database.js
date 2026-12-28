"use strict";

const { Pool } = require("pg");

const hasDatabaseUrl = Boolean(process.env.DATABASE_URL);
const pool = hasDatabaseUrl
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      max: Math.max(1, Math.min(10, Number(process.env.DB_POOL_MAX || 5))),
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
      // Set DATABASE_SSL=true for hosted PostgreSQL providers that require TLS.
      ssl: process.env.DATABASE_SSL === "true"
        ? { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== "false" }
        : undefined
    })
  : null;

if (pool) {
  pool.on("error", (error) => {
    // Never log connection strings or credentials.
    console.error("A2 database pool error:", error.message);
  });
}

function requireDatabase() {
  if (!pool) {
    const error = new Error("PostgreSQL is not configured. Set DATABASE_URL in the backend environment.");
    error.code = "DATABASE_NOT_CONFIGURED";
    error.status = 503;
    throw error;
  }
  return pool;
}

async function checkDatabase() {
  if (!pool) return { configured: false, connected: false };
  await pool.query("SELECT 1");
  return { configured: true, connected: true };
}

module.exports = { pool, requireDatabase, checkDatabase };
