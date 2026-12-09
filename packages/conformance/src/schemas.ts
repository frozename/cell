import * as contract from "@cell/contract";
import { decodeWireJson } from "@cell/sdk";

import type { ConformanceViolation } from "./types.js";

const cases = {
  "offer.request": contract.OfferRequestSchema,
  "offer.response": contract.SandboxOfferSchema,
  "acquire.request": contract.AcquireRequestSchema,
  "acquire.response": contract.AcquireResponseSchema,
  "renew.request": contract.RenewRequestSchema,
  "renew.response": contract.RenewResponseSchema,
  "release.request": contract.ReleaseRequestSchema,
  "release.response": contract.ReleaseResponseSchema,
  "list.request": contract.ListRequestSchema,
  "list.response": contract.ListResponseSchema,
  "events.request": contract.EventsRequestSchema,
  "events.response": contract.SandboxEventSchema,
  "drain.request": contract.DrainRequestSchema,
  "drain.response": contract.DrainResponseSchema,
  "header.request": contract.RequestHeaderSchema,
  "data-plane.request": contract.DataPlaneRequestSchema,
  "hello.request": contract.HelloRequestSchema,
  "hello.response": contract.HelloResponseSchema,
  "probe.request": contract.ProbeRequestSchema,
  "probe.response": contract.ProbeResponseSchema,
  "sync-plan.request": contract.SyncPlanRequestSchema,
  "sync-plan.response": contract.SyncPlanResponseSchema,
  "sync-apply.request": contract.SyncApplyRequestSchema,
  "sync-apply.response": contract.SyncApplyResponseSchema,
  "prepare.request": contract.PrepareRequestSchema,
  "prepare.response": contract.PrepareResponseSchema,
  "exec.request": contract.ExecRequestSchema,
  "exec.response": contract.StreamResultSchema,
  "attach.request": contract.AttachRequestSchema,
  "attach.response": contract.StreamResultSchema,
  "signal.request": contract.SignalRequestSchema,
  "signal.response": contract.SignalResponseSchema,
  "git-in.request": contract.GitInRequestSchema,
  "git-in.response": contract.GitInResponseSchema,
  "sync-out.request": contract.SyncOutRequestSchema,
  "sync-out.response": contract.SyncOutResponseSchema,
  "fs.request": contract.FsRequestSchema,
  "fs.response": contract.FsResponseSchema,
  "gc.request": contract.GcRequestSchema,
  "gc.response": contract.GcResponseSchema,
} as const;

export type SchemaKind = keyof typeof cases;
export interface SchemaCandidate {
  roundTrip(kind: SchemaKind, text: string): string;
}

