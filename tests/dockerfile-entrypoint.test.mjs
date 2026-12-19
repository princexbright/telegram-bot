import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import test from "node:test";

const dockerfileUrl = new URL("../Dockerfile", import.meta.url);
const distEntryUrl = new URL("../dist/index.js", import.meta.url);
const srcIndexUrl = new URL("../src/index.ts", import.meta.url);

/**
 * Extract the final-stage CMD instruction from a Dockerfile and validate that
 * it starts `node dist/index.js` directly in JSON exec form (PID 1) with no
 * npm or shell wrapper in between.
 */
function parseFinalStageCmd(dockerfileContent) {
  const lines = dockerfileContent.split(/\r?\n/);
  let stageCmds = [];
  let stageEntrypoints = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    if (/^FROM\s+/i.test(line)) {
      stageCmds = [];
      stageEntrypoints = [];
      continue;
    }

    const cmdMatch = line.match(/^CMD\s+(.+)$/i);
    if (cmdMatch) {
      stageCmds.push(cmdMatch[1].trim());
      continue;
    }

    const entryMatch = line.match(/^ENTRYPOINT\s+(.+)$/i);
    if (entryMatch) {
      stageEntrypoints.push(entryMatch[1].trim());
    }
  }

  return {
    cmd: stageCmds.at(-1) ?? null,
    entrypoint: stageEntrypoints.at(-1) ?? null,
  };
}

function validateDirectNodeCmd(dockerfileContent) {
  const { cmd, entrypoint } = parseFinalStageCmd(dockerfileContent);

  if (entrypoint !== null) {
    throw new Error(
      `Unexpected ENTRYPOINT in final stage (${entrypoint}); expected direct node CMD`,
    );
  }
  if (cmd === null) {
    throw new Error("Final stage is missing a CMD instruction");
  }
  if (!cmd.startsWith("[")) {
    throw new Error(
      `CMD must use JSON exec form so node runs as PID 1, got shell form: ${cmd}`,
    );
  }

  let argv;
  try {
    argv = JSON.parse(cmd);
  } catch (err) {
    throw new Error(`CMD is not valid JSON exec form: ${cmd} (${err.message})`);
  }

  if (!Array.isArray(argv) || argv.some((part) => typeof part !== "string")) {
    throw new Error(`CMD exec form must be a JSON string array, got: ${cmd}`);
  }

  if (argv[0] !== "node" || argv[1] !== "dist/index.js" || argv.length !== 2) {
    throw new Error(
      `CMD must invoke ["node", "dist/index.js"] directly without npm/shell wrappers, got: ${cmd}`,
    );
  }

  return argv;
}

test("production Dockerfile starts node dist/index.js directly in exec form", async () => {
  const dockerfile = await readFile(dockerfileUrl, "utf8");
  const argv = validateDirectNodeCmd(dockerfile);
  assert.deepEqual(argv, ["node", "dist/index.js"]);
});

test("compiled dist/index.js entrypoint exists and registers SIGTERM/SIGINT handlers", async () => {
  await assert.doesNotReject(() => access(distEntryUrl));

  const srcIndex = await readFile(srcIndexUrl, "utf8");
  assert.match(srcIndex, /process\.on\(["']SIGTERM["']/);
  assert.match(srcIndex, /process\.on\(["']SIGINT["']/);
});

test("validator rejects npm wrapper, shell form, sh -c wrapper, and missing CMD", () => {
  assert.throws(
    () =>
      validateDirectNodeCmd(
        'FROM node:20-alpine AS runner\nCMD ["npm", "start"]\n',
      ),
    /must invoke \["node", "dist\/index\.js"\] directly/,
  );

  assert.throws(
    () =>
      validateDirectNodeCmd(
        "FROM node:20-alpine AS runner\nCMD node dist/index.js\n",
      ),
    /must use JSON exec form/,
  );

  assert.throws(
    () =>
      validateDirectNodeCmd(
        'FROM node:20-alpine AS runner\nCMD ["sh", "-c", "node dist/index.js"]\n',
      ),
    /must invoke \["node", "dist\/index\.js"\] directly/,
  );

  assert.throws(
    () => validateDirectNodeCmd("FROM node:20-alpine AS runner\n"),
    /missing a CMD instruction/,
  );
});
