// 本机模拟宿主：按 plugin/ghost.json 里每个工具的 parameters 校验入参，模拟真 Cindy 的参数校验。
// 真 Cindy 会拒收不合清单的参数（比如 additionalProperties:false 时多出的字段），本机原来不查，
// 2026-12-07 board_sync_view 的 imageLoad/shot 就因此只在真机上才会被拒。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST = path.join(HERE, "../../plugin/ghost.json");
export const VIOLATION_LOG = path.join(HERE, ".schema-violations.log");

let schemas = null;
let visibility = null;
function loadSchemas() {
  if (!schemas) {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
    schemas = new Map(manifest.tools.map(tool => [tool.name, tool.parameters || { type: "object" }]));
    // 照真 Cindy：ghost.json 的 mcpApps.ui.tools[工具].visibility 决定谁能调（model = agent，app = 页面）
    visibility = new Map();
    (function walk(node) {
      if (!node || typeof node !== "object") return;
      for (const [key, value] of Object.entries(node)) {
        if (value && typeof value === "object" && Array.isArray(value.visibility) && schemas.has(key)) visibility.set(key, value.visibility);
        else walk(value);
      }
    })(manifest);
  }
  return schemas;
}

// caller 是 "model"（agent）或 "app"（页面）；清单没写 visibility 的工具按 MCP Apps 默认两边都能调
export function callerAllowed(tool, caller) {
  loadSchemas();
  const allowed = visibility.get(tool) || ["model", "app"];
  return allowed.includes(caller);
}

// 照 Cindy 文档：页面消息连同 JSON 封装不得超过 4 MiB（REFERENCE.md「页面消息包含 JSON 后不得超过 4 MiB」）
export const MCP_APPS_MAX_BYTES = 4 * 1024 * 1024;
export function messageBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}
export function logViolation(tool, errors) {
  fs.appendFileSync(VIOLATION_LOG, JSON.stringify({ at: new Date().toISOString(), tool, errors }) + "\n");
}

function typeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (Number.isInteger(value)) return "integer";
  return typeof value;
}

function typeMatches(value, type) {
  const actual = typeOf(value);
  if (type === "number") return actual === "number" || actual === "integer";
  return actual === type;
}

function check(schema, value, at, errors) {
  if (!schema || typeof schema !== "object") return;
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some(t => typeMatches(value, t))) {
      errors.push(`${at}: 类型应为 ${types.join("|")}，实际 ${typeOf(value)}`);
      return;
    }
  }
  if (schema.enum && !schema.enum.some(v => JSON.stringify(v) === JSON.stringify(value))) {
    errors.push(`${at}: 取值不在 ${JSON.stringify(schema.enum)} 里`);
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${at}: 小于 ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${at}: 大于 ${schema.maximum}`);
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) errors.push(`${at}: 应大于 ${schema.exclusiveMinimum}`);
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) errors.push(`${at}: 应小于 ${schema.exclusiveMaximum}`);
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${at}: 短于 ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${at}: 长于 ${schema.maxLength}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${at}: 少于 ${schema.minItems} 项`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${at}: 多于 ${schema.maxItems} 项`);
    if (schema.items) value.forEach((item, i) => check(schema.items, item, `${at}[${i}]`, errors));
  }
  if (typeOf(value) === "object") {
    const props = schema.properties || {};
    for (const key of schema.required || []) {
      if (!(key in value)) errors.push(`${at}: 缺必填字段 ${key}`);
    }
    for (const [key, sub] of Object.entries(value)) {
      if (key in props) check(props[key], sub, `${at}.${key}`, errors);
      else if (schema.additionalProperties === false) errors.push(`${at}: 清单不允许的字段 ${key}`);
      else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        check(schema.additionalProperties, sub, `${at}.${key}`, errors);
      }
    }
  }
}

// 返回 null 表示合规；否则返回错误列表，并追加一行到 .schema-violations.log
export function validateToolArgs(tool, args) {
  const schema = loadSchemas().get(tool);
  if (!schema) return [`未知工具 ${tool}`];
  const errors = [];
  check(schema, args ?? {}, tool, errors);
  if (!errors.length) return null;
  fs.appendFileSync(VIOLATION_LOG, JSON.stringify({ at: new Date().toISOString(), tool, errors }) + "\n");
  return errors;
}

// 真 Cindy 拒收时工具结果是 isError；这里照这个形状回给页面和测试
export function schemaRejection(tool, errors) {
  return {
    result: {
      isError: true,
      content: [{ type: "text", text: `参数不合清单（${tool}）：${errors.slice(0, 3).join("；")}` }],
      structuredContent: { ok: false, errorCode: "INVALID_PARAMS", errors },
    },
  };
}