const wireExamples: Record<SchemaKind, string> = {
  "offer.request": "{}",
  "offer.response":
    '{"contract":"v1","node":"node","enabled":true,"draining":false,"os":"linux","arch":"arm64","cpuCount":1,"flavours":[],"pool":{"memGiB":1,"usedGiB":0,"cpuQuotaPct":0,"slots":{"total":0,"used":0}},"host":{"load1":0,"swapPct":0,"swapTrend":"steady","freeDiskGiB":1,"freeInodesPct":100},"guard":{"state":"open","probes":[]},"kinds":[],"classes":[],"toolchains":{"bun":[]}}',
  "acquire.request":
    '{"client":"client","kind":"check","class":"check-m","tag":"","ttlS":900,"priority":3,"preemptible":true,"requirements":{},"waitMs":5000}',
  "acquire.response": '{"ok":false,"reason":"PoolExhausted","detail":"busy"}',
  "renew.request": '{"leaseId":"lease","ttlS":1}',
  "renew.response": '{"ok":false,"reason":"Expired"}',
  "release.request": '{"leaseId":"lease"}',
  "release.response": '{"released":true}',
  "list.request": "{}",
  "list.response": "[]",
  "events.request": "{}",
  "events.response":
    '{"id":"event","at":1,"node":"node","client":"client","type":"refuse","reason":"PoolExhausted"}',
  "drain.request": '{"draining":true}',
  "drain.response": '{"draining":true}',
  "header.request":
    '{"verb":"hello","execToken":"eyJ2IjoxLCJhdWQiOiJjZWxsOnNhbmRib3gtZXhlYyIsIm5vZGUiOiJub2RlIiwibGVhc2VJZCI6ImxlYXNlIiwiY2xpZW50IjoiY2xpZW50Iiwia2luZCI6ImNoZWNrIiwiY2xhc3MiOiJjaGVjay1tIiwid29ya3NwYWNlS2V5Ijoid29ya3NwYWNlIiwidmVyYnMiOlsiaGVsbG8iLCJ2ZXJzaW9uIl0sImV4cCI6MTAwMH0.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","args":{}}',
  "data-plane.request":
    '{"verb":"hello","execToken":"eyJ2IjoxLCJhdWQiOiJjZWxsOnNhbmRib3gtZXhlYyIsIm5vZGUiOiJub2RlIiwibGVhc2VJZCI6ImxlYXNlIiwiY2xpZW50IjoiY2xpZW50Iiwia2luZCI6ImNoZWNrIiwiY2xhc3MiOiJjaGVjay1tIiwid29ya3NwYWNlS2V5Ijoid29ya3NwYWNlIiwidmVyYnMiOlsiaGVsbG8iLCJ2ZXJzaW9uIl0sImV4cCI6MTAwMH0.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","args":{}}',
  "hello.request":
    '{"verb":"hello","execToken":"eyJ2IjoxLCJhdWQiOiJjZWxsOnNhbmRib3gtZXhlYyIsIm5vZGUiOiJub2RlIiwibGVhc2VJZCI6ImxlYXNlIiwiY2xpZW50IjoiY2xpZW50Iiwia2luZCI6ImNoZWNrIiwiY2xhc3MiOiJjaGVjay1tIiwid29ya3NwYWNlS2V5Ijoid29ya3NwYWNlIiwidmVyYnMiOlsiaGVsbG8iLCJ2ZXJzaW9uIl0sImV4cCI6MTAwMH0.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","args":{}}',
  "hello.response":
    '{"protocol":3,"contract":"v1","flavour":"linux-container","toolchains":{"bun":[]},"root":"/","verbs":["hello"]}',
  "probe.request":
    '{"verb":"probe","execToken":"eyJ2IjoxLCJhdWQiOiJjZWxsOnNhbmRib3gtZXhlYyIsIm5vZGUiOiJub2RlIiwibGVhc2VJZCI6ImxlYXNlIiwiY2xpZW50IjoiY2xpZW50Iiwia2luZCI6ImNoZWNrIiwiY2xhc3MiOiJjaGVjay1tIiwid29ya3NwYWNlS2V5Ijoid29ya3NwYWNlIiwidmVyYnMiOlsiaGVsbG8iLCJ2ZXJzaW9uIl0sImV4cCI6MTAwMH0.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","args":{}}',
  "probe.response": '{"flavour":"linux-container","toolchains":{"bun":[]}}',
  "sync-plan.request":
    '{"verb":"sync-plan","execToken":"eyJ2IjoxLCJhdWQiOiJjZWxsOnNhbmRib3gtZXhlYyIsIm5vZGUiOiJub2RlIiwibGVhc2VJZCI6ImxlYXNlIiwiY2xpZW50IjoiY2xpZW50Iiwia2luZCI6ImNoZWNrIiwiY2xhc3MiOiJjaGVjay1tIiwid29ya3NwYWNlS2V5Ijoid29ya3NwYWNlIiwidmVyYnMiOlsiaGVsbG8iLCJ2ZXJzaW9uIl0sImV4cCI6MTAwMH0.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","args":{"manifest":[]}}',
  "sync-plan.response": '{"planId":"plan","need":[],"remove":[]}',
  "sync-apply.request":
    '{"verb":"sync-apply","execToken":"eyJ2IjoxLCJhdWQiOiJjZWxsOnNhbmRib3gtZXhlYyIsIm5vZGUiOiJub2RlIiwibGVhc2VJZCI6ImxlYXNlIiwiY2xpZW50IjoiY2xpZW50Iiwia2luZCI6ImNoZWNrIiwiY2xhc3MiOiJjaGVjay1tIiwid29ya3NwYWNlS2V5Ijoid29ya3NwYWNlIiwidmVyYnMiOlsiaGVsbG8iLCJ2ZXJzaW9uIl0sImV4cCI6MTAwMH0.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","args":{"planId":"plan","bytes":0}}',
  "sync-apply.response": '{"applied":0,"bytes":0}',
  "prepare.request":
    '{"verb":"prepare","execToken":"eyJ2IjoxLCJhdWQiOiJjZWxsOnNhbmRib3gtZXhlYyIsIm5vZGUiOiJub2RlIiwibGVhc2VJZCI6ImxlYXNlIiwiY2xpZW50IjoiY2xpZW50Iiwia2luZCI6ImNoZWNrIiwiY2xhc3MiOiJjaGVjay1tIiwid29ya3NwYWNlS2V5Ijoid29ya3NwYWNlIiwidmVyYnMiOlsiaGVsbG8iLCJ2ZXJzaW9uIl0sImV4cCI6MTAwMH0.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","args":{"lockfileDigest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","bun":"1.4.3","gitContext":null}}',
  "prepare.response": '{"cacheKey":"cache","hit":false,"secs":0}',
  "exec.request":
    '{"verb":"exec","execToken":"eyJ2IjoxLCJhdWQiOiJjZWxsOnNhbmRib3gtZXhlYyIsIm5vZGUiOiJub2RlIiwibGVhc2VJZCI6ImxlYXNlIiwiY2xpZW50IjoiY2xpZW50Iiwia2luZCI6ImNoZWNrIiwiY2xhc3MiOiJjaGVjay1tIiwid29ya3NwYWNlS2V5Ijoid29ya3NwYWNlIiwidmVyYnMiOlsiaGVsbG8iLCJ2ZXJzaW9uIl0sImV4cCI6MTAwMH0.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","args":{"execId":"exec","argv":["bun"],"cwd":".","env":{},"timeoutS":1,"outputMaxBytes":1,"stdin":null}}',
  "exec.response": '{"rc":0,"secs":0,"cpuS":0,"peakRssKiB":0,"timedOut":false}',
  "attach.request":
    '{"verb":"attach","execToken":"eyJ2IjoxLCJhdWQiOiJjZWxsOnNhbmRib3gtZXhlYyIsIm5vZGUiOiJub2RlIiwibGVhc2VJZCI6ImxlYXNlIiwiY2xpZW50IjoiY2xpZW50Iiwia2luZCI6ImNoZWNrIiwiY2xhc3MiOiJjaGVjay1tIiwid29ya3NwYWNlS2V5Ijoid29ya3NwYWNlIiwidmVyYnMiOlsiaGVsbG8iLCJ2ZXJzaW9uIl0sImV4cCI6MTAwMH0.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","args":{"execId":"exec","argv":["bun"],"cwd":".","env":{},"timeoutS":1,"outputMaxBytes":1,"io":{"mode":"stdio"}}}',
  "attach.response": '{"rc":0,"secs":0,"cpuS":0,"peakRssKiB":0,"timedOut":false}',
  "signal.request":
    '{"verb":"signal","execToken":"eyJ2IjoxLCJhdWQiOiJjZWxsOnNhbmRib3gtZXhlYyIsIm5vZGUiOiJub2RlIiwibGVhc2VJZCI6ImxlYXNlIiwiY2xpZW50IjoiY2xpZW50Iiwia2luZCI6ImNoZWNrIiwiY2xhc3MiOiJjaGVjay1tIiwid29ya3NwYWNlS2V5Ijoid29ya3NwYWNlIiwidmVyYnMiOlsiaGVsbG8iLCJ2ZXJzaW9uIl0sImV4cCI6MTAwMH0.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","args":{"execId":"exec","sig":"SIGINT"}}',
  "signal.response": '{"signalled":true}',
  "git-in.request":
    '{"verb":"git-in","execToken":"eyJ2IjoxLCJhdWQiOiJjZWxsOnNhbmRib3gtZXhlYyIsIm5vZGUiOiJub2RlIiwibGVhc2VJZCI6ImxlYXNlIiwiY2xpZW50IjoiY2xpZW50Iiwia2luZCI6ImNoZWNrIiwiY2xhc3MiOiJjaGVjay1tIiwid29ya3NwYWNlS2V5Ijoid29ya3NwYWNlIiwidmVyYnMiOlsiaGVsbG8iLCJ2ZXJzaW9uIl0sImV4cCI6MTAwMH0.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","args":{"head":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","bytes":0}}',
  "git-in.response": '{"head":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}',
  "sync-out.request":
    '{"verb":"sync-out","execToken":"eyJ2IjoxLCJhdWQiOiJjZWxsOnNhbmRib3gtZXhlYyIsIm5vZGUiOiJub2RlIiwibGVhc2VJZCI6ImxlYXNlIiwiY2xpZW50IjoiY2xpZW50Iiwia2luZCI6ImNoZWNrIiwiY2xhc3MiOiJjaGVjay1tIiwid29ya3NwYWNlS2V5Ijoid29ya3NwYWNlIiwidmVyYnMiOlsiaGVsbG8iLCJ2ZXJzaW9uIl0sImV4cCI6MTAwMH0.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","args":{"since":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}',
  "sync-out.response":
    '{"format":"none","base":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","bytes":0}',
  "fs.request":
    '{"verb":"fs","execToken":"eyJ2IjoxLCJhdWQiOiJjZWxsOnNhbmRib3gtZXhlYyIsIm5vZGUiOiJub2RlIiwibGVhc2VJZCI6ImxlYXNlIiwiY2xpZW50IjoiY2xpZW50Iiwia2luZCI6ImNoZWNrIiwiY2xhc3MiOiJjaGVjay1tIiwid29ya3NwYWNlS2V5Ijoid29ya3NwYWNlIiwidmVyYnMiOlsiaGVsbG8iLCJ2ZXJzaW9uIl0sImV4cCI6MTAwMH0.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","args":{"op":"read","path":"file"}}',
  "fs.response": '{"op":"read","data":""}',
  "gc.request":
    '{"verb":"gc","execToken":"eyJ2IjoxLCJhdWQiOiJjZWxsOnNhbmRib3gtZXhlYyIsIm5vZGUiOiJub2RlIiwibGVhc2VJZCI6ImxlYXNlIiwiY2xpZW50IjoiY2xpZW50Iiwia2luZCI6ImNoZWNrIiwiY2xhc3MiOiJjaGVjay1tIiwid29ya3NwYWNlS2V5Ijoid29ya3NwYWNlIiwidmVyYnMiOlsiaGVsbG8iLCJ2ZXJzaW9uIl0sImV4cCI6MTAwMH0.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","args":{}}',
  "gc.response": '{"removed":0,"bytes":0,"inodes":0}',
};

