import { randomUUID } from "node:crypto";
import { ZCODE_VERSION } from "@zcode/shared";
import {
  ENTERPRISE_MAX_POST_BYTES,
  ENTERPRISE_MAX_REPORT_RESULTS,
  enterpriseReportSchema,
  type EnterpriseReport,
} from "@zcode/shared/enterprise-protocol";
import { reportResults, type Snapshot } from "./snapshot.js";
import { EnterpriseError, parse } from "./transport.js";

/** 不同批次使用等长的 UUID。按实际 JSON 编码累计字节，不能用 UTF-16 长度估算中文或转义字符。 */
export function* reportBatches(state: Snapshot, previous?: Snapshot) {
  const at = new Date().toISOString();
  const create = (): EnterpriseReport => ({
    schemaVersion: 1,
    reportId: randomUUID(),
    deviceId: state.connectionId,
    clientVersion: ZCODE_VERSION,
    revision: state.revision,
    at,
    results: [],
  });
  let batch = create();
  const overhead = Buffer.byteLength(JSON.stringify(batch));
  let bytes = overhead;
  for (const result of reportResults(state, previous)) {
    const size = Buffer.byteLength(JSON.stringify(result));
    // 单条超限时分批也无法提交，直接失败，避免反复生成空批。
    if (overhead + size > ENTERPRISE_MAX_POST_BYTES) throw new EnterpriseError("size");
    if (
      batch.results.length >= ENTERPRISE_MAX_REPORT_RESULTS ||
      bytes + size + (batch.results.length ? 1 : 0) > ENTERPRISE_MAX_POST_BYTES
    ) {
      yield parse(enterpriseReportSchema, batch);
      batch = create();
      bytes = overhead;
    }
    bytes += size + (batch.results.length ? 1 : 0);
    batch.results.push(result);
  }
  // 空目录也需要一份确认，通知管理员本机已完成本轮同步。
  yield parse(enterpriseReportSchema, batch);
}
