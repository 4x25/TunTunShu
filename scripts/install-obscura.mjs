import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
try {
  process.loadEnvFile(".env");
} catch (error) {
  if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
}
const version = "v0.3.0";
const cache = process.env.XDG_CACHE_HOME?.trim() || join(process.env.HOME?.trim() || tmpdir(), ".cache");
const root = resolve(process.env.TTS_OBSCURA_INSTALL_DIR?.trim() || join(cache, "tuntunshu", "obscura"), version);
const configured = process.env.OBSCURA_BIN?.trim();
const architecture = process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : undefined;
const archiveName = architecture && `obscura-${architecture}-linux.tar.gz`;
const releaseBase = `https://github.com/h4ckf0r0day/obscura/releases/download/${version}`;
const releases = {
  "v0.3.0": {
    "obscura-x86_64-linux.tar.gz": "ec768f4ebe0148c32985e62114397a86974691e9f0364d14b24057aab4df1bdd",
    "obscura-aarch64-linux.tar.gz": "36175040350220dcb4b73624b5b056aa975b6fcb4a455f1e58ace0bcf7366082",
  },
};

function fail(message) {
  throw new Error(`Obscura 安装失败：${message}`);
}

async function executable(path) {
  try {
    const info = await stat(path);
    return info.isFile() && (info.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

async function verifyConfigured(command) {
  const path = command.includes("/") ? resolve(command) : command;
  if (command.includes("/") && !(await executable(path))) fail(`OBSCURA_BIN 不可执行：${path}`);
  const { stdout } = await execFileAsync(path, ["--version"], { timeout: 10_000 });
  console.log(`Obscura 已就绪：${path}（${stdout.trim() || "版本未知"}）`);
}

async function download(url) {
  const working = await mkdtemp(join(tmpdir(), "tts-obscura-download-"));
  const file = join(working, "archive");
  try {
    try {
      await execFileAsync("curl", ["--fail", "--location", "--proto", "=https", "--tlsv1.2", "--max-time", "120", "--retry", "2", "--output", file, url], { timeout: 150_000 });
      return await readFile(file);
    } catch (curlError) {
      if ((curlError && typeof curlError === "object" && "code" in curlError && curlError.code !== "ENOENT")) throw curlError;
    }
    const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(120_000) });
    if (!response.ok || !response.body) fail(`下载失败（HTTP ${response.status}）：${url}`);
    return Buffer.from(await response.arrayBuffer());
  } finally {
    await rm(working, { recursive: true, force: true });
  }
}

async function install() {
  if (process.platform !== "linux") {
    if (configured) return verifyConfigured(configured);
    console.log(`当前平台为 ${process.platform}，跳过 Linux Obscura 自动准备。`);
    return;
  }
  if (configured) {
    try {
      return await verifyConfigured(configured);
    } catch (error) {
      // Older deployments commonly kept OBSCURA_BIN=obscura from the example
      // file. Let the managed release repair that missing PATH installation.
      if (configured !== "obscura") throw error;
      console.warn("OBSCURA_BIN=obscura 不可用，将准备托管的 Obscura 发布包…");
    }
  }
  const checksums = releases[version];
  if (!checksums) fail(`未配置 ${version} 发布版的 SHA-256 校验值`);
  if (!archiveName || !checksums[archiveName]) fail(`不支持的 CPU 架构：${process.arch}`);
  const target = join(root, "obscura");
  if (await executable(target)) return verifyConfigured(target);

  await mkdir(root, { recursive: true, mode: 0o755 });
  const working = await mkdtemp(join(tmpdir(), "tts-obscura-install-"));
  const archive = join(working, archiveName);
  const extracted = join(working, "extract");
  try {
    console.log(`正在准备 Obscura ${version}（${architecture}）…`);
    const data = await download(`${releaseBase}/${archiveName}`);
    const digest = createHash("sha256").update(data).digest("hex");
    if (digest !== checksums[archiveName]) fail(`SHA-256 校验失败：${digest}`);
    await writeFile(archive, data, { mode: 0o600 });
    await mkdir(extracted, { mode: 0o700 });
    // Hostless may run as root without CAP_CHOWN. Ignore archive ownership so
    // extracting the signed release works in its restricted container too.
    await execFileAsync("tar", ["--no-same-owner", "-xzf", archive, "-C", extracted], { timeout: 30_000 });
    const unpacked = join(extracted, "obscura");
    if (!(await executable(unpacked))) fail("发布包中没有可执行的 obscura 文件");
    const temporary = join(root, `.obscura.${randomUUID()}.tmp`);
    await writeFile(temporary, await readFile(unpacked), { mode: 0o755 });
    await chmod(temporary, 0o755);
    await rename(temporary, target);
    await verifyConfigured(target);
  } finally {
    await rm(working, { recursive: true, force: true });
  }
}

await install();