const additional: Partial<Record<SchemaKind, readonly string[]>> = {
  "list.response": [
    '[{"leaseId":"lease","node":"node","expiresAt":1000,"kind":"check","class":"check-m","flavour":"linux-container","workspaceKey":"workspace","limits":{"memGiB":1,"cpuPct":1,"pids":1,"timeoutS":1,"outputMaxBytes":1},"client":"client","tag":"","createdAt":1,"preemptible":true,"state":"active"}]',
  ],
  "probe.response": ['{"flavour":"linux-container","toolchains":{"bun":["1.4.3"]}}'],
  "acquire.response": [
    '{"ok":true,"leaseId":"lease","node":"node","expiresAt":1000,"kind":"check","class":"check-m","flavour":"linux-container","workspaceKey":"workspace","limits":{"memGiB":1,"cpuPct":1,"pids":1,"timeoutS":1,"outputMaxBytes":1},"execToken":"eyJ2IjoxLCJhdWQiOiJjZWxsOnNhbmRib3gtZXhlYyIsIm5vZGUiOiJub2RlIiwibGVhc2VJZCI6ImxlYXNlIiwiY2xpZW50IjoiY2xpZW50Iiwia2luZCI6ImNoZWNrIiwiY2xhc3MiOiJjaGVjay1tIiwid29ya3NwYWNlS2V5Ijoid29ya3NwYWNlIiwidmVyYnMiOlsiaGVsbG8iLCJ2ZXJzaW9uIl0sImV4cCI6MTAwMH0.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","ssh":{"host":"node","port":22,"user":"user","hostKeyFingerprint":"SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}}',
  ],
  "renew.response": [
    '{"ok":true,"expiresAt":1000,"execToken":"eyJ2IjoxLCJhdWQiOiJjZWxsOnNhbmRib3gtZXhlYyIsIm5vZGUiOiJub2RlIiwibGVhc2VJZCI6ImxlYXNlIiwiY2xpZW50IjoiY2xpZW50Iiwia2luZCI6ImNoZWNrIiwiY2xhc3MiOiJjaGVjay1tIiwid29ya3NwYWNlS2V5Ijoid29ya3NwYWNlIiwidmVyYnMiOlsiaGVsbG8iLCJ2ZXJzaW9uIl0sImV4cCI6MTAwMH0.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}',
  ],
  "hello.request": [wireExamples["hello.request"].replace('"hello"', '"version"')],
  "exec.request": [wireExamples["exec.request"].replace('"exec"', '"run"')],
  "data-plane.request": [
    wireExamples["hello.request"].replace('"hello"', '"version"'),
    ...(
      [
        "probe.request",
        "sync-plan.request",
        "sync-apply.request",
        "prepare.request",
        "exec.request",
        "attach.request",
        "signal.request",
        "git-in.request",
        "sync-out.request",
        "fs.request",
        "gc.request",
      ] as const
    ).map((kind) => wireExamples[kind]),
    wireExamples["exec.request"].replace('"exec"', '"run"'),
  ],
  "header.request": [
    wireExamples["hello.request"].replace('"hello"', '"version"'),
    wireExamples["exec.request"].replace('"exec"', '"run"'),
  ],
  "sync-plan.request": [
    wireExamples["sync-plan.request"].replace(
      '"manifest":[]',
      '"manifest":[{"path":"file","size":1,"mtime":0,"mode":0,"type":"file","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},{"path":"link","size":0,"mtime":0,"mode":0,"type":"symlink","link":"file"},{"path":"tree","size":0,"mtime":0,"mode":0,"type":"directory"}]',
    ),
  ],
  "prepare.request": [
    wireExamples["prepare.request"].replace(
      '"gitContext":null',
      '"gitContext":{"head":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","dirty":false}',
    ),
  ],
  "attach.request": [
    wireExamples["attach.request"].replace(
      '{"mode":"stdio"}',
      '{"mode":"pty","cols":80,"rows":24}',
    ),
  ],
  "sync-out.response": [
    '{"format":"git-patch","base":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","bytes":1}',
    '{"format":"git-bundle","base":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","head":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","bytes":1}',
    '{"format":"refused","base":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","bytes":0,"refused":[{"reason":"denied-path"}]}',
  ],
  "fs.request": ["stat", "list", "write", "glob"].map((op) =>
    wireExamples["fs.request"].replace(
      '{"op":"read","path":"file"}',
      op === "write"
        ? '{"op":"write","path":"file","data":""}'
        : op === "glob"
          ? '{"op":"glob","path":".","pattern":"*"}'
          : `{"op":"${op}","path":"file"}`,
    ),
  ),
  "fs.response": [
    '{"op":"write","bytes":0}',
    '{"op":"stat","entry":{"path":"file","size":0,"mtime":0,"mode":0,"type":"directory"}}',
    '{"op":"stat","entry":{"path":"file","size":1,"mtime":0,"mode":0,"type":"file","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}',
    '{"op":"stat","entry":{"path":"link","size":0,"mtime":0,"mode":0,"type":"symlink","link":"file"}}',
    '{"op":"list","paths":[]}',
    '{"op":"glob","paths":[]}',
  ],
  "events.response": [
    '{"id":"event","at":1,"node":"node","client":"client","type":"acquire","leaseId":"lease","expiresAt":1}',
    '{"id":"event","at":1,"node":"node","client":"client","type":"renew","leaseId":"lease","expiresAt":1}',
    ...["release", "expire", "reap", "preempt", "oom"].map(
      (type) =>
        `{"id":"event","at":1,"node":"node","client":"client","type":"${type}","leaseId":"lease"}`,
    ),
  ],
};

