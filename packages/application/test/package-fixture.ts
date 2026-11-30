import { readFile } from "node:fs/promises";
import { ZipArchive } from "@arkreverse/ingest";
// Test-only builder. No SDK, worker or application analysis is needed for package-content tests.
export function zipFixture(entries: readonly { name: string; content: string | Buffer }[]): Buffer {
  const locals: Buffer[] = [], centrals: Buffer[] = []; let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name), bytes = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content);
    let crc = 0xffffffff; for (const byte of bytes) { crc ^= byte; for (let n = 0; n < 8; n++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); } crc = (crc ^ 0xffffffff) >>> 0;
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x800, 6);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(bytes.length, 18); local.writeUInt32LE(bytes.length, 22); local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8); central.writeUInt32LE(crc, 16); central.writeUInt32LE(bytes.length, 20); central.writeUInt32LE(bytes.length, 24);
    central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, name, bytes); centrals.push(central, name); offset += local.length + name.length + bytes.length;
  }
  const directory = Buffer.concat(centrals), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
export async function resourceFixture(format = "v2") {
  const golden = JSON.parse(await readFile(new URL("../../../../fixtures/resources/compiled.json", import.meta.url), "utf8"));
  const config = { app: { bundleName: "org.arkreverse.resources", versionCode: 1, versionName: "1.0", label: "$string:app_name" },
    module: { name: "entry", mainElement: "EntryAbility", srcEntry: "./ets/EntryStage.ets", pages: "$profile:main_pages",
      requestPermissions: [{ name: "ohos.permission.INTERNET", reason: "$string:app_name" }],
      abilities: [{ name: "EntryAbility", srcEntry: "./ets/entryability/EntryAbility.ets", exported: true, label: "$string:16777216" },
        { name: "NoEntry" }, { name: "Unsafe", srcEntry: "../../host.ets", exported: false }] } };
  const zip = zipFixture([{ name: "module.json", content: JSON.stringify(config, null, 2) + "\n" },
    { name: "resources.index", content: Buffer.from(golden.formats[format].base64, "base64") },
    { name: "resources/base/media/mark.svg", content: '<svg xmlns="http://www.w3.org/2000/svg"><script>bad()</script></svg>' },
    { name: "resources/dark/media/mark.svg", content: '<svg xmlns="http://www.w3.org/2000/svg"></svg>' },
    { name: "resources/xldpi/media/mark.svg", content: '<svg xmlns="http://www.w3.org/2000/svg" width="48"></svg>' },
    { name: "resources/base/profile/main_pages.json", content: '{"src":["pages/Index"]}' },
    { name: "resources/rawfile/help.txt", content: "fixture help" },
    { name: "libs/arm64-v8a/libfixture.so", content: Buffer.from([0x7f, 69, 76, 70]) },
    { name: "bad.json", content: "{ broken" }, { name: "unsafe.html", content: "<script>bad()</script>" },
    ...Array.from({ length: 121 }, (_, i) => ({ name: `files/${String(i).padStart(3, "0")}.txt`, content: String(i) }))]);
  // Catch invalid builder output in the test fixture itself, before exercising the seekable reader.
  ZipArchive.open(zip);
  return zip;
}
