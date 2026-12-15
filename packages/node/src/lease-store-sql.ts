export const OCCUPANCY = `
  WITH occupied AS (
    SELECT slot, memGiB, cpuPct FROM leases
    WHERE pool = $pool AND (state = 'active' OR cleanupPending = 1)
  )`;

export const MEMORY_FITS =
  "(COALESCE((SELECT SUM(memGiB) FROM occupied), 0) + $memGiB <= $totalMemGiB)";
export const CPU_FITS =
  "(COALESCE((SELECT SUM(cpuPct) FROM occupied), 0) <= $cpuQuotaPct - $cpuPct)";
export const SLOT_FITS = `(NOT EXISTS (SELECT 1 FROM occupied WHERE slot = $slot)
    AND NOT EXISTS (SELECT 1 FROM retired WHERE pool = $pool AND slot = $slot)
    AND (SELECT COUNT(*) FROM occupied) < $slots)`;

export const ACQUIRE = `${OCCUPANCY}
  INSERT INTO leases (
    id, client, kind, class, pool, slot, memGiB, cpuPct,
    createdAtS, expiresAtS, maxTtlS, idleTtlS, lastActivityS, state,
    flavour, effectivePriority, preemptible, workspaceOwned, tag, workspaceKey, limits
  )
  SELECT $id, $client, $kind, $class, $pool, $slot, $memGiB, $cpuPct,
    $now, $expiry, $maxTtlS, $idleTtlS, $now, 'active',
    $flavour, $effectivePriority, $preemptible, 1, $tag, $workspaceKey, $limits
  WHERE ${MEMORY_FITS} AND ${CPU_FITS} AND ${SLOT_FITS}
  ON CONFLICT (id) DO NOTHING
  RETURNING *`;

export const POOL_REFUSAL = `${OCCUPANCY}
  SELECT CASE
    WHEN NOT ${MEMORY_FITS} THEN 'PoolMemoryExhausted'
    WHEN NOT ${CPU_FITS} THEN 'CpuQuotaExhausted'
    WHEN NOT ${SLOT_FITS} THEN 'ConcurrencyCap'
  END AS reason`;

export const LIVE = `state = 'active' AND expiresAtS > $now
    AND (busy > 0 OR idleTtlS IS NULL OR lastActivityS > $now - idleTtlS)`;
export const LIVE_LEASE = `WHERE id = $id AND ${LIVE}`;
export const LIVE_WORKSPACE_LEASE = `FROM leases ${LIVE_LEASE}`;

export const END_LEASE = `
      UPDATE leases SET state = $state, reason = $reason, cleanupPending = 1, busy = 0, endedAtS = $now
      WHERE id = $id AND state = 'active' AND ($client IS NULL OR client = $client)
      RETURNING *
    `;

export const EXPIRE_LEASES = `
      UPDATE leases
      SET state = 'expired', reason = CASE WHEN expiresAtS <= $now THEN 'absolute' ELSE 'idle' END,
        cleanupPending = 1, busy = 0, endedAtS = $now
      WHERE state = 'active' AND ($client IS NULL OR client = $client)
        AND (expiresAtS <= $now OR (busy = 0 AND lastActivityS <= $now - idleTtlS))
      RETURNING *
    `;

export const RETIRE_SLOT =
  "INSERT INTO retired (pool, slot, reason, atS) VALUES (?, ?, ?, ?) ON CONFLICT (pool, slot) DO NOTHING";
export const OCCUPYING_LEASE = `
          SELECT * FROM leases WHERE pool = ? AND slot = ? AND (state = 'active' OR cleanupPending = 1)
        `;

export const UNCONFIRMED_LEASES = `SELECT id FROM leases WHERE state = 'active' AND execVerbs IS NULL
          AND limits IS NOT NULL AND createdAtS <= ?`;

export const ACTIVE_POOL_USAGE = `SELECT COUNT(*) AS slots, TOTAL(memGiB) AS memGiB, COALESCE(SUM(cpuPct), 0) AS cpuPct
       FROM leases WHERE pool = $pool AND ${LIVE}`;

export const BIND_EXEC_VERBS = `UPDATE leases SET execVerbs = $verbs ${LIVE_LEASE}
         AND limits IS NOT NULL AND execVerbs IS NULL`;
