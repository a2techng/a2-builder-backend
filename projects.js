"use strict";

const express = require("express");
const crypto = require("node:crypto");
const { requireDatabase } = require("./database");
const { authenticate } = require("./auth");

const MAX_PROJECTS_PER_USER = Math.max(1, Math.min(500, Number(process.env.MAX_PROJECTS_PER_USER || 50)));
const MAX_FILES_PER_PROJECT = 300;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_PROJECT_BYTES = 10 * 1024 * 1024;

function validateFiles(files) {
  if (!files || typeof files !== "object" || Array.isArray(files)) return { error: "Project files must be an object." };
  const entries = Object.entries(files);
  if (!entries.length || entries.length > MAX_FILES_PER_PROJECT) return { error: `A project must contain between 1 and ${MAX_FILES_PER_PROJECT} files.` };
  let totalBytes = 0;
  const clean = {};
  for (const [name, content] of entries) {
    if (typeof name !== "string" || name.length > 240 || name.startsWith("/") || name.includes("\\") || name.split("/").some((part) => !part || part === "." || part === "..") || name.includes("\0")) {
      return { error: `Unsafe project file path: ${String(name).slice(0, 80)}` };
    }
    if (typeof content !== "string") return { error: `File ${name} must contain text.` };
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > MAX_FILE_BYTES) return { error: `File ${name} exceeds the 2 MB per-file limit.` };
    totalBytes += bytes;
    if (totalBytes > MAX_PROJECT_BYTES) return { error: "The project exceeds the 10 MB total text-file limit." };
    clean[name] = content;
  }
  return { value: clean, totalBytes };
}

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function createProjectsRouter() {
  const router = express.Router();
  router.use(authenticate);

  router.get("/", asyncRoute(async (req, res) => {
    const pool = requireDatabase();
    const result = await pool.query(
      `SELECT id,name,description,published_url,publish_status,created_at,updated_at
       FROM projects WHERE user_id=$1 ORDER BY updated_at DESC`, [req.user.id]
    );
    return res.json({ success: true, projects: result.rows });
  }));

  router.post("/", asyncRoute(async (req, res) => {
    const pool = requireDatabase();
    const name = String(req.body?.name || "").trim();
    const description = String(req.body?.description || "").trim();
    if (!name || name.length > 120) return res.status(400).json({ success: false, error: "Project name is required and must be 120 characters or fewer." });
    if (description.length > 1000) return res.status(400).json({ success: false, error: "Project description must be 1,000 characters or fewer." });
    const validated = validateFiles(req.body?.files);
    if (validated.error) return res.status(400).json({ success: false, error: validated.error });
    const count = await pool.query("SELECT COUNT(*)::int AS count FROM projects WHERE user_id=$1", [req.user.id]);
    if (count.rows[0].count >= MAX_PROJECTS_PER_USER) return res.status(429).json({ success: false, error: `Your account has reached the current limit of ${MAX_PROJECTS_PER_USER} projects.` });

    const client = await pool.connect();
    const id = crypto.randomUUID();
    try {
      await client.query("BEGIN");
      const inserted = await client.query(
        `INSERT INTO projects(id,user_id,name,description,files)
         VALUES($1,$2,$3,$4,$5::jsonb)
         RETURNING id,name,description,files,published_url,publish_status,created_at,updated_at`,
        [id, req.user.id, name, description, JSON.stringify(validated.value)]
      );
      await client.query(
        `INSERT INTO project_versions(id,project_id,user_id,version_number,name,files)
         VALUES($1,$2,$3,1,$4,$5::jsonb)`,
        [crypto.randomUUID(), id, req.user.id, name, JSON.stringify(validated.value)]
      );
      await client.query("COMMIT");
      return res.status(201).json({ success: true, project: inserted.rows[0], storedBytes: validated.totalBytes });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }));

  router.get("/:id", asyncRoute(async (req, res) => {
    const pool = requireDatabase();
    const result = await pool.query(
      `SELECT id,name,description,files,published_url,publish_status,created_at,updated_at
       FROM projects WHERE id=$1 AND user_id=$2`, [req.params.id, req.user.id]
    );
    if (!result.rowCount) return res.status(404).json({ success: false, error: "Project not found." });
    return res.json({ success: true, project: result.rows[0] });
  }));

  router.put("/:id", asyncRoute(async (req, res) => {
    const pool = requireDatabase();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const current = await client.query("SELECT id,name,description,files FROM projects WHERE id=$1 AND user_id=$2 FOR UPDATE", [req.params.id, req.user.id]);
      if (!current.rowCount) { await client.query("ROLLBACK"); return res.status(404).json({ success: false, error: "Project not found." }); }
      const previous = current.rows[0];
      const name = req.body?.name === undefined ? previous.name : String(req.body.name).trim();
      const description = req.body?.description === undefined ? previous.description : String(req.body.description).trim();
      const filesInput = req.body?.files === undefined ? previous.files : req.body.files;
      if (!name || name.length > 120 || description.length > 1000) { await client.query("ROLLBACK"); return res.status(400).json({ success: false, error: "Project name or description is invalid." }); }
      const validated = validateFiles(filesInput);
      if (validated.error) { await client.query("ROLLBACK"); return res.status(400).json({ success: false, error: validated.error }); }
      const changed = name !== previous.name || description !== previous.description || JSON.stringify(validated.value) !== JSON.stringify(previous.files);
      const updated = await client.query(
        `UPDATE projects SET name=$1,description=$2,files=$3::jsonb,updated_at=NOW()
         WHERE id=$4 AND user_id=$5
         RETURNING id,name,description,files,published_url,publish_status,created_at,updated_at`,
        [name, description, JSON.stringify(validated.value), req.params.id, req.user.id]
      );
      let versionNumber = null;
      if (changed) {
        const latest = await client.query("SELECT COALESCE(MAX(version_number),0)::int AS version FROM project_versions WHERE project_id=$1", [req.params.id]);
        versionNumber = latest.rows[0].version + 1;
        await client.query(
          `INSERT INTO project_versions(id,project_id,user_id,version_number,name,files)
           VALUES($1,$2,$3,$4,$5,$6::jsonb)`,
          [crypto.randomUUID(), req.params.id, req.user.id, versionNumber, name, JSON.stringify(validated.value)]
        );
      }
      await client.query("COMMIT");
      return res.json({ success: true, project: updated.rows[0], versionNumber, changed });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }));

  router.get("/:id/versions", asyncRoute(async (req, res) => {
    const pool = requireDatabase();
    const owned = await pool.query("SELECT 1 FROM projects WHERE id=$1 AND user_id=$2", [req.params.id, req.user.id]);
    if (!owned.rowCount) return res.status(404).json({ success: false, error: "Project not found." });
    const result = await pool.query(
      `SELECT version_number,name,created_at,jsonb_object_length(files) AS file_count
       FROM project_versions WHERE project_id=$1 AND user_id=$2 ORDER BY version_number DESC LIMIT 100`,
      [req.params.id, req.user.id]
    );
    return res.json({ success: true, versions: result.rows });
  }));

  router.post("/:id/restore/:versionNumber", asyncRoute(async (req, res) => {
    const pool = requireDatabase();
    const version = Number.parseInt(req.params.versionNumber, 10);
    if (!Number.isInteger(version) || version < 1) return res.status(400).json({ success: false, error: "Invalid version number." });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const owned = await client.query("SELECT id FROM projects WHERE id=$1 AND user_id=$2 FOR UPDATE", [req.params.id, req.user.id]);
      if (!owned.rowCount) { await client.query("ROLLBACK"); return res.status(404).json({ success: false, error: "Project not found." }); }
      const snapshot = await client.query("SELECT name,files FROM project_versions WHERE project_id=$1 AND user_id=$2 AND version_number=$3", [req.params.id, req.user.id, version]);
      if (!snapshot.rowCount) { await client.query("ROLLBACK"); return res.status(404).json({ success: false, error: "Version not found." }); }
      const latest = await client.query("SELECT COALESCE(MAX(version_number),0)::int AS version FROM project_versions WHERE project_id=$1", [req.params.id]);
      const newVersion = latest.rows[0].version + 1;
      const restored = snapshot.rows[0];
      const updated = await client.query(
        `UPDATE projects SET name=$1,files=$2::jsonb,updated_at=NOW() WHERE id=$3 AND user_id=$4
         RETURNING id,name,description,files,published_url,publish_status,created_at,updated_at`,
        [restored.name, JSON.stringify(restored.files), req.params.id, req.user.id]
      );
      await client.query(
        `INSERT INTO project_versions(id,project_id,user_id,version_number,name,files)
         VALUES($1,$2,$3,$4,$5,$6::jsonb)`,
        [crypto.randomUUID(), req.params.id, req.user.id, newVersion, restored.name, JSON.stringify(restored.files)]
      );
      await client.query("COMMIT");
      return res.json({ success: true, restoredFrom: version, newVersion, project: updated.rows[0] });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }));

  router.delete("/:id", asyncRoute(async (req, res) => {
    const pool = requireDatabase();
    const result = await pool.query("DELETE FROM projects WHERE id=$1 AND user_id=$2 RETURNING id", [req.params.id, req.user.id]);
    if (!result.rowCount) return res.status(404).json({ success: false, error: "Project not found." });
    return res.json({ success: true, deleted: true });
  }));

  return router;
}

module.exports = { createProjectsRouter, validateFiles };
