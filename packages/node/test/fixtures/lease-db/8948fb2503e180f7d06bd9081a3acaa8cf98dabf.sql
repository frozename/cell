CREATE TABLE leases (
    id TEXT PRIMARY KEY, client TEXT NOT NULL, kind TEXT NOT NULL, class TEXT NOT NULL,
    pool TEXT NOT NULL, slot TEXT NOT NULL, cpuPct INTEGER NOT NULL,
    createdAtS INTEGER NOT NULL, expiresAtS INTEGER NOT NULL, maxTtlS INTEGER NOT NULL,
    idleTtlS INTEGER, lastActivityS INTEGER NOT NULL, state TEXT NOT NULL,
    reason TEXT, busy INTEGER NOT NULL DEFAULT 0, cleanupPending INTEGER NOT NULL DEFAULT 0
  , memGiB REAL NOT NULL DEFAULT 0, flavour TEXT, effectivePriority INTEGER, preemptible INTEGER, endedAtS INTEGER, workspaceOwned INTEGER NOT NULL DEFAULT 0
    CHECK (workspaceOwned IN (0, 1)), tag TEXT, workspaceKey TEXT, limits TEXT, execVerbs TEXT) STRICT;
CREATE UNIQUE INDEX occupied_slots ON leases (pool, slot)
    WHERE state = 'active' OR cleanupPending = 1;
CREATE INDEX client_leases ON leases (client, id);
CREATE TABLE retired (
    pool TEXT NOT NULL, slot TEXT NOT NULL, reason TEXT NOT NULL, atS INTEGER NOT NULL,
    PRIMARY KEY (pool, slot)
  ) STRICT;
CREATE TABLE "workspaces" (
    leaseId TEXT PRIMARY KEY REFERENCES leases(id) ON DELETE CASCADE,
    manifest TEXT NOT NULL,
    ready INTEGER NOT NULL CHECK (ready IN (0, 1)),
    generation INTEGER NOT NULL CHECK (generation >= ready)

  ) STRICT;
CREATE TRIGGER require_workspace_owner BEFORE INSERT ON leases WHEN NEW.workspaceOwned <> 1
    BEGIN SELECT RAISE(ABORT, 'lease workspace ownership is required'); END;
CREATE TABLE workspace_gc (
    leaseId TEXT PRIMARY KEY REFERENCES leases(id),
    state TEXT NOT NULL CHECK (state IN ('claimed', 'removing', 'reaped', 'absent')),
    bytes INTEGER CHECK (bytes >= 0),
    inodes INTEGER CHECK (inodes >= 0),
    atS INTEGER NOT NULL,
    CHECK ((state IN ('removing', 'reaped')) = (bytes IS NOT NULL AND inodes IS NOT NULL)),
    CHECK ((bytes IS NULL) = (inodes IS NULL))
  ) STRICT;
CREATE INDEX workspace_gc_order ON leases (endedAtS, id)
    WHERE workspaceOwned = 1 AND state IN ('released', 'expired', 'preempted') AND cleanupPending = 0;
CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, leaseId TEXT REFERENCES leases(id),
    client TEXT NOT NULL, kind TEXT NOT NULL, reason TEXT, atS INTEGER NOT NULL, expiresAtS INTEGER,
    cursor TEXT NOT NULL UNIQUE,
    CHECK ((kind = 'refuse') = (leaseId IS NULL))
  ) STRICT;
CREATE INDEX client_events ON events (client, id);
CREATE TABLE exec_ids (
    leaseId TEXT NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
    execId TEXT NOT NULL,
    PRIMARY KEY (leaseId, execId)
  ) STRICT;
CREATE TABLE dependency_entries (
    client TEXT NOT NULL,
    namespace TEXT NOT NULL CHECK (length(namespace) = 64),
    cacheKey TEXT NOT NULL CHECK (length(cacheKey) = 64),
    manifestSha256 TEXT NOT NULL CHECK (length(manifestSha256) = 64),
    bytes INTEGER NOT NULL CHECK (bytes >= 0),
    inodes INTEGER NOT NULL CHECK (inodes >= 0),
    createdAtS INTEGER NOT NULL,
    lastUsedAtS INTEGER NOT NULL,
    PRIMARY KEY (client, namespace, cacheKey)
  ) STRICT;
CREATE TABLE dependency_quarantine (
    client TEXT NOT NULL,
    namespace TEXT NOT NULL CHECK (length(namespace) = 64),
    cacheKey TEXT NOT NULL CHECK (length(cacheKey) = 64),
    untilS INTEGER NOT NULL,
    reason TEXT NOT NULL,
    PRIMARY KEY (client, namespace, cacheKey)
  ) STRICT;