function negativesFor(kind: SchemaKind): string[] {
  const text = wireExamples[kind];
  const negatives = ["null", "{", '{"duplicate":1,"duplicate":2}'];
  if (text === "{}") negatives.push('{"extra":true}');
  else if (text.startsWith("{")) negatives.push(text.replace("{", '{"extra":true,'));
  if (kind === "sync-out.response")
    negatives.push(
      '{"format":"git-bundle","base":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","bytes":1}',
      '{"format":"git-patch","base":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","bytes":"bad"}',
      '{"format":"refused","base":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","bytes":0,"refused":[]}',
      '{"format":"none","base":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","bytes":"bad"}',
    );
  if (kind === "list.response")
    negatives.push(
      "[{}]",
      '[{"leaseId":"lease","node":"node","expiresAt":1000,"kind":"check","class":"check-m","flavour":"linux-container","workspaceKey":"workspace","limits":{"memGiB":"bad","cpuPct":1,"pids":1,"timeoutS":1,"outputMaxBytes":1},"client":"client","tag":"","createdAt":1,"preemptible":true,"state":"active"}]',
    );
  if (kind === "hello.response" || kind === "probe.response" || kind === "offer.response") {
    negatives.push(
      text.replace('"bun":[]', '"bun":"bad"'),
      text.replace('"bun":[]', '"bun":["bad"]'),
      text.replace('"bun":[]', '"bun":[],"extra":true'),
      text.replace('"bun":[]', '"bun":[],"bun":[]'),
    );
  }
  if (kind === "offer.response")
    negatives.push(
      text.replace('"total":0', '"total":"bad"'),
      text.replace('"total":0', '"total":0,"extra":true'),
      text.replace('"total":0', '"total":0,"total":0'),
    );
  if (kind === "exec.request")
    negatives.push(
      text.replace('"stdin":null', '"stdin":"!!!"'),
      text.replace('"timeoutS":1', '"timeoutS":"bad"'),
      text.replace('"timeoutS":1', '"timeoutS":1,"extra":true'),
      text.replace('"timeoutS":1', '"timeoutS":1,"timeoutS":1'),
    );
  if (kind === "fs.response") negatives.push('{"op":"read","data":"!!!"}');
  return negatives;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, canonical(item)]),
  );
}

