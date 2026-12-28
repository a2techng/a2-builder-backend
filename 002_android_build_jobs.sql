-- Ownership and status metadata for Android build jobs.
CREATE TABLE IF NOT EXISTS android_build_jobs (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  runner_request_id TEXT NOT NULL UNIQUE,
  runner_job_id TEXT UNIQUE,
  build_type TEXT NOT NULL CHECK (build_type IN ('apk-debug','apk-release','aab-release')),
  app_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'submitting'
    CHECK (status IN ('submitting','queued','running','success','failed','rejected','unknown')),
  response_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(user_id, request_id)
);
CREATE INDEX IF NOT EXISTS android_build_jobs_user_idx ON android_build_jobs(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS android_build_jobs_status_idx ON android_build_jobs(status, updated_at DESC);
