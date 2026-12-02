// 加载随仓库发布的指纹参考库与检测器。
// 数据来源:Ikaleio/lm-detector(MIT),快照信息见 data/fingerprint/README.md。

import { readFile } from "node:fs/promises";
import { supportsDetector } from "./analyze.ts";
import { decodeDetector } from "./detector_codec.ts";
import type {
  FingerprintBank,
  FingerprintBankModel,
  SharedDetector,
} from "./types.ts";

export interface FingerprintData {
  bank: FingerprintBank;
  detector: SharedDetector;
}

let dataPromise: Promise<FingerprintData> | undefined;

async function readDataFile(name: string): Promise<Uint8Array> {
  try {
    return await readFile(new URL(`./fingerprint-data/${name}`, import.meta.url));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return readFile(new URL(`../../../data/fingerprint/${name}`, import.meta.url));
  }
}

function parseBank(value: unknown): FingerprintBank {
  if (!value || typeof value !== "object") {
    throw new Error("指纹参考库格式无效");
  }
  const raw = value as Partial<FingerprintBank>;
  if (typeof raw.built_at !== "string" || !Array.isArray(raw.models)) {
    throw new Error("指纹参考库缺少 built_at 或 models");
  }
  const models: FingerprintBankModel[] = raw.models.map((item, index) => {
    const model = item as Partial<FingerprintBankModel>;
    if (
      !model || typeof model.id !== "string" ||
      typeof model.display_name !== "string" ||
      typeof model.family !== "string" ||
      typeof model.family_name !== "string" ||
      typeof model.response_count !== "number"
    ) {
      throw new Error(`指纹参考库第 ${index + 1} 个模型元数据无效`);
    }
    return {
      id: model.id,
      display_name: model.display_name,
      family: model.family,
      family_name: model.family_name,
      response_count: model.response_count,
    };
  });
  return {
    schema: typeof raw.schema === "string" ? raw.schema : "",
    built_at: raw.built_at,
    reference_sha256: typeof raw.reference_sha256 === "string"
      ? raw.reference_sha256
      : undefined,
    models,
  };
}

async function load(): Promise<FingerprintData> {
  const [bankBytes, detectorBytes] = await Promise.all([
    readDataFile("bank.json"),
    readDataFile("shared_detector.bin"),
  ]);
  const bank = parseBank(JSON.parse(new TextDecoder().decode(bankBytes)));
  const detector = decodeDetector(detectorBytes);
  if (!supportsDetector(bank, detector)) {
    throw new Error("指纹参考库与检测器不匹配，请重新同步 data/fingerprint");
  }
  return { bank, detector };
}

/** 首次调用时读取并解码,之后复用;失败时清空缓存以便下次重试。 */
export function loadFingerprintData(): Promise<FingerprintData> {
  dataPromise ??= load().catch((error) => {
    dataPromise = undefined;
    throw error;
  });
  return dataPromise;
}
