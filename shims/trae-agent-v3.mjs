// version code constants
const TRAE_VERSION_CODE_FALLBACK = "20261124";
/** SG international fallback: no comparable roster measurement yet. */
const TRAE_VERSION_CODE_SG = "20260716";
const VERSION_CODE_BY_EDITION = {
	cn: TRAE_VERSION_CODE_FALLBACK,
	solo: TRAE_VERSION_CODE_FALLBACK,
	sg: TRAE_VERSION_CODE_SG,
	"solo-sg": TRAE_VERSION_CODE_SG
};
const TRAE_CN_AGENT_TASK_PATH = "/api/agent/v3/create_agent_task";
// Auto-extracted from dsh-connect-trae 4.20.3 lib/index.js (agent-v3 transport)
// for AstrBot trae-shim.mjs. Keep in sync with upstream protocol updates.
import { randomBytes, randomUUID, createCipheriv, createHash } from "node:crypto";
import { cpus, release, userInfo, homedir } from "node:os";

function identityHeaders(identity) {
	return {
		"x-machine-id": identity.machineId,
		"x-device-id": identity.deviceId,
		"x-device-type": identity.platform === "darwin" ? "mac" : identity.platform === "win32" ? "windows" : identity.platform,
		...identity.deviceBrand === void 0 ? {} : { "x-device-brand": identity.deviceBrand },
		...identity.deviceCpu === void 0 ? {} : { "x-device-cpu": identity.deviceCpu },
		...identity.osVersion === void 0 ? {} : { "x-os-version": identity.osVersion },
		...identity.appVersion === void 0 ? {} : {
			"x-app-version": identity.appVersion,
			"x-ide-version": identity.appVersion
		},
		...identity.buildVersion === void 0 ? {} : {
			"x-app-version-code": identity.buildVersion,
			"x-ide-version-code": identity.buildVersion
		},
		"x-ide-version-type": "stable"
	};
}
function normalizeTraeVersionCode(buildVersion, edition = "cn", route = "solo") {
	const fallback = route === "enterprise" ? TRAE_VERSION_CODE_FALLBACK : VERSION_CODE_BY_EDITION[edition];
	if (buildVersion === void 0 || buildVersion.trim() === "") return fallback;
	const trimmed = buildVersion.trim();
	return /^\d+$/.test(trimmed) ? trimmed : fallback;
}
/**
* Headers shared by every Trae edition. The same shape is accepted by both
* gateways (verified read-only on the international gateway 2026-09-15,
* docs/INTL_SG_EVIDENCE.md §2.3: identical `x-app-id`, identity headers, and
* `Cloud-IDE-JWT` auth), so there is no per-edition branch any more — except
* the version-code fallback, which follows `credential.edition` and the
* request's `route` (see `normalizeTraeVersionCode`).
*/
function buildTraeHeaders(credential, identity, options = {}) {
	const requestId = options.requestId ?? randomUUID();
	const traceId = requestId.replaceAll("-", "").slice(0, 32);
	const profile = options.profile ?? "agent-task";
	const common = {
		"Authorization": `Cloud-IDE-JWT ${credential.accessToken}`,
		"X-Ide-Token": credential.accessToken,
		"x-plugin-channel": "icube-ai",
		"User-Agent": `Trae/${identity.appVersion ?? identity.buildVersion ?? "unknown"}`,
		"x-app-id": options.appId ?? "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8",
		...identityHeaders(identity),
		"x-app-version-code": normalizeTraeVersionCode(identity.buildVersion, credential.edition, options.route),
		"x-ide-version-code": normalizeTraeVersionCode(identity.buildVersion, credential.edition, options.route),
		"x-custom-trace-id": traceId,
		"x-flow-traceparent": `04-${traceId}-${traceId.slice(0, 16)}-01`,
		"request-traffic-type": "prod",
		"Content-Type": "application/json"
	};
	if (profile === "native-curl") return {
		"Content-Type": "application/json",
		"request-traffic-type": "prod",
		"x-app-id": options.appId ?? "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8",
		...identityHeaders(identity),
		"x-custom-trace-id": traceId,
		"x-flow-traceparent": `04-${traceId}-${traceId.slice(0, 16)}-01`,
		"X-Ide-Token": credential.accessToken
	};
	if (profile === "model-detail") return {
		...common,
		"Accept": "application/json"
	};
	if (profile === "raw-chat") return {
		...common,
		"Accept": "text/event-stream"
	};
	return {
		...common,
		"X-Cloudide-Token": credential.accessToken,
		"x-uid": credential.userId,
		"x-request-id": requestId,
		"x-trae-request-id": requestId,
		"Accept": "text/event-stream"
	};
}
/** Backwards-compatible alias; the headers are no longer CN-specific. */
const buildTraeCnHeaders = buildTraeHeaders;
function traeEndpoint(baseUrl, path) {
	return `${baseUrl.replace(/\/$/, "")}/${path.replace(/^\//, "")}`;
}
function normalizeTraeToolSchema(value) {
	return normalizeSchemaNode(value, true);
}
/**
* The recursive worker. `allowWrap` says "an object HERE may be a bare property
* map", and it is set at exactly two places: the value this function was called
* with (a `parameters` value handed in directly), and the value of any
* `parameters` key met on the way down. It is NOT set for a `properties`
* container — that object is also a map of name → schema, so guessing by shape
* alone would rewrap every valid schema's properties and produce
* `{ type: 'object', properties: { properties: … } }`.
*/
function normalizeSchemaNode(value, allowWrap) {
	if (Array.isArray(value)) {
		let changed = false;
		const items = value.map((item) => {
			const next = normalizeSchemaNode(item, false);
			if (next !== item) changed = true;
			return next;
		});
		return changed ? items : value;
	}
	if (typeof value !== "object" || value === null) return value;
	const source = value;
	const result = {};
	for (const [key, entry] of Object.entries(source)) {
		if (key === "required" && typeof entry === "boolean") continue;
		result[key] = normalizeSchemaNode(entry, key === "parameters");
	}
	const properties = source["properties"];
	if (typeof properties === "object" && properties !== null && !Array.isArray(properties)) {
		const promoted = [];
		if (Array.isArray(source["required"])) {
			for (const name of source["required"]) if (typeof name === "string" && !promoted.includes(name)) promoted.push(name);
		}
		for (const [name, property] of Object.entries(properties)) if (typeof property === "object" && property !== null && property["required"] === true && !promoted.includes(name)) promoted.push(name);
		if (promoted.length > 0) result["required"] = promoted;
	} else if (allowWrap && looksLikePropertyMap(source)) {
		const declared = {};
		const promoted = [];
		for (const [name, entry] of Object.entries(result)) {
			declared[name] = compileDslLeaf(entry);
			if (source[name]["required"] === true) promoted.push(name);
		}
		return {
			type: "object",
			properties: declared,
			...promoted.length > 0 ? { required: promoted } : {}
		};
	}
	return JSON.stringify(result) === JSON.stringify(value) ? value : result;
}
function regionOfCredential(credential) { return credential?.edition === "sg" ? "sg" : "cn"; }