function checkPositive(
  candidate: SchemaCandidate,
  kind: SchemaKind,
  text: string,
): ConformanceViolation[] {
  try {
    const result = decodeWireJson(candidate.roundTrip(kind, text));
    if (JSON.stringify(canonical(result)) !== JSON.stringify(canonical(decodeWireJson(text))))
      throw new TypeError("Changed value");
    return [];
  } catch (error: unknown) {
    return [{ check: `schema.${kind}.positive`, detail: String(error) }];
  }
}

export function checkSchemaRoundTrips(candidate: SchemaCandidate): readonly ConformanceViolation[] {
  const violations: ConformanceViolation[] = [];
  for (const name of Object.keys(cases)) {
    const kind = name as SchemaKind;
    for (const input of [wireExamples[kind], ...(additional[kind] ?? [])])
      violations.push(...checkPositive(candidate, kind, input));
    for (const input of negativesFor(kind)) {
      try {
        candidate.roundTrip(kind, input);
        violations.push({ check: `schema.${kind}.negative`, detail: "accepted invalid wire text" });
      } catch {
        // Rejection is the required result.
      }
    }
  }
  return violations;
}

export function validateSchemaWire(kind: SchemaKind, text: string): string {
  return JSON.stringify(cases[kind].parse(decodeWireJson(text)));
}
