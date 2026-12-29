"use strict";

require("dotenv").config();
const fs = require("node:fs/promises");
const path = require("node:path");
const { requireDatabase } = require("./database");

async function main() {
  const pool = requireDatabase();
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [204220261]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);

    const directory = path.join(__dirname, "migrations");
    const files = (await fs.readdir(directory)).filter((name) => name.endsWith(".sql")).sort();
    for (const filename of files) {
      const alreadyApplied = await client.query("SELECT 1 FROM schema_migrations WHERE filename = $1", [filename]);
      if (alreadyApplied.rowCount) {
        console.log(`Skipping ${filename} (already applied)`);
        continue;
      }
      const sql = await fs.readFile(path.join(directory, filename), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations(filename) VALUES ($1)", [filename]);
        await client.query("COMMIT");
        console.log(`Applied ${filename}`);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    console.log("A2 TECH database migrations completed.");
  } finally {
    try { await client.query("SELECT pg_advisory_unlock($1)", [204220261]); } catch (_) {}
    client.release();
    await pool.end();
  }
}

main().catch((error) => {
  console.error("Database migration failed:", error.message);
  process.exitCode = 1;
});
