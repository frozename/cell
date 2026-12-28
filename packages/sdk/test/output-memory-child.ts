import type { ExecRequest } from "@cell/contract";

import { runClient } from "@cell/sdk";
import { argv as processArgv, resourceUsage, stdout } from "node:process";

import { execReply } from "../src/client-ssh-reply.js";
import { argv, leased } from "./client-fixtures.js";

// `resourceUsage` reports the whole process, so each output shape is measured in one of its own.
const unit = JSON.parse(processArgv[2] ?? "") as string;
const size = Number(processArgv[3]);
const ending = JSON.parse(processArgv[4] ?? "") as string;
const failed = ending.includes("@@SANDBOX-ERR ");

const encoder = new TextEncoder();
const repeated = encoder.encode(unit);
const output = new Uint8Array(Math.ceil(size / repeated.length) * repeated.length);
output.set(repeated);
for (let filled = repeated.length; filled < output.length; filled *= 2)
  output.copyWithin(filled, 0, Math.min(filled, output.length - filled));
const tail = encoder.encode(ending);
const stderr = new Uint8Array(output.length + tail.length);
stderr.set(output);
stderr.set(tail, output.length);

const deps = leased({
  exec: (request: ExecRequest) =>
    Promise.resolve(
      execReply({ rc: failed ? 65 : 0, stdout: new Uint8Array(), stderr, sent: true }, request),
    ),
});
const before = resourceUsage().maxRSS;
const rc = await runClient(argv, deps);
const grown = (resourceUsage().maxRSS - before) * 1024;
stdout.write(JSON.stringify({ rc, ratio: grown / output.length }));
