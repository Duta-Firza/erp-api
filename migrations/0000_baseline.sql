-- Baseline (FND-05). Runs as the owner role erp_owner, like every migration.
-- citext gives case-insensitive text for users.email (IAM-01). It is a trusted extension, so the
-- database owner may create it without superuser rights.
CREATE EXTENSION IF NOT EXISTS citext;
