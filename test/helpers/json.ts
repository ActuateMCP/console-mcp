/** Type guards for narrowing parsed JSON in tests. */
import assert from "node:assert/strict";

export type JsonObject = Record<string, unknown>;

export function isRecord(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function parseObject(text: string): JsonObject {
  const v: unknown = JSON.parse(text);
  assert.ok(isRecord(v), `expected a JSON object, got: ${text.slice(0, 200)}`);
  return v;
}

export function obj(o: JsonObject, key: string): JsonObject {
  const v = o[key];
  assert.ok(isRecord(v), `expected object at "${key}", got ${JSON.stringify(v)}`);
  return v;
}

export function arr(o: JsonObject, key: string): unknown[] {
  const v = o[key];
  assert.ok(Array.isArray(v), `expected array at "${key}", got ${JSON.stringify(v)}`);
  return v;
}

/** An array of objects at `key`. */
export function objs(o: JsonObject, key: string): JsonObject[] {
  return arr(o, key).map((v, i) => {
    assert.ok(isRecord(v), `expected object at "${key}[${i}]"`);
    return v;
  });
}

export function str(o: JsonObject, key: string): string {
  const v = o[key];
  assert.equal(typeof v, "string", `expected string at "${key}", got ${JSON.stringify(v)}`);
  return typeof v === "string" ? v : "";
}

export function num(o: JsonObject, key: string): number {
  const v = o[key];
  assert.equal(typeof v, "number", `expected number at "${key}", got ${JSON.stringify(v)}`);
  return typeof v === "number" ? v : NaN;
}

/** The `message` of each entry in `o[key]`. */
export function messages(o: JsonObject, key = "entries"): string[] {
  return objs(o, key).map((e) => str(e, "message"));
}
