import type { OtelConfig, OtelSignal } from "@zcode/shared/otel-export";
import type { Observation } from "./events.js";

// OTLP/HTTP JSON 的枚举使用数值，所有 64 位整数（含纳秒、计数）使用十进制字符串。
const nano = (ms: number) => String(BigInt(ms) * 1_000_000n);
type Attributes = Record<string, string | number | undefined>;
function attributes(values: Attributes) {
  return Object.entries(values).flatMap(([key, value]) =>
    value === undefined
      ? []
      : [
          {
            key,
            value: typeof value === "number" ? { intValue: String(value) } : { stringValue: value },
          },
        ],
  );
}

function dimensions(fact: Observation, config: OtelConfig): Attributes {
  return {
    "gen_ai.operation.name": fact.name,
    "openzwork.outcome": fact.outcome,
    "gen_ai.request.model": config.includeModel ? fact.model : undefined,
    "error.type": fact.outcome === "error" ? (fact.error ?? "unknown") : undefined,
  };
}

function details(fact: Observation, config: OtelConfig) {
  return attributes({
    ...dimensions(fact, config),
    "openzwork.duration_ms": fact.duration,
    "openzwork.attempt": fact.attempt,
    "openzwork.tool.calls": fact.toolCalls,
    "openzwork.time_to_first_content_ms": fact.firstContent,
    "gen_ai.usage.input_tokens": fact.input,
    "gen_ai.usage.output_tokens": fact.output,
    "gen_ai.usage.cache_read.input_tokens": fact.cacheRead,
    "gen_ai.usage.cache_creation.input_tokens": fact.cacheWrite,
    "gen_ai.usage.reasoning.output_tokens": fact.reasoning,
  });
}

function span(fact: Observation, config: OtelConfig) {
  return {
    traceId: fact.traceId,
    spanId: fact.spanId,
    parentSpanId: fact.parentSpanId,
    name: fact.name,
    kind: fact.name === "chat" ? 3 : 1,
    flags: 1,
    startTimeUnixNano: nano(Math.max(0, fact.end - (fact.duration ?? 0))),
    endTimeUnixNano: nano(fact.end),
    attributes: details(fact, config),
    status: { code: fact.outcome === "error" ? 2 : 0 },
  };
}
function logRecord(fact: Observation, config: OtelConfig) {
  const error = fact.outcome === "error";
  return {
    traceId: fact.traceId,
    spanId: fact.spanId,
    flags: 1,
    timeUnixNano: nano(fact.end),
    severityNumber: error ? 17 : 9,
    severityText: error ? "ERROR" : "INFO",
    body: { stringValue: fact.name + "." + fact.outcome },
    attributes: details(fact, config),
  };
}

const SECONDS = [0.01, 0.05, 0.1, 0.5, 1, 2, 5, 10, 30, 60, 120, 300, 600];
const TOKENS = [1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576];
interface Point {
  values: Attributes;
  count: number;
  sum: number;
  buckets: number[];
}

/** 同一批次内，同名且属性相同的测量合并为一个 delta 点。 */
function metrics(facts: Observation[], config: OtelConfig, from: number, to: number) {
  const series = new Map<string, { unit: string; bounds: number[]; points: Map<string, Point> }>();
  function add(
    name: string,
    value: number | undefined,
    values: Attributes,
    unit = "s",
    bounds = SECONDS,
  ) {
    if (value === undefined) return;
    let metric = series.get(name);
    if (!metric) {
      metric = { unit, bounds, points: new Map() };
      series.set(name, metric);
    }
    const key = JSON.stringify(values);
    let point = metric.points.get(key);
    if (!point) {
      point = { values, count: 0, sum: 0, buckets: Array<number>(bounds.length + 1).fill(0) };
      metric.points.set(key, point);
    }
    point.count++;
    point.sum += value;
    const index = bounds.findIndex((bound) => value <= bound);
    point.buckets[index < 0 ? bounds.length : index]!++;
  }
  for (const f of facts) {
    const dims = dimensions(f, config);
    const name =
      f.name === "chat"
        ? "gen_ai.client.operation.duration"
        : f.name === "execute_tool"
          ? "openzwork.tool.duration"
          : "openzwork.turn.duration";
    if (f.duration !== undefined) add(name, f.duration / 1000, dims);
    if (f.firstContent !== undefined)
      add("openzwork.model.time_to_first_content", f.firstContent / 1000, dims);
    for (const kind of ["input", "output"] as const)
      add(
        "gen_ai.client.token.usage",
        f[kind],
        { ...dims, "gen_ai.token.type": kind },
        "{token}",
        TOKENS,
      );
  }
  return Array.from(series, ([name, { unit, bounds, points }]) => ({
    name,
    unit,
    histogram: {
      aggregationTemporality: 1,
      dataPoints: Array.from(points.values(), (p) => ({
        attributes: attributes(p.values),
        startTimeUnixNano: nano(from),
        timeUnixNano: nano(to),
        count: String(p.count),
        sum: p.sum,
        explicitBounds: bounds,
        bucketCounts: p.buckets.map(String),
      })),
    },
  }));
}

export function encode(
  signal: OtelSignal,
  facts: Observation[],
  config: OtelConfig,
  from: number,
  to: number,
  instanceId: string,
): string | undefined {
  const resource = {
    attributes: attributes({
      "service.name": config.serviceName,
      "service.instance.id": instanceId,
    }),
  };
  const scope = { name: "openzwork.agent" };
  if (signal === "traces")
    return JSON.stringify({
      resourceSpans: [
        { resource, scopeSpans: [{ scope, spans: facts.map((f) => span(f, config)) }] },
      ],
    });
  if (signal === "logs")
    return JSON.stringify({
      resourceLogs: [
        { resource, scopeLogs: [{ scope, logRecords: facts.map((f) => logRecord(f, config)) }] },
      ],
    });
  const batch = metrics(facts, config, from, to);
  if (!batch.length) return undefined;
  return JSON.stringify({
    resourceMetrics: [{ resource, scopeMetrics: [{ scope, metrics: batch }] }],
  });
}
