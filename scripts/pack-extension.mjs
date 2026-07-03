import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const extensionDir = join(root, "extension");
const outDir = join(root, "extension-dist");
const zipOnly = process.argv.includes("--zip");
const table = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  return value >>> 0;
});

mkdirSync(outDir, { recursive: true });

const zipPath = join(outDir, "job-hub-extension.zip");
writeZip(extensionDir, zipPath);
console.log(`Created ${zipPath}`);

if (!zipOnly) {
  const chrome = findChrome();
  if (!chrome) {
    console.log("Chrome executable was not found. Use Chrome's Pack extension button or run npm run extension:zip.");
    process.exit(0);
  }

  const pemPath = join(outDir, "job-hub-extension.pem");
  const crxPath = join(outDir, "job-hub-extension.crx");
  rmIfExists(crxPath);
  const args = [`--pack-extension=${extensionDir}`];
  if (existsSync(pemPath)) args.push(`--pack-extension-key=${pemPath}`);
  execFileSync(chrome, args, { stdio: "inherit" });

  const generatedCrx = `${extensionDir}.crx`;
  const generatedPem = `${extensionDir}.pem`;
  if (existsSync(generatedCrx)) writeFileSync(crxPath, readFileSync(generatedCrx));
  if (existsSync(generatedPem) && !existsSync(pemPath)) writeFileSync(pemPath, readFileSync(generatedPem));
  rmIfExists(generatedCrx);
  rmIfExists(generatedPem);
  console.log(`Created ${crxPath}`);
}

function findChrome() {
  const candidates = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

function rmIfExists(path) {
  if (existsSync(path)) rmSync(path, { force: true });
}

function writeZip(sourceDir, targetPath) {
  const files = listFiles(sourceDir);
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const file of files) {
    const relative = file.replace(`${sourceDir}\\`, "").replaceAll("\\", "/");
    const data = readFileSync(file);
    const compressed = zlib.deflateRawSync(data);
    const crc = crc32(data);
    const name = Buffer.from(relative);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, name, compressed);

    const centralFile = Buffer.alloc(46);
    centralFile.writeUInt32LE(0x02014b50, 0);
    centralFile.writeUInt16LE(20, 4);
    centralFile.writeUInt16LE(20, 6);
    centralFile.writeUInt16LE(0, 8);
    centralFile.writeUInt16LE(8, 10);
    centralFile.writeUInt16LE(0, 12);
    centralFile.writeUInt16LE(0, 14);
    centralFile.writeUInt32LE(crc, 16);
    centralFile.writeUInt32LE(compressed.length, 20);
    centralFile.writeUInt32LE(data.length, 24);
    centralFile.writeUInt16LE(name.length, 28);
    centralFile.writeUInt16LE(0, 30);
    centralFile.writeUInt16LE(0, 32);
    centralFile.writeUInt16LE(0, 34);
    centralFile.writeUInt16LE(0, 36);
    centralFile.writeUInt32LE(0, 38);
    centralFile.writeUInt32LE(offset, 42);
    central.push(centralFile, name);
    offset += local.length + name.length + compressed.length;
  }

  const centralSize = central.reduce((sum, chunk) => sum + chunk.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  writeFileSync(targetPath, Buffer.concat([...chunks, ...central, end]));
}

function listFiles(dir) {
  return readdirSync(dir)
    .flatMap((entry) => {
      const path = join(dir, entry);
      const stat = statSync(path);
      return stat.isDirectory() ? listFiles(path) : [path];
    })
    .filter((path) => !basename(path).startsWith("."));
}

function crc32(buffer) {
  let crc = -1;
  for (const byte of buffer) {
    crc = (crc >>> 8) ^ table[(crc ^ byte) & 0xff];
  }
  return (crc ^ -1) >>> 0;
}
