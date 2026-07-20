import { spawnSync } from "node:child_process";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rspack } from "@rspack/core";

const root = path.dirname(fileURLToPath(import.meta.url));
const cacheDir = path.join(root, ".rspack-cache");
const scope = "occasion_make_module_graph";
const expectedPanic = "ModuleGraphModule with identifier";
const mask = 0xffffffffffffffffn;
const hashMultiplier = 0xf1357aea2e62a9c5n;
const hashSeed1 = 0x243f6a8885a308d3n;
const hashSeed2 = 0x13198a2e03707344n;
const zeroCollapseGuard = 0xa4093822299f31d0n;

function config() {
  return {
    mode: "development",
    context: root,
    entry: "./src/index.js",
    output: {
      path: path.join(root, "dist"),
      filename: "main.js",
    },
    cache: {
      type: "persistent",
      storage: {
        type: "filesystem",
        directory: cacheDir,
      },
    },
  };
}

function runCompiler() {
  const compiler = rspack(config());
  return new Promise((resolve, reject) => {
    compiler.run((error, stats) => {
      compiler.close((closeError) => {
        if (error) return reject(error);
        if (closeError) return reject(closeError);
        if (stats.hasErrors()) {
          return reject(new Error(stats.toString({ all: false, errors: true })));
        }
        resolve();
      });
    });
  });
}

async function listFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(file)));
    else files.push(file);
  }
  return files;
}

// rustc-hash 2.x is used by Rspack's filesystem storage. These functions
// mirror its 64-bit FxHasher so the intentionally changed pack remains
// accepted by the storage integrity check.
function addToHash(hash, value) {
  return ((hash + value) * hashMultiplier) & mask;
}

function multiplyMix(left, right) {
  const full = left * right;
  return ((full & mask) ^ (full >> 64n)) & mask;
}

function hashBytes(bytes) {
  const length = bytes.length;
  let first = hashSeed1;
  let second = hashSeed2;

  if (length <= 16) {
    if (length >= 8) {
      first ^= bytes.readBigUInt64LE(0);
      second ^= bytes.readBigUInt64LE(length - 8);
    } else if (length >= 4) {
      first ^= BigInt(bytes.readUInt32LE(0));
      second ^= BigInt(bytes.readUInt32LE(length - 4));
    } else if (length > 0) {
      first ^= BigInt(bytes[0]);
      second ^= (BigInt(bytes[length - 1]) << 8n) | BigInt(bytes[Math.floor(length / 2)]);
    }
  } else {
    for (let offset = 0; offset + 16 <= length - 1; offset += 16) {
      const left = bytes.readBigUInt64LE(offset);
      const right = bytes.readBigUInt64LE(offset + 8);
      const mixed = multiplyMix(first ^ left, zeroCollapseGuard ^ right);
      first = second;
      second = mixed;
    }
    const suffix = bytes.subarray(length - 16);
    first ^= suffix.readBigUInt64LE(0);
    second ^= suffix.readBigUInt64LE(8);
  }

  return (multiplyMix(first, second) ^ BigInt(length)) & mask;
}

function hashPack(buffer) {
  let hash = 0n;
  let offset = 0;
  while (offset < buffer.length) {
    const newline = buffer.indexOf(0x0a, offset);
    if (newline < 0) break;
    const [keyLength, valueLength] = buffer
      .toString("utf8", offset, newline)
      .split(" ")
      .map(Number);
    offset = newline + 1;
    const key = buffer.subarray(offset, offset + keyLength);
    offset += keyLength;
    const value = buffer.subarray(offset, offset + valueLength);
    offset += valueLength;
    hash = addToHash(hash, BigInt(key.length));
    hash = addToHash(hash, hashBytes(key));
    hash = addToHash(hash, BigInt(value.length));
    hash = addToHash(hash, hashBytes(value));
  }
  return (((hash << 26n) | (hash >> 38n)) & mask).toString();
}

function parsePackRecords(buffer) {
  const records = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    const newline = buffer.indexOf(0x0a, offset);
    if (newline < 0) throw new Error("truncated pack record header");
    const [keyLength, valueLength] = buffer
      .toString("utf8", offset, newline)
      .split(" ")
      .map(Number);
    const keyStart = newline + 1;
    const valueStart = keyStart + keyLength;
    const end = valueStart + valueLength;
    if (!Number.isInteger(keyLength) || !Number.isInteger(valueLength) || end > buffer.length) {
      throw new Error("invalid pack record lengths");
    }
    records.push({
      start,
      end,
      key: buffer.toString("utf8", keyStart, valueStart),
      keyLength,
      valueLength,
    });
    offset = end;
  }
  return records;
}

async function removeModuleGraphPackEntry() {
  const packPath = (await listFiles(cacheDir)).find((file) =>
    file.endsWith(`${scope}/0.pack`),
  );
  if (!packPath) throw new Error(`could not find ${scope}/0.pack`);

  const original = await readFile(packPath);
  const records = parsePackRecords(original);
  const target = records.find((record) => record.key.endsWith("/src/dep.js"));
  if (!target) {
    throw new Error(`could not find dep.js module record; keys: ${records.map((r) => r.key).join(", ")}`);
  }

  const cacheMetaPath = path.join(path.dirname(packPath), "_meta");
  const cacheMeta = (await readFile(cacheMetaPath, "utf8")).trim().split("\n");
  const cacheMetaFields = cacheMeta[1].split(" ");
  if (cacheMetaFields[1] !== hashPack(original)) {
    throw new Error("the repro hash does not match Rspack's pack metadata");
  }

  const corrupted = Buffer.concat([original.subarray(0, target.start), original.subarray(target.end)]);
  await writeFile(packPath, corrupted);
  cacheMetaFields[1] = hashPack(corrupted);
  cacheMeta[1] = cacheMetaFields.join(" ");
  await writeFile(cacheMetaPath, `${cacheMeta.join("\n")}\n`);

  console.log(
    `removed ${target.key} from ${path.relative(root, packPath)} (value length ${target.valueLength})`,
  );
}

async function reproduce() {
  await rm(cacheDir, { recursive: true, force: true });
  await mkdir(path.join(root, "src"), { recursive: true });
  await writeFile(
    path.join(root, "src/index.js"),
    'import { value } from "./dep.js";\nexport { value };\n',
  );
  await writeFile(path.join(root, "src/dep.js"), "export const value = 42;\n");

  await runCompiler();
  await removeModuleGraphPackEntry();

  const result = spawnSync(
    process.execPath,
    [fileURLToPath(import.meta.url), "--recover"],
    {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, RUST_BACKTRACE: process.env.RUST_BACKTRACE || "1" },
      timeout: 120_000,
    },
  );
  const output = `${result.stdout || ""}${result.stderr || ""}`;
  console.log(`recover exit: ${result.status ?? `signal ${result.signal}`}`);
  console.log(output.trim().split("\n").slice(-12).join("\n"));

  if (result.signal === "SIGABRT" && output.includes(expectedPanic) && output.includes("not found")) {
    console.log("\nBUG REPRODUCED: missing module-graph recovery entry panics.");
    return;
  }
  console.error("\nBug not reproduced: recovery completed without the expected panic.");
  process.exitCode = 1;
}

if (process.argv.includes("--recover")) await runCompiler();
else await reproduce();