CREATE TABLE dependency_views (
    leaseId TEXT PRIMARY KEY REFERENCES leases(id) ON DELETE CASCADE,
    client TEXT NOT NULL,
    namespace TEXT NOT NULL CHECK (length(namespace) = 64),
    cacheKey TEXT NOT NULL CHECK (length(cacheKey) = 64),
    members TEXT NOT NULL CHECK (json_valid(members) AND json_type(members) = 'array')
  ) STRICT;
INSERT INTO "leases" ("id", "client", "kind", "class", "pool", "slot", "cpuPct", "createdAtS", "expiresAtS", "maxTtlS", "idleTtlS", "lastActivityS", "state", "reason", "busy", "cleanupPending", "memGiB", "flavour", "effectivePriority", "preemptible", "endedAtS", "workspaceOwned", "tag", "workspaceKey", "limits", "execVerbs") VALUES ('a', 'c', 'check', 'standard', 'p', 's1', 100, 100, 600, 900, 300, 100, 'active', NULL, 0, 0, 3, 'darwin-native', 1, 0, NULL, 1, 'fixture grant', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '{"memGiB":3,"cpuPct":100,"pids":10,"timeoutS":60,"outputMaxBytes":1024}', '["hello","version"]');
INSERT INTO "leases" ("id", "client", "kind", "class", "pool", "slot", "cpuPct", "createdAtS", "expiresAtS", "maxTtlS", "idleTtlS", "lastActivityS", "state", "reason", "busy", "cleanupPending", "memGiB", "flavour", "effectivePriority", "preemptible", "endedAtS", "workspaceOwned", "tag", "workspaceKey", "limits", "execVerbs") VALUES ('b', 'd', 'check', 'standard', 'p', 's2', 100, 100, 600, 900, NULL, 100, 'released', NULL, 0, 0, 3, NULL, NULL, NULL, 100, 1, 'fixture grant', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '{"memGiB":3,"cpuPct":100,"pids":10,"timeoutS":60,"outputMaxBytes":1024}', NULL);
INSERT INTO "leases" ("id", "client", "kind", "class", "pool", "slot", "cpuPct", "createdAtS", "expiresAtS", "maxTtlS", "idleTtlS", "lastActivityS", "state", "reason", "busy", "cleanupPending", "memGiB", "flavour", "effectivePriority", "preemptible", "endedAtS", "workspaceOwned", "tag", "workspaceKey", "limits", "execVerbs") VALUES ('c', 'c', 'check', 'standard', 'p', 's3', 100, 100, 110, 900, NULL, 100, 'expired', 'absolute', 0, 0, 3, NULL, NULL, NULL, 200, 1, 'fixture grant', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '{"memGiB":3,"cpuPct":100,"pids":10,"timeoutS":60,"outputMaxBytes":1024}', NULL);
INSERT INTO "events" ("id", "leaseId", "client", "kind", "reason", "atS", "expiresAtS", "cursor") VALUES (1, 'a', 'c', 'acquire', NULL, 100, 600, 'e_00000000000000000000000000000001');
INSERT INTO "events" ("id", "leaseId", "client", "kind", "reason", "atS", "expiresAtS", "cursor") VALUES (2, 'b', 'd', 'acquire', NULL, 100, 600, 'e_00000000000000000000000000000002');
INSERT INTO "events" ("id", "leaseId", "client", "kind", "reason", "atS", "expiresAtS", "cursor") VALUES (3, 'c', 'c', 'acquire', NULL, 100, 110, 'e_00000000000000000000000000000003');
INSERT INTO "events" ("id", "leaseId", "client", "kind", "reason", "atS", "expiresAtS", "cursor") VALUES (4, NULL, 'c', 'refuse', 'Draining', 100, NULL, 'e_00000000000000000000000000000004');
INSERT INTO "events" ("id", "leaseId", "client", "kind", "reason", "atS", "expiresAtS", "cursor") VALUES (5, 'b', 'd', 'release', NULL, 100, NULL, 'e_00000000000000000000000000000005');
INSERT INTO "events" ("id", "leaseId", "client", "kind", "reason", "atS", "expiresAtS", "cursor") VALUES (6, 'c', 'c', 'expire', 'absolute', 200, NULL, 'e_00000000000000000000000000000006');
INSERT INTO "events" ("id", "leaseId", "client", "kind", "reason", "atS", "expiresAtS", "cursor") VALUES (7, 'b', 'd', 'cleaned', NULL, 200, NULL, 'e_00000000000000000000000000000007');
INSERT INTO "events" ("id", "leaseId", "client", "kind", "reason", "atS", "expiresAtS", "cursor") VALUES (8, 'c', 'c', 'cleaned', NULL, 200, NULL, 'e_00000000000000000000000000000008');
DELETE FROM sqlite_sequence;
INSERT INTO sqlite_sequence (name, seq) VALUES ('events', 8);
PRAGMA user_version = 9;
