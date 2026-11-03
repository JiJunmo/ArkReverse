import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const workspace = fileURLToPath(new URL("../", import.meta.url));
const fixtures = join(workspace, "fixtures/resources");
const tool = process.env.ARKREVERSE_RESTOOL ?? "/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/toolchains/restool";
const version = spawnSync(tool, ["-v"], { encoding: "utf8" });
if (version.status !== 0 || !version.stdout.includes("6.1.0.003")) throw new Error("Expected pinned restool 6.1.0.003; set ARKREVERSE_RESTOOL");
const temporary = await mkdtemp(join(tmpdir(), "arkreverse-resource-fixture-"));
try {
  const output = join(temporary, "output"); await mkdir(output);
  const result = { producer: "RestoolV2 6.1.0.003", formats: {} };
  for (const format of ["v1", "v2"]) {
    const module = JSON.parse(await readFile(join(fixtures, "module.json"), "utf8"));
    if (format === "v2") { module.app.minAPIVersion = 60000020; module.app.targetAPIVersion = 60101024; }
    const configPath = join(temporary, "module.json"); await writeFile(configPath, JSON.stringify(module));
    const config = { configPath, packageName: "org.arkreverse.resources", output, moduleNames: "entry",
      ResourceTable: [join(temporary, "ResourceTable.js")], moduleResources: [join(fixtures, "input")], dependencies: [], iconCheck: false };
    const options = join(temporary, "restool.json"); await writeFile(options, JSON.stringify(config));
    const run = spawnSync(tool, ["-l", options, "-f"], { encoding: "utf8" });
    if (run.status !== 0) throw new Error(run.stdout + run.stderr);
    const bytes = await readFile(join(output, "resources.index"));
    if (!bytes.toString("ascii", 0, 32).startsWith(format === "v1" ? "Restool " : "RestoolV2 ")) throw new Error(`Wrong output format: ${format}`);
    result.formats[format] = { base64: bytes.toString("base64"), resourceTable: await readFile(join(output, "ResourceTable.txt"), "utf8") };
  }
  const destination = join(fixtures, "compiled.json"); const text = JSON.stringify(result, null, 2) + "\n";
  if (process.argv.includes("--update")) await writeFile(destination, text);
  else if (await readFile(destination, "utf8") !== text) throw new Error("Resource fixture changed; review before --update");
  console.log("Verified two official-compiler resource fixtures (5 IDs, 10 variants each).");
} finally { await rm(temporary, { recursive: true, force: true }); }