//#region src/agent-v3.ts
/**
* Trae CN agent-v3 transport.
*
* The installed plugin's SOLO chat path posts to the lightweight
* `llm_utils_chat` helper. On some CN accounts that helper answers `4011`
* (soft_rate) while the official client's main conversation still works; the
* official client uses `POST /api/agent/v3/create_agent_task` for that
* conversation. This module carries the validated agent-v3 wire:
*
*  - AES-256-GCM request-body encryption (`x-request-pin` / `x-requested-at`);
*  - OpenAI messages/tools -> agent-v3 `user_input` / `mcp_tool_list`;
*  - agent-v3 SSE (`thought`, `tool_call`, `token_usage`, `turn_completion`)
*    back to the older `output` / `token_usage` / `done` / `error` SSE that
*    TraeSoloBridge already consumes.
*
* Current-turn images use the official IDE resource upload pipeline; historical
* images stay text-only so older turns are not re-uploaded.
* The historical-image placeholder is the same one the reference transport
* uses: earlier turns are text-only.
*
* Wire details come from the public trae2api-hub issue #35 and its MIT-licensed
* Python protocol implementation
* (https://github.com/shuishuipingan/trae2api-hub). This module is a TypeScript
* adaptation; the upstream copyright and MIT notice are reproduced in
* THIRD_PARTY_NOTICES.md.
*/
// Trae CN 官方 API 网关（不是第三方代理）：
//   - 官方客户端 product.json 的 bootConfig 里，Trae CN 的 agent/remote/ckg/cue/hub 均指向
//     https://trae-api-cn.mchost.guru（DNS 为 bytedns3.com，字节跳动 CDN）。
//   - agent-v3 的 create_agent_task 使用同一官方网关的 api5-normal 节点；api.trae.cn 实测
//     对 /api/ide/... 与 /api/agent/v3/... 返回 404，只承载 OAuth/账号/用量接口。
// 允许本地环境变量覆盖，便于官方网关轮换；默认保持官方网关。
const TRAE_AGENT_V3_ORIGIN = (process.env.TRAE_CN_AGENT_V3_ORIGIN || "https://api5-normal.mchost.guru").replace(/\/+$/, "");
const TRAE_AGENT_V3_UPLOAD_URL_PATH = "/api/ide/v1/get_resource_upload_url";
const TRAE_AGENT_V3_UPLOAD_COMMIT_PATH = "/api/ide/v1/commit_resource_upload_result";
/**
* Protocol constant published in the agent-v3 reference implementation, not a
* user credential. Keep an environment override because the official client
* rotates this value with its harness configuration; a bad override must fail
* loudly instead of silently sending an unreadable request body.
*/
const TRAE_AGENT_V3_DEFAULT_BASE_KEY_HEX = "6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955";
const TRAE_AGENT_V3_FALLBACK_VERSION = "3.4.38";
const HISTORICAL_IMAGE_PLACEHOLDER = "[历史图片（早前轮次已发过，本轮未重新附上）]";
const AVAILABLE_TERMINAL_TEXT = "<available_terminal>\nNo available terminals. Running command will automatically create a new terminal.\n</available_terminal>";
/** Trae CN 2026-12-26 rejects short available_tool_list values with 4011. */
const AGENT_V3_AVAILABLE_TOOL_SLOTS = 16;
const SYSTEM_ROLES = /* @__PURE__ */ new Set(["system", "developer"]);
const TEXT_PART_TYPES = /* @__PURE__ */ new Set([
	"text",
	"input_text",
	"output_text"
]);
const IMAGE_PART_TYPES = /* @__PURE__ */ new Set([
	"image_url",
	"image",
	"input_image"
]);
var AgentV3ImageError = class extends Error {
	status;
	kind;
	name = "AgentV3ImageError";
	constructor(message, status = 502, kind) {
		super(message);
		this.status = status;
		this.kind = kind;
	}
};
const agentV3ImageCache = /* @__PURE__ */ new Map();
const AGENT_V3_IMAGE_CACHE_MAX = 2048;
const AGENT_V3_IMAGE_MAX_BYTES = 8388608;
const AGENT_V3_IMAGES_MAX_BYTES = 20971520;
const IMAGE_MIME_EXT = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp",
	"image/gif": "gif"
};
function agentV3BaseKey() {
	const raw = process.env["TRAE_AGENT_V3_BASE_KEY"] ?? process.env["TRAE_BASE_KEY"] ?? TRAE_AGENT_V3_DEFAULT_BASE_KEY_HEX;
	if (!/^[a-f0-9]{64}$/i.test(raw.trim())) throw new Error("TRAE_AGENT_V3_BASE_KEY must be a 32-byte hex key");
	return Buffer.from(raw.trim(), "hex");
}
function asRecord$1(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
}
function asString(value) {
	return typeof value === "string" ? value : "";
}
function textValue(value) {
	if (Array.isArray(value)) return value.map((part) => {
		if (typeof part === "string") return part;
		const record = asRecord$1(part);
		return record === void 0 ? "" : asString(record["text"]);
	}).join("");
	return typeof value === "string" ? value : "";
}
function readWindowsRegistryValue(key, name) {
	try {
		return execFileSync("reg", [
			"query",
			key,
			"/v",
			name
		], {
			encoding: "utf8",
			windowsHide: true
		}).split(/\r?\n/).find((entry) => entry.includes("REG_SZ"))?.split("REG_SZ")[1]?.trim() || void 0;
	} catch {
		return;
	}
}
let cachedDeviceBrand;
function deviceBrandOf(identity) {
	if (identity.deviceBrand !== void 0) return identity.deviceBrand;
	if (cachedDeviceBrand !== void 0) return cachedDeviceBrand;
	if (process.platform !== "win32") return cachedDeviceBrand = "All Series";
	cachedDeviceBrand = [readWindowsRegistryValue("HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS", "SystemManufacturer"), readWindowsRegistryValue("HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS", "SystemProductName")].filter(Boolean).join(" ") || "All Series";
	return cachedDeviceBrand;
}
function deviceCpuOf(identity) {
	const model = cpus()[0]?.model ?? "";
	if (/intel/i.test(model)) return "Intel";
	if (/amd/i.test(model)) return "AMD";
	return identity.deviceCpu || "Intel";
}
let cachedOsVersion;
function osVersionOf(identity) {
	if (identity.platform !== "win32") return identity.osVersion ?? (identity.platform === "darwin" ? "macOS" : "Linux");
	if (cachedOsVersion !== void 0) return cachedOsVersion;
	cachedOsVersion = readWindowsRegistryValue("HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion", "ProductName") ?? identity.osVersion ?? "Windows 11 Pro";
	return cachedOsVersion;
}
function contentPartsOf(content) {
	if (content === null || content === void 0) return [];
	if (typeof content === "string") return [{
		type: "text",
		text: content
	}];
	if (Array.isArray(content)) return content;
	if (typeof content === "object") return [content];
	return [{
		type: "text",
		text: String(content)
	}];
}
function textOfPart(part) {
	if (typeof part === "string") return part;
	const record = asRecord$1(part);
	if (record === void 0) return "";
	const type = asString(record["type"]).toLowerCase();
	if (TEXT_PART_TYPES.has(type)) {
		const value = record["text"] ?? record["content"];
		return value === null || value === void 0 ? "" : String(value);
	}
	if (type === "" && "text" in record) return asString(record["text"]);
	return "";
}
function imageUrlOfPart(part) {
	const record = asRecord$1(part);
	if (record === void 0) return void 0;
	const image = record["image_url"];
	if (typeof image === "string") return image;
	const imageRecord = asRecord$1(image);
	if (imageRecord !== void 0 && typeof imageRecord["url"] === "string") return imageRecord["url"];
	const type = asString(record["type"]).toLowerCase();
	if (IMAGE_PART_TYPES.has(type) || "image_url" in record) for (const key of [
		"url",
		"image",
		"data"
	]) {
		const value = record[key];
		if (typeof value === "string" && value !== "") return value;
		const nested = asRecord$1(value);
		if (nested !== void 0 && typeof nested["url"] === "string") return nested["url"];
	}
}
function imageSourceOf(url) {
	const data = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/iu.exec(url);
	if (data !== null) {
		const mime = data[1].toLowerCase();
		if (data[2].length > Math.ceil(AGENT_V3_IMAGE_MAX_BYTES / 3) * 4) throw new AgentV3ImageError("image exceeds the 8 MiB per-image limit", 413);
		const bytes = Buffer.from(data[2], "base64");
		if (bytes.length === 0) throw new AgentV3ImageError("image data is empty", 400);
		if (bytes.length > AGENT_V3_IMAGE_MAX_BYTES) throw new AgentV3ImageError("image exceeds the 8 MiB per-image limit", 413);
		if (sniffImageMime(bytes) !== mime) throw new AgentV3ImageError("image MIME type does not match its bytes", 400);
		return {
			bytes,
			mime
		};
	}
	throw new AgentV3ImageError("unsupported image reference; expected a base64 data URL", 400);
}
function sniffImageMime(bytes) {
	if (bytes.length >= 8 && bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71) return "image/png";
	if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
	if (bytes.length >= 12 && Buffer.from(bytes.subarray(8, 12)).toString("ascii") === "WEBP") return "image/webp";
	if (bytes.length >= 6 && Buffer.from(bytes.subarray(0, 6)).toString("ascii") === "GIF8") return "image/gif";
}
/** Only the trailing consecutive user-message segment belongs to this turn. */
function currentTurnImages(messages) {
	let turnStart = messages.length;
	const last = asRecord$1(messages[messages.length - 1]);
	if (last !== void 0 && asString(last["role"]).trim().toLowerCase() === "user") {
		turnStart = messages.length - 1;
		while (turnStart > 0) {
			const previous = asRecord$1(messages[turnStart - 1]);
			if (previous !== void 0 && asString(previous["role"]).trim().toLowerCase() === "user") turnStart -= 1;
			else break;
		}
	}
	const images = [];
	let totalBytes = 0;
	for (let index = turnStart; index < messages.length; index += 1) {
		const message = asRecord$1(messages[index]);
		if (message === void 0 || asString(message["role"]).trim().toLowerCase() !== "user") continue;
		for (const part of contentPartsOf(message["content"])) {
			const url = imageUrlOfPart(part);
			if (url !== void 0) {
				const image = imageSourceOf(url);
				totalBytes += image.bytes?.length ?? 0;
				if (totalBytes > AGENT_V3_IMAGES_MAX_BYTES) throw new AgentV3ImageError("images exceed the 20 MiB request limit", 413);
				images.push(image);
			}
		}
	}
	return images;
}
function crc32Hex(bytes) {
	let crc = 4294967295;
	for (const byte of bytes) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit += 1) crc = crc >>> 1 ^ (crc & 1 ? 3988292384 : 0);
	}
	return ((crc ^ 4294967295) >>> 0).toString(16).padStart(8, "0");
}
function imageHttpError(prefix, status, detail) {
	if (status === 401) return new AgentV3ImageError(`${prefix}: HTTP ${status} ${detail}`, 401, "authentication");
	if (status === 403) return new AgentV3ImageError(`${prefix}: HTTP ${status} ${detail}`, 403, "client");
	if (status === 429) return new AgentV3ImageError(`${prefix}: HTTP ${status} ${detail}`, 429, "soft_rate");
	if (status >= 500) return new AgentV3ImageError(`${prefix}: HTTP ${status} ${detail}`, status, "server");
	return new AgentV3ImageError(`${prefix}: HTTP ${status} ${detail}`, 400, "client");
}
function unwrapUploadEnvelope(value) {
	let current = value;
	for (const key of [
		"Result",
		"result",
		"data",
		"Data"
	]) {
		const inner = asRecord$1(current)?.[key];
		if (asRecord$1(inner) !== void 0) current = inner;
	}
	return asRecord$1(current) ?? {};
}
function firstUploadHost(value) {
	if (typeof value === "string") return value.trim();
	if (Array.isArray(value)) for (const entry of value) {
		const host = firstUploadHost(entry);
		if (host !== "") return host;
	}
	const record = asRecord$1(value);
	if (record !== void 0) for (const key of [
		"host",
		"url",
		"upload_host",
		"domain"
	]) {
		const host = asString(record[key]).trim();
		if (host !== "") return host;
	}
	return "";
}
function overrideResourceId(value) {
	const record = asRecord$1(value);
	if (record !== void 0) {
		for (const key of ["override_resource_id", "overrideResourceId"]) {
			const id = asString(record[key]).trim();
			if (id !== "") return id;
		}
		for (const entry of Object.values(record)) {
			const id = overrideResourceId(entry);
			if (id !== "") return id;
		}
	} else if (Array.isArray(value)) for (const entry of value) {
		const id = overrideResourceId(entry);
		if (id !== "") return id;
	}
	return "";
}
const TRAE_UPLOAD_HOST_SUFFIXES = [
  "mchost.guru", "trae.cn", "trae.com.cn", "trae.ai", "traeapi.us",
  "bytedance.net", "bytedance.com", "byted.org", "byteintl.net", "tiktok-row.net",
  "byteimg.com", "bytedanceapi.com", "volces.com", "volcengine.com", "volcengineapi.com",
  "zijieapi.com", "mcdemo.show",
];
function isOfficialTraeUploadHost(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/\.$/, "");
  return host !== "" && TRAE_UPLOAD_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith("." + suffix));
}
function ensureOfficialUploadUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new AgentV3ImageError("invalid image upload URL", 502);
  }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443") || !isOfficialTraeUploadHost(url.hostname)) {
    throw new AgentV3ImageError("image upload host is not an official Trae/ByteDance domain: " + (url.hostname || "unknown"), 502);
  }
  return url.toString();
}
async function uploadAgentV3Image(client, credential, identity, image, signal) {
	const bytes = image.bytes;
	const mime = image.mime;
	if (bytes === void 0 || bytes.length === 0) throw new AgentV3ImageError("image data is empty", 400);
	if (IMAGE_MIME_EXT[mime] === void 0) throw new AgentV3ImageError(`unsupported image MIME type: ${mime}`, 400);
	const digest = createHash("sha256").update(bytes).digest("hex");
	const cacheKey = `${traeAccountId(credential)}\0${digest}`;
	const cached = agentV3ImageCache.get(cacheKey);
	if (cached !== void 0) {
		agentV3ImageCache.delete(cacheKey);
		agentV3ImageCache.set(cacheKey, cached);
		return cached;
	}
	const headers = {
		...buildTraeHeaders(credential, identity, {
			route: "solo",
			profile: "model-detail"
		}),
		Accept: "application/json"
	};
	const filename = `${randomUUID()}.${IMAGE_MIME_EXT[mime]}`;
	const metaResponse = await client.fetchImpl(traeEndpoint(TRAE_AGENT_V3_ORIGIN, TRAE_AGENT_V3_UPLOAD_URL_PATH), {
		method: "POST",
		headers,
		body: JSON.stringify({
			targets: [filename],
			biz_type: "image"
		}),
		redirect: "error",
		signal: signal ?? AbortSignal.timeout(6e4)
	});
	if (!metaResponse.ok) throw imageHttpError("image upload URL request failed", metaResponse.status, (await metaResponse.text()).slice(0, 300));
	const info = unwrapUploadEnvelope(await metaResponse.json());
	const store = asRecord$1((Array.isArray(info["store_infos"]) ? info["store_infos"] : [])[0]) ?? {};
	const storeUri = asString(store["store_uri"] ?? store["storeUri"]).trim();
	const auth = asString(store["auth"] ?? store["Authorization"]).trim();
	const sessionKey = asString(info["session_key"] ?? info["sessionKey"]).trim();
	const override = asString(store["override_resource_id"] ?? store["overrideResourceId"]).trim() || overrideResourceId(info);
	if (storeUri === "") throw new AgentV3ImageError("image upload URL response has no store_uri");
	let putUrl = storeUri;
	if (/^[a-z][a-z0-9+.-]*:/iu.test(putUrl) || putUrl.startsWith("//")) {
		putUrl = ensureOfficialUploadUrl(putUrl);
	} else {
		const host = firstUploadHost(info["upload_hosts"] ?? info["uploadHosts"]);
		if (host === "") throw new AgentV3ImageError("image upload URL response has no upload_hosts");
		putUrl = ensureOfficialUploadUrl(`${(host.includes("://") ? host : `https://${host}`).replace(/\/+$/, "")}/${storeUri.replace(/^\/+/, "")}`);
	}
	const putResponse = await client.fetchImpl(putUrl, {
		method: "PUT",
		headers: {
			Authorization: auth,
			"Content-CRC32": crc32Hex(bytes),
			"Content-Type": mime
		},
		body: Uint8Array.from(bytes).buffer,
		redirect: "error",
		signal: signal ?? AbortSignal.timeout(6e4)
	});
	if (!putResponse.ok) throw imageHttpError("image upload failed", putResponse.status, (await putResponse.text()).slice(0, 300));
	await putResponse.arrayBuffer();
	let imageId = override || storeUri;
	try {
		const commit = await client.fetchImpl(traeEndpoint(TRAE_AGENT_V3_ORIGIN, TRAE_AGENT_V3_UPLOAD_COMMIT_PATH), {
			method: "POST",
			headers,
			body: JSON.stringify({
				oids: [storeUri],
				success_oids: [storeUri],
				session_key: sessionKey,
				biz_type: "image"
			}),
			redirect: "error",
			signal: signal ?? AbortSignal.timeout(6e4)
		});
		if (commit.ok) imageId = overrideResourceId(await commit.json()) || imageId;
	} catch {}
	if (agentV3ImageCache.has(cacheKey)) agentV3ImageCache.delete(cacheKey);
	if (agentV3ImageCache.size >= AGENT_V3_IMAGE_CACHE_MAX) {
		const oldest = agentV3ImageCache.keys().next().value;
		if (oldest !== void 0) agentV3ImageCache.delete(oldest);
	}
	agentV3ImageCache.set(cacheKey, imageId);
	return imageId;
}
/** Render text and image placeholders; current image ids travel separately. */
function renderContent(content, current, context) {
	const pieces = [];
	for (const part of contentPartsOf(content)) {
		if (imageUrlOfPart(part) !== void 0) {
			if (current) {
				context.currentImageIndex += 1;
				pieces.push(`[Image #${context.currentImageIndex}]`);
			} else pieces.push(HISTORICAL_IMAGE_PLACEHOLDER);
			continue;
		}
		const text = textOfPart(part);
		if (text !== "") pieces.push(text);
	}
	return pieces.join("\n").trim();
}
function callNameMapOf(messages) {
	const names = /* @__PURE__ */ new Map();
	for (const raw of messages) {
		const message = asRecord$1(raw);
		if (message === void 0) continue;
		const calls = message["tool_calls"];
		if (!Array.isArray(calls)) continue;
		for (const rawCall of calls) {
			const call = asRecord$1(rawCall);
			const fn = call === void 0 ? void 0 : asRecord$1(call["function"]);
			if (call === void 0 || fn === void 0) continue;
			const id = asString(call["id"]);
			const name = asString(fn["name"]);
			if (id !== "" && name !== "") names.set(id, name);
		}
	}
	return names;
}
/** The pre-agent-v3 flattening, kept for ordinary user turns. */
function flattenMessages(messages, context) {
	let turnStart = messages.length;
	const last = asRecord$1(messages[messages.length - 1]);
	if (last !== void 0 && asString(last["role"]).trim().toLowerCase() === "user") {
		turnStart = messages.length - 1;
		while (turnStart > 0) {
			const previous = asRecord$1(messages[turnStart - 1]);
			if (previous !== void 0 && asString(previous["role"]).trim().toLowerCase() === "user") turnStart -= 1;
			else break;
		}
	}
	const callNames = callNameMapOf(messages);
	const blocks = [];
	const systemTexts = [];
	let sawNonSystem = false;
	for (let index = 0; index < messages.length; index += 1) {
		const message = asRecord$1(messages[index]);
		if (message === void 0) continue;
		const role = asString(message["role"]).trim().toLowerCase();
		if (SYSTEM_ROLES.has(role)) {
			const text = renderContent(message["content"], false, context);
			if (text !== "") systemTexts.push(text);
			continue;
		}
		sawNonSystem = true;
		if (role === "user") blocks.push("User: " + renderContent(message["content"], index >= turnStart, context));
		else if (role === "assistant") {
			const text = renderContent(message["content"], false, context);
			let block = "Assistant: " + text;
			if (text === "" && message["tool_calls"] === void 0 && message["function_call"] === void 0) block = "Assistant:";
			const calls = [];
			if (Array.isArray(message["tool_calls"])) calls.push(...message["tool_calls"]);
			if (message["function_call"] !== void 0) calls.push({
				id: message["tool_call_id"],
				function: message["function_call"]
			});
			for (const rawCall of calls) {
				const call = asRecord$1(rawCall);
				if (call === void 0) continue;
				const fn = asRecord$1(call["function"]) ?? {};
				const name = asString(fn["name"] ?? call["name"]).trim();
				const rawArgs = fn["arguments"] ?? call["arguments"];
				const args = rawArgs === null || rawArgs === void 0 ? "" : typeof rawArgs === "object" ? JSON.stringify(rawArgs) : String(rawArgs);
				const id = asString(call["id"] ?? call["call_id"]);
				block += `\n[Assistant called tool ${name} (call_id=${id}) with arguments: ${args}]`;
			}
			blocks.push(block);
		} else if (role === "tool" || role === "function") {
			const text = renderContent(message["content"], false, context);
			const id = asString(message["tool_call_id"] ?? message["call_id"]);
			const name = asString(message["name"] ?? callNames.get(id)).trim();
			blocks.push(`Tool result (call_id=${id}${name === "" ? "" : `, name=${name}`}):\n${text}`);
		} else blocks.push(`${role || "user"}: ${renderContent(message["content"], false, context)}`);
	}
	if (!sawNonSystem || blocks.length === 0) throw new Error("messages must contain a non-system message");
	return {
		prompt: blocks.join("\n\n"),
		systemPrompt: systemTexts.join("\n\n")
	};
}
/**
* After a tool result the model must continue from that result instead of
* calling the same tool again. The official-style transcript plus this
* instruction is what made `deepseek-v4.1-flash` stop replaying the call.
*/
function flattenMessagesForAgentV3(messages) {
	const context = { currentImageIndex: 0 };
	const systemTexts = [];
	const turns = [];
	for (const raw of messages) {
		const message = asRecord$1(raw);
		if (message === void 0) continue;
		const role = asString(message["role"]).trim().toLowerCase();
		if (SYSTEM_ROLES.has(role)) {
			const text = renderContent(message["content"], false, context);
			if (text !== "") systemTexts.push(text);
		} else turns.push(message);
	}
	if (turns.length === 0) throw new Error("messages must contain a non-system message");
	const roleOf = (message) => asString(message["role"] ?? "user").trim().toLowerCase();
	const last = turns[turns.length - 1];
	if (roleOf(last) === "user") return flattenMessages(messages, context);
	const formatted = [];
	for (const message of turns) {
		const role = roleOf(message);
		const text = renderContent(message["content"], false, context);
		if (role === "assistant") {
			const parts = [];
			if (text !== "") parts.push("Assistant: " + text);
			const calls = [];
			if (Array.isArray(message["tool_calls"])) calls.push(...message["tool_calls"]);
			if (message["function_call"] !== void 0) calls.push({
				id: message["tool_call_id"],
				function: message["function_call"]
			});
			for (const rawCall of calls) {
				const call = asRecord$1(rawCall);
				if (call === void 0) continue;
				const fn = asRecord$1(call["function"]) ?? {};
				const name = asString(fn["name"] ?? call["name"] ?? "tool");
				const rawArgs = fn["arguments"] ?? call["arguments"];
				const args = rawArgs === null || rawArgs === void 0 ? "{}" : typeof rawArgs === "object" ? JSON.stringify(rawArgs) : String(rawArgs);
				const id = asString(call["id"] ?? call["call_id"]);
				parts.push(`Assistant [tool_call ${name}(${id})]: ${args}`);
			}
			if (parts.length === 0) parts.push("Assistant:");
			formatted.push(parts.join("\n\n"));
		} else if (role === "tool" || role === "function") {
			const id = asString(message["tool_call_id"] ?? message["call_id"]);
			formatted.push(`Tool(${id}): ${text}`);
		} else if (role === "user") formatted.push("User: " + text);
		else formatted.push(`${role || "user"}: ${text}`);
	}
	return {
		prompt: "## Conversation Transcript\n\n" + formatted.filter((part) => part.length > 0).join("\n\n") + "\n\nContinue directly from the latest tool outputs above. Do NOT re-read files already shown in the transcript unless they changed.",
		systemPrompt: systemTexts.join("\n\n")
	};
}
/** Convert OpenAI tools into agent-v3's MCP tool declaration. */
function toolSpecsOf(payload) {
	const empty = () => ({
		servers: [],
		names: {},
		allowed: /* @__PURE__ */ new Set(),
		available: []
	});
	const tools = payload["tools"];
	const choice = payload["tool_choice"];
	let choiceName;
	if (typeof choice === "string") {
		const lower = choice.trim().toLowerCase();
		if (lower === "none") return empty();
		if (![
			"",
			"auto",
			"required",
			"any"
		].includes(lower)) choiceName = choice.trim();
	} else if (choice !== null && typeof choice === "object" && !Array.isArray(choice)) {
		const choiceRecord = choice;
		const fn = asRecord$1(choiceRecord["function"]) ?? choiceRecord;
		if (typeof fn["name"] === "string" && fn["name"].trim() !== "") choiceName = fn["name"].trim();
	}
	const specs = [];
	const names = [];
	const seen = /* @__PURE__ */ new Set();
	if (Array.isArray(tools)) for (const rawTool of tools) {
		const tool = asRecord$1(rawTool);
		if (tool === void 0) continue;
		const fn = asRecord$1(tool["function"]) ?? tool;
		const name = asString(fn["name"]).trim();
		if (name === "" || seen.has(name) || choiceName !== void 0 && name !== choiceName) continue;
		const description = asString(fn["description"]);
		const rawParameters = fn["parameters"];
		let parameters = {
			type: "object",
			properties: {}
		};
		let schema = JSON.stringify(parameters);
		if (typeof rawParameters === "string") try {
			const parsed = JSON.parse(rawParameters);
			schema = JSON.stringify(normalizeTraeToolSchema(parsed));
		} catch {}
		else {
			const record = asRecord$1(rawParameters);
			if (record !== void 0) {
				parameters = record;
				schema = JSON.stringify(normalizeTraeToolSchema(parameters));
			}
		}
		specs.push({
			name,
			label: name,
			full_label: "client_" + name,
			description,
			input_schema: schema
		});
		names.push(name);
		seen.add(name);
	}
	if (specs.length === 0) return empty();
	return {
		servers: [{
			server_name: "client",
			server_label: "client",
			defer_loading: false,
			defer_loading_server_name: "client",
			tools: specs
		}],
		names: { client: names },
		allowed: new Set(names),
		available: names.map((name) => `client_${name}`)
	};
}
function availableToolListForUpstream(available) {
	const names = [...new Set(available.map((name) => name.trim()).filter((name) => name !== ""))];
	const length = Math.max(AGENT_V3_AVAILABLE_TOOL_SLOTS, names.length);
	return Array.from({ length }, (_, index) => names[index] ?? `__trae_client_tool_slot_${index}`);
}
function firstUserBasis(messages, scope) {
	let first = "";
	for (const raw of messages) {
		const message = asRecord$1(raw);
		if (message === void 0) continue;
		if (asString(message["role"]).trim().toLowerCase() !== "user") continue;
		const content = message["content"];
		if (typeof content === "string" && content.trim() !== "") {
			first = content.trim();
			break;
		}
		if (Array.isArray(content)) {
			const parts = [];
			for (const part of content) {
				if (typeof part === "string") {
					parts.push(part);
					continue;
				}
				const text = textOfPart(part);
				if (text !== "") {
					parts.push(text);
					continue;
				}
				const url = imageUrlOfPart(part);
				if (url !== void 0) parts.push(`[image:${createHash("sha256").update(url).digest("hex").slice(0, 16)}]`);
			}
			first = parts.join("\n").trim();
			if (first !== "") break;
		} else if (content !== null && typeof content === "object") {
			first = (textOfPart(content) || asString(asRecord$1(content)?.["content"])).trim();
			if (first !== "") break;
		}
	}
	if (first === "") {
		const head = messages.length > 0 ? messages.slice(0, 1) : messages;
		first = JSON.stringify(head);
	}
	return `agent-v3-first|${scope}|${first}`;
}
function deriveConversationId(messages, scope) {
	const basis = firstUserBasis(messages, scope);
	const raw = Buffer.from(createHash("sha256").update(basis, "utf8").digest().subarray(0, 16));
	raw[6] = (raw[6] ?? 0) & 15 | 64;
	raw[8] = (raw[8] ?? 0) & 63 | 128;
	const hex = raw.toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
function renderVariables(uid, deviceId, modelKey, prompt, systemPrompt, identity) {
	const now = /* @__PURE__ */ new Date();
	const date = new Intl.DateTimeFormat("en-CA", {
		timeZone: "Asia/Shanghai",
		year: "numeric",
		month: "2-digit",
		day: "2-digit"
	}).format(now);
	const weekday = new Intl.DateTimeFormat("en-US", {
		timeZone: "Asia/Shanghai",
		weekday: "long"
	}).format(now);
	const platform = identity.platform;
	const systemType = platform === "win32" ? "Windows" : platform === "darwin" ? "macOS" : "Linux";
	const osVersion = osVersionOf(identity);
	const shell = platform === "win32" ? "powershell7+" : platform === "darwin" ? "zsh" : "bash";
	return {
		agent_name: "Agent",
		agent_type: "solo_agent",
		is_solo_mode: true,
		is_in_chat_mode: false,
		is_in_plan_v2: true,
		finish_tool_name: "finish",
		response_can_be_text: true,
		native_function_call: true,
		is_auto_mode: false,
		powered_by: modelKey,
		date,
		current_time: date.replace(/-/g, "") + " 00:00:00, " + weekday,
		user_timezone: "Asia/Shanghai",
		workspace_folder: "",
		workspace_folders: "",
		workspace_rule: "",
		global_rule: "",
		left_turns: null,
		enable_multi_agent_reader: false,
		sub_agents: null,
		parent_agent_instruction: null,
		user_auto_run_prompt: null,
		custom_agent_prompt: systemPrompt || null,
		system_type: systemType,
		locale: "zh-cn",
		language_settings: "zh-cn",
		environment_context: "",
		os_version: osVersion,
		available_commands: null,
		actived_environments: "",
		supported_environments: "",
		init_env_enabled: "true",
		has_terminal_info: true,
		max_terminals_count: 5,
		available_terminals_count: 0,
		available_terminals: AVAILABLE_TERMINAL_TEXT,
		terminal_shell_type: shell,
		memory_info: null,
		project_chat_memory_folder: "",
		chat_memory_folder: "",
		project_id_for_chat_memory: "",
		enable_chat_memory_with_history: false,
		enable_todo_list: true,
		empty_todo_list: true,
		current_filename: "",
		brand: "Trae",
		hash_workspace: false,
		hash_code: 0,
		hash_file: 0,
		hash_folder: 0,
		is_command: false,
		identifier: "",
		is_inline_chat: false,
		badge_clickable: true,
		workspace_path: "",
		file_path: null,
		is_workspace_folder_changed: false,
		is_worktree: false,
		home_dir: "",
		unique_user_id: deviceId || uid,
		workspace_id: "",
		user_data_dir: "",
		skills_dir: null,
		vm_session_base_dir: null,
		work_dir: null,
		upload_dir: null,
		design_libraries_dir: null,
		enable_terminal_tool: null,
		enable_plan_mode: null,
		language: "",
		raw_input: prompt,
		input: prompt,
		user_input: prompt,
		doc_type: "",
		sandbox_mode_enabled: "true",
		sandbox_filesystem_config: "",
		sandbox_network_config: null,
		ralph_loop_context: null,
		is_scheduled_task: null
	};
}
/**
* Build the create_agent_task body for one OpenAI chat turn. The 5th argument
* is optional so tests can construct a body without parsing the tools twice.
*/
function buildAgentV3TaskBody(payload, modelKey, credential, identity, toolInfo = toolSpecsOf(payload), imageIds = []) {
	const messages = payload["messages"];
	if (!Array.isArray(messages) || messages.length === 0) throw new Error("messages must be a non-empty array");
	const { prompt, systemPrompt } = flattenMessagesForAgentV3(messages);
	const uid = String(credential.userId ?? "");
	const deviceId = String(identity.deviceId ?? "");
	if (uid === "") throw new Error("Trae credential has no userId");
	if (deviceId === "") throw new Error("Trae identity has no deviceId");
	const query = JSON.stringify([{
		type: "text",
		data: { content: prompt }
	}, ...imageIds.map((imageId) => ({
		type: "image",
		data: { image_id: imageId }
	}))]);
	const variables = renderVariables(uid, deviceId, modelKey, prompt, systemPrompt, identity);
	const rawRules = systemPrompt === "" ? [] : [{
		file_path: "SYSTEM_INSTRUCTIONS.md",
		content: systemPrompt,
		rule_type: "always_apply"
	}];
	const body = {
		agent_id: null,
		tunnel_id: null,
		is_custom_model: false,
		provider: "",
		conversation_id: deriveConversationId(messages, uid),
		session_id: randomBytes(12).toString("hex"),
		user_id: uid,
		device_id: deviceId,
		ide_version: identity.appVersion ?? TRAE_AGENT_V3_FALLBACK_VERSION,
		plugin_channel: "stable_cn",
		agent_type: "solo_agent",
		function: "solo_agent",
		config_name: modelKey,
		model_name: modelKey,
		config_source: 1,
		agent_version: "v3",
		mode_type: 2,
		is_solo_mode: true,
		session_type: "side_chat",
		permission_profile_id: "auto_approval",
		extra: {
			auth_token: credential.accessToken,
			user_scope: "marscode"
		},
		query,
		user_input: {
			id: randomBytes(12).toString("hex"),
			messages: [{
				type: "text",
				text_content: prompt
			}, ...imageIds.map((imageId) => ({
				type: "image",
				image_id: imageId
			}))],
			query
		},
		history_id_list: [],
		missing_history: null,
		available_tool_list: availableToolListForUpstream(toolInfo.available),
		mcp_tool_list: toolInfo.servers,
		mcp_tool_name: toolInfo.names,
		render_context: {
			variables: JSON.stringify(variables),
			references: {}
		},
		request_seq: 1,
		queue_id: null,
		custom_agent_list: [],
		custom_subagent_info: {},
		extra_config: {
			disable_parallel_agent: true,
			enable_todo_list: true,
			enable_core_memory: false,
			enable_ask_user_question_tool_user_config: true,
			enable_init_command_user_config: false,
			enable_chat_memory_user_config: false,
			enable_cloud_memory_client_config: false,
			disable_exit_plan_mode_tool: true,
			visible_session_ids: null,
			hooks_configured: false
		},
		skill_list: [],
		skill_list_changed: false,
		access_type: 0,
		is_remote_req: false,
		mcp_folder_base_path: "",
		enable_decouple_model_extra_config: true,
		history_message_limit: 600,
		raw_rules: rawRules
	};
	if (typeof payload["reasoning_effort"] === "string" && payload["reasoning_effort"] !== "") body["reasoning_effort_level"] = payload["reasoning_effort"];
	return body;
}
function encryptAgentV3Body(plaintext) {
	const salt = randomBytes(8);
	const nonce = randomBytes(12);
	const requestedAt = String(Math.floor(Date.now() / 1e3));
	const key = agentV3BaseKey();
	for (let index = 0; index < 8; index += 1) key[index] = (key[index] ?? 0) ^ (salt[index] ?? 0);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(Buffer.from(requestedAt, "utf8"));
	const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
	return {
		body: Buffer.concat([
			nonce,
			ciphertext,
			cipher.getAuthTag()
		]).toString("base64"),
		pin: salt.toString("hex"),
		requestedAt
	};
}
function buildAgentV3Headers(credential, identity, pin, requestedAt, nowMs = Date.now()) {
	const requestId = randomUUID();
	const traceId = requestId.replaceAll("-", "").slice(0, 32);
	const version = identity.appVersion ?? TRAE_AGENT_V3_FALLBACK_VERSION;
	return {
		...buildTraeHeaders(credential, identity, {
			route: "solo",
			requestId
		}),
		"Accept": "text/event-stream",
		"User-Agent": "TraeClient/TTNet",
		"x-plugin-channel": "stable_cn",
		"Package-Type": "stable_cn",
		"x-device-cpu": deviceCpuOf(identity),
		"x-device-brand": encodeURIComponent(deviceBrandOf(identity)),
		"x-os-version": encodeURIComponent(osVersionOf(identity)),
		"x-app-version": version,
		"x-ide-version": version,
		"App-Version": version,
		"X-User-Region": "CN",
		"X-Harness": "1",
		"X-Bridge-Transport": "aha",
		"X-Agent-Host-Type": "0",
		"X-Lgw-Req-Sdk-Type": "3",
		"Traceparent": `00-${traceId}-${traceId.slice(0, 16)}-01`,
		"X-Request-Pin": pin,
		"X-Requested-At": requestedAt,
		"X-Requested-At-Ms": String(nowMs)
	};
}
function classifyAgentV3Failure(status, body) {
	let code;
	try {
		code = JSON.parse(body)["code"];
	} catch {}
	if (code === 1001 || code === "1001") return {
		status: 401,
		kind: "authentication"
	};
	if (status === 403 && (code === 4011 || code === "4011" || /access_rejected/i.test(body))) return {
		status: 429,
		kind: "soft_rate"
	};
	if (status === 401) return {
		status,
		kind: "authentication"
	};
	if (status === 403) return {
		status,
		kind: "client"
	};
	if (status === 402) return {
		status,
		kind: "hard_credit"
	};
	if (status === 429) return {
		status,
		kind: "soft_rate"
	};
	if (status === 404) return {
		status,
		kind: "not_found"
	};
	if (status >= 500) return {
		status,
		kind: "server"
	};
	return {
		status,
		kind: "client"
	};
}
function mergeToolArguments(fragments) {
	const acc = /* @__PURE__ */ new Map();
	const order = [];
	for (const fragment of fragments) {
		let object = fragment;
		if (typeof fragment === "string") try {
			object = JSON.parse(fragment);
		} catch {
			continue;
		}
		const record = asRecord$1(object);
		if (record === void 0) continue;
		for (const [key, value] of Object.entries(record)) {
			if (!acc.has(key)) {
				acc.set(key, {
					string: "",
					raw: null,
					isString: false
				});
				order.push(key);
			}
			const slot = acc.get(key);
			if (typeof value === "string") {
				if (value === "") continue;
				slot.isString = true;
				if (slot.string !== "" && value.startsWith(slot.string)) slot.string = value;
				else slot.string += value;
			} else slot.raw = value;
		}
	}
	if (order.length === 0) {
		for (let index = fragments.length - 1; index >= 0; index -= 1) try {
			const fragment = fragments[index];
			const record = asRecord$1(typeof fragment === "string" ? JSON.parse(fragment) : fragment);
			if (record !== void 0) return record;
		} catch {}
		return {};
	}
	const result = {};
	for (const key of order) {
		const slot = acc.get(key);
		result[key] = slot.isString ? slot.string : slot.raw;
	}
	return result;
}
function unwrapToolCall(toolName, args, allowedNames) {
	let name = toolName.trim();
	if (name.startsWith("__trae_client_tool_slot_")) return {
		name: "",
		args
	};
	if (!allowedNames.has(name) && name.startsWith("client_") && allowedNames.has(name.slice(7))) name = name.slice(7);
	if (name === "run_mcp") {
		const innerRaw = args["tool_name"] ?? args["name"];
		if (typeof innerRaw === "string" && innerRaw.trim() !== "") {
			let innerName = innerRaw.trim();
			if (!allowedNames.has(innerName) && innerName.startsWith("client_") && allowedNames.has(innerName.slice(7))) innerName = innerName.slice(7);
			let innerArgs = args["args"] ?? args["arguments"];
			if (typeof innerArgs === "string") try {
				innerArgs = JSON.parse(innerArgs);
			} catch {
				innerArgs = { arguments: innerArgs };
			}
			const innerRecord = asRecord$1(innerArgs) ?? {};
			return allowedNames.has(innerName) ? {
				name: innerName,
				args: innerRecord
			} : {
				name: "",
				args: innerRecord
			};
		}
	}
	return allowedNames.has(name) ? {
		name,
		args
	} : {
		name: "",
		args
	};
}
function mergeUsage(target, data) {
	const input = asRecord$1(data);
	if (input === void 0) return;
	const source = asRecord$1(input["usage"]) ?? input;
	for (const key of [
		"prompt_tokens",
		"completion_tokens",
		"total_tokens",
		"reasoning_tokens",
		"cache_creation_input_tokens",
		"cache_read_input_tokens",
		"cached_tokens",
		"prompt_cache_hit_tokens",
		"prompt_cache_miss_tokens"
	]) {
		const value = source[key];
		if (typeof value === "number" && Number.isFinite(value) && value >= 0) target[key] = value;
		else if (typeof value === "string" && /^\d+$/.test(value)) target[key] = Number(value);
	}
	if (target["prompt_tokens"] === void 0 && typeof source["input_tokens"] === "number") target["prompt_tokens"] = Math.max(0, source["input_tokens"]);
	if (target["completion_tokens"] === void 0 && typeof source["output_tokens"] === "number") target["completion_tokens"] = Math.max(0, source["output_tokens"]);
	for (const key of [
		"credits",
		"credit",
		"original_credits"
	]) if (source[key] !== void 0) target[key] = source[key];
	if (source["billable"] !== void 0) target["billable"] = Boolean(source["billable"]);
	for (const key of ["prompt_tokens_details", "completion_tokens_details"]) {
		const details = asRecord$1(source[key]);
		if (details !== void 0) target[key] = {
			...asRecord$1(target[key]) ?? {},
			...details
		};
	}
	if (target["total_tokens"] === void 0) target["total_tokens"] = (Number(target["prompt_tokens"]) || 0) + (Number(target["completion_tokens"]) || 0);
}
function mapFinishReason(reason) {
	const value = asString(reason).trim().toLowerCase();
	if (value === "end_turn") return "stop";
	if (value === "tool_use") return "tool_calls";
	if (value === "max_tokens") return "length";
	if ([
		"stop",
		"length",
		"tool_calls",
		"content_filter",
		"network_error"
	].includes(value)) return value;
	return "stop";
}
function createSseParser(onEvent) {
	let buffer = "";
	let eventName = "";
	let dataLines = [];
	let sawSseField = false;
	const dispatch = () => {
		if (dataLines.length === 0) {
			eventName = "";
			return;
		}
		const data = dataLines.join("\n");
		const name = eventName;
		eventName = "";
		dataLines = [];
		onEvent(name, data);
	};
	const push = (text) => {
		buffer += text;
		for (;;) {
			const newline = buffer.indexOf("\n");
			if (newline === -1) break;
			let line = buffer.slice(0, newline);
			buffer = buffer.slice(newline + 1);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			if (line === "") {
				dispatch();
				continue;
			}
			if (line.startsWith(":")) continue;
			const colon = line.indexOf(":");
			const field = colon === -1 ? line : line.slice(0, colon);
			let value = colon === -1 ? "" : line.slice(colon + 1);
			if (value.startsWith(" ")) value = value.slice(1);
			if (field === "event") {
				eventName = value;
				sawSseField = true;
			} else if (field === "data") {
				dataLines.push(value);
				sawSseField = true;
			} else if (field === "id" || field === "retry") {} else if (!sawSseField && line.trim().startsWith("{")) dataLines.push(line.trim());
		}
	};
	return {
		push,
		finish() {
			if (buffer !== "") push(buffer + "\n");
			dispatch();
		}
	};
}
/**
* Translate agent-v3 SSE into the older Trae named-event SSE. TraeSoloBridge
* then turns that into the OpenAI-compatible stream DSH consumes.
*/
function translateAgentV3Response(response, allowedNames) {
	const source = response.body;
	if (source === null) return new Response(null, { status: 502 });
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();
	const stream = new ReadableStream({
		async start(controller) {
			const reader = source.getReader();
			let sawText = false;
			let sawTerminal = false;
			let taskCompletion;
			let finishReason;
			let errorSeen = false;
			let finalized = false;
			let closed = false;
			const toolCalls = /* @__PURE__ */ new Map();
			const toolOrder = [];
			const usage = {};
			const enqueue = (text) => {
				if (closed) return;
				try {
					controller.enqueue(encoder.encode(text));
				} catch {
					closed = true;
				}
			};
			const emitOutput = (text, reasoning) => {
				const delta = {};
				if (text !== "") {
					delta["response"] = text;
					sawText = true;
				}
				if (reasoning !== "") delta["reasoning_content"] = reasoning;
				if (Object.keys(delta).length === 0) return;
				enqueue(`event: output\ndata: ${JSON.stringify(delta)}\n\n`);
			};
			const emitError = (error) => {
				const payload = asRecord$1(error) ?? { message: String(error ?? "") };
				enqueue(`event: error\ndata: ${JSON.stringify(payload)}\n\n`);
				errorSeen = true;
			};
			const buildToolCalls = () => {
				const calls = [];
				let index = 0;
				for (const key of toolOrder) {
					const slot = toolCalls.get(key);
					if (slot === void 0) continue;
					const rawArgs = mergeToolArguments(slot.fragments);
					const unwrapped = unwrapToolCall(slot.name, rawArgs, allowedNames);
					if (unwrapped.name === "") continue;
					calls.push({
						index: index++,
						id: slot.id || `call_${randomBytes(12).toString("hex")}`,
						type: "function",
						function: {
							name: unwrapped.name,
							arguments: JSON.stringify(unwrapped.args)
						}
					});
				}
				return calls;
			};
			const flushUsage = () => {
				if (Object.keys(usage).length > 0) enqueue(`event: token_usage\ndata: ${JSON.stringify(usage)}\n\n`);
			};
			const finalize = () => {
				if (finalized || errorSeen) return;
				finalized = true;
				const calls = buildToolCalls();
				const terminalReason = finishReason ?? "unknown";
				const hardStop = terminalReason === "length" || terminalReason === "content_filter" || terminalReason === "network_error";
				if (calls.length > 0) {
					enqueue(`event: output\ndata: ${JSON.stringify({ tool_calls: calls })}\n\n`);
					flushUsage();
					enqueue(`event: done\ndata: ${JSON.stringify({ finish_reason: hardStop ? terminalReason : "tool_calls" })}\n\n`);
					return;
				}
				if (sawText) {
					flushUsage();
					enqueue(`event: done\ndata: ${JSON.stringify({ finish_reason: hardStop ? terminalReason : "stop" })}\n\n`);
					return;
				}
				emitError({
					message: `${taskCompletion === false ? "agent-v3 ended with task_completion=false" : "agent-v3 returned no content"}; finish_reason=${terminalReason}`,
					extra: {
						...terminalReason === "content_filter" ? {} : { agentV3Incomplete: true },
						finish_reason: terminalReason,
						task_completion: taskCompletion
					}
				});
			};
			const handleEvent = (name, dataText) => {
				if (errorSeen || sawTerminal) return;
				let data;
				try {
					data = JSON.parse(dataText);
				} catch {
					data = dataText;
				}
				if (name === "") {
					const record = asRecord$1(data);
					if (record !== void 0 && (record["code"] !== void 0 || record["error"] !== void 0)) emitError(record);
					return;
				}
				if (name === "metadata" || name === "timing_cost") {
					enqueue(`event: ${name}\ndata: ${dataText}\n\n`);
					return;
				}
				const record = asRecord$1(data);
				if (name === "thought") {
					if (record === void 0) return;
					emitOutput(textValue(record["thought"]), textValue(record["reasoning_content"]));
					return;
				}
				if (name === "output" || name === "message") {
					if (record === void 0) return;
					emitOutput(textValue(record["response"] ?? record["content"] ?? record["message"]), textValue(record["reasoning_content"] ?? record["reasoning"]));
					return;
				}
				if (name === "tool_call") {
					if (record === void 0) return;
					const id = asString(record["toolcall_id"] ?? record["tool_call_id"] ?? record["toolCallId"]).trim();
					const toolName = asString(record["tool_name"] ?? record["name"]).trim();
					if (id === "" && toolName === "") return;
					const key = id || "name:" + toolName;
					let slot = toolCalls.get(key);
					if (slot === void 0) {
						slot = {
							id: id || `call_${randomBytes(12).toString("hex")}`,
							name: toolName,
							fragments: []
						};
						toolCalls.set(key, slot);
						toolOrder.push(key);
					}
					if (toolName !== "") slot.name = toolName;
					const args = record["arguments"] ?? record["args"];
					if (args !== void 0 && args !== null && args !== "") slot.fragments.push(args);
					return;
				}
				if (name === "token_usage") {
					mergeUsage(usage, record);
					return;
				}
				if (name === "turn_completion" || name === "done" || name === "chat_done") {
					sawTerminal = true;
					if (record !== void 0) {
						if (name === "turn_completion" && "task_completion" in record) taskCompletion = Boolean(record["task_completion"]);
						const reason = record["finish_reason"] ?? record["stop_reason"] ?? "";
						if (typeof reason === "string" && reason !== "") finishReason = mapFinishReason(reason);
					}
					return;
				}
				if (name === "error") emitError(record ?? { message: String(dataText ?? "") });
			};
			const parser = createSseParser(handleEvent);
			try {
				while (!errorSeen && !closed && !sawTerminal) {
					const next = await reader.read();
					if (next.done) break;
					parser.push(decoder.decode(next.value, { stream: true }));
				}
				if (!errorSeen && !closed) {
					parser.push(decoder.decode());
					parser.finish();
					finalize();
				}
			} catch (error) {
				if (!errorSeen) emitError({ message: `agent-v3 stream error: ${error instanceof Error ? error.message : String(error)}` });
			} finally {
				try {
					await reader.cancel();
				} catch {}
				if (!closed) try {
					controller.close();
				} catch {}
			}
		},
		cancel(reason) {
			return source.cancel(reason).catch(() => {});
		}
	});
	return new Response(stream, {
		status: 200,
		headers: { "Content-Type": "text/event-stream" }
	});
}
/**
* Run one agent-v3 chat turn. Returning `undefined` tells the caller to keep
* the existing llm_utils_chat path for non-CN/enterprise credentials.
*/
async function runTraeAgentV3Chat(client, bodyJson, signal, requestedModel) {
	const options = client.options;
	if (options.route === "enterprise") return void 0;
	let credential;
	try {
		credential = await options.credential();
	} catch (error) {
		return {
			ok: false,
			status: 503,
			kind: "unconfigured",
			message: error instanceof Error ? error.message : String(error)
		};
	}
	if (regionOfCredential(credential) !== "cn") return void 0;
	let identity;
	try {
		identity = await options.identity();
	} catch (error) {
		return {
			ok: false,
			status: 503,
			kind: "unconfigured",
			message: error instanceof Error ? error.message : String(error)
		};
	}
	let payload;
	try {
		payload = asRecord$1(JSON.parse(bodyJson)) ?? {};
	} catch {
		return {
			ok: false,
			status: 400,
			kind: "client",
			message: "invalid JSON request"
		};
	}
	const requested = typeof requestedModel === "string" && requestedModel.trim() !== "" ? requestedModel.trim() : asString(payload["model"]).trim();
	if (requested === "") return {
		ok: false,
		status: 400,
		kind: "client",
		message: "request has no model"
	};
	const toolInfo = toolSpecsOf(payload);
	let body;
	try {
		const imageIds = [];
		if (Array.isArray(payload["messages"])) for (const image of currentTurnImages(payload["messages"])) try {
			imageIds.push(await uploadAgentV3Image(client, credential, identity, image, signal));
		} catch (error) {
			if (error instanceof AgentV3ImageError) throw error;
			throw new AgentV3ImageError(`image upload failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		body = buildAgentV3TaskBody(payload, requested, credential, identity, toolInfo, imageIds);
	} catch (error) {
		if (error instanceof AgentV3ImageError) return {
			ok: false,
			status: error.status,
			kind: error.kind ?? (error.status >= 500 ? "server" : "client"),
			message: error.message
		};
		return {
			ok: false,
			status: 400,
			kind: "client",
			message: error instanceof Error ? error.message : String(error)
		};
	}
	const encrypted = encryptAgentV3Body(JSON.stringify(body));
	const headers = buildAgentV3Headers(credential, identity, encrypted.pin, encrypted.requestedAt);
	let response;
	try {
		response = await client.fetchImpl(traeEndpoint(TRAE_AGENT_V3_ORIGIN, TRAE_CN_AGENT_TASK_PATH), {
			method: "POST",
			headers,
			body: encrypted.body,
			redirect: "error",
			signal: signal ?? AbortSignal.timeout(18e4)
		});
	} catch (error) {
		return {
			ok: false,
			status: 0,
			kind: "server",
			message: `transport error: ${String(error)}`
		};
	}
	if (!response.ok) {
		const text = (await response.text().catch(() => "")).slice(0, 1024);
		const classified = classifyAgentV3Failure(response.status, text);
		options.log?.("dsh-connect-trae: agent-v3 create_agent_task rejected", {
			status: response.status,
			model: requested,
			body: text
		});
		return {
			ok: false,
			status: classified.status,
			kind: classified.kind,
			message: text || `Trae agent-v3 returned HTTP ${response.status}`
		};
	}
	return {
		ok: true,
		response: translateAgentV3Response(response, toolInfo.allowed)
	};
}
//#endregion

export { runTraeAgentV3Chat, buildAgentV3TaskBody, encryptAgentV3Body, buildAgentV3Headers, translateAgentV3Response, TRAE_AGENT_V3_ORIGIN, TRAE_CN_AGENT_TASK_PATH };

/** Read stable identity from Trae CN desktop storage.json (no impersonated IDs). */
export async function readTraeCnIdentity() {
  const { readFile } = await import("node:fs/promises");
  const { join, dirname } = await import("node:path");
  const storagePath = join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "Trae CN", "User", "globalStorage", "storage.json");
  const storage = JSON.parse(await readFile(storagePath, "utf8"));
  const appRoot = dirname(dirname(dirname(storagePath)));
  const machineFile = (await readFile(join(appRoot, "machineid"), "utf8").catch(() => "")).trim();
  const machineId = storage["telemetry.machineId"] || machineFile || "";
  // 2026-12-27：与 dsh-connect-trae 4.20.5 对齐 —— 设备号优先取 iCubeAuthInfo://icube-dc:<digits>
  // 的单个数字后缀（插件 canonicalDeviceCenterEntry 规则），其次 telemetry.devDeviceId，最后 sha256(machineId)。
  // 用 telemetry.devDeviceId 会被上游按 4011 access_rejected [U002] 软限流（实测换回数字 dc 后缀即成功）。
  const dcPrefix = "iCubeAuthInfo://icube-dc:";
  const dcEntries = Object.keys(storage)
    .filter((k) => k.startsWith(dcPrefix))
    .map((k) => ({ key: k, suffix: k.slice(dcPrefix.length) }))
    .filter((e) => e.suffix !== "");
  const numericDc = dcEntries.filter((e) => /^\d+$/.test(e.suffix));
  let deviceId = "";
  if (numericDc.length === 1) deviceId = numericDc[0].suffix;
  else if (dcEntries.length === 1) deviceId = dcEntries[0].suffix;
  if (!deviceId) deviceId = storage["telemetry.devDeviceId"] || "";
  if (!deviceId && machineId) deviceId = createHash("sha256").update(String(machineId)).digest("hex").slice(0, 32);
  if (!machineId || !deviceId) throw new Error("Trae CN identity not found");
  // appVersion：优先安装目录 resources/app/product.json（同 DSH 插件），找不到时用官方默认版本
  let appVersion = "";
  const appDirEnv = process.env.TRAE_CN_APP_DIR || "";
  const localApp = process.env.LOCALAPPDATA || "";
  const pf = process.env.ProgramFiles || "";
  const pf86 = process.env["ProgramFiles(x86)"] || "";
  for (const p of [
    process.env.TRAE_CN_PRODUCT_JSON,
    join(appRoot, "resources", "app", "product.json"),
    appDirEnv ? join(appDirEnv, "resources", "app", "product.json") : "",
    localApp ? join(localApp, "Programs", "Trae CN", "resources", "app", "product.json") : "",
    pf ? join(pf, "Trae CN", "resources", "app", "product.json") : "",
    pf86 ? join(pf86, "Trae CN", "resources", "app", "product.json") : "",
  ].filter(Boolean)) {
    const txt = await readFile(p, "utf8").catch(() => "");
    if (!txt) continue;
    try { const v = JSON.parse(txt).appVersion; if (v) { appVersion = String(v); break; } } catch { /* ignore */ }
  }
  if (!appVersion) appVersion = TRAE_AGENT_V3_FALLBACK_VERSION;
  const buildVersion = String(storage["iCubeLastVersion"] || "20261124");
  return { edition: "cn", machineId, deviceId,
    appVersion,
    buildVersion,
    deviceCpu: cpus()[0]?.model.split(" ")[0],
    osVersion: "Windows " + release(),
    platform: "win32" };
}

/**
 * High-level helper for AstrBot trae-shim:
 * takes an OpenAI chat payload, runs agent-v3 encrypted create_agent_task,
 * and returns legacy Trae-format SSE text compatible with aggregateSse().
 */
export async function agentV3ChatToSseText(payload, credential, identity, signal) {
  const toolInfo = toolSpecsOf(payload);
  const requested = typeof payload.model === "string" ? payload.model.trim() : "deepseek-v4.1-flash";
  const body = buildAgentV3TaskBody(payload, requested, credential, identity, toolInfo, []);
  const enc = encryptAgentV3Body(JSON.stringify(body));
  const headers = buildAgentV3Headers(credential, identity, enc.pin, enc.requestedAt);
  const response = await fetch(TRAE_AGENT_V3_ORIGIN + TRAE_CN_AGENT_TASK_PATH, {
    method: "POST", headers, body: enc.body,
    redirect: "error",
    signal: signal ?? AbortSignal.timeout(180000),
  });
  if (!response.ok) {
    const text = (await response.text().catch(() => "")).slice(0, 1024);
    const err = new Error(text || ("agent-v3 HTTP " + response.status));
    err.status = response.status;
    throw err;
  }
  const translated = translateAgentV3Response(response, toolInfo.allowed);
  const text = await new Response(translated.body).text();
  if (/^event: error\r?\n/m.test(text)) {
    const m = /^data: (.+)$/m.exec(text);
    let msg = text.slice(0, 300);
    try { const j = JSON.parse(m[1]); msg = j.message || msg; } catch {}
    const err = new Error(msg);
    err.status = 429;
    throw err;
  }
  return text;
}
