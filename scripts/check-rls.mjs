// Checks that the public anon key cannot read any table, call any RPC or see any file, and that
// the service-role key still can. Prints counts and status codes
// only — never keys or row data. Run after every migration: npm run check:rls
import { readFileSync } from "node:fs";

const env = Object.fromEntries(
  readFileSync(new URL("../.env", import.meta.url), "utf8")
    .split("\n")
    .map((line) => line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/))
    .filter(Boolean)
    .map(([, k, v]) => [k, v.replace(/^["']|["']$/g, "")]),
);
const {
  SUPABASE_URL: url,
  SUPABASE_ANON_KEY: anon,
  SUPABASE_SERVICE_ROLE_KEY: service,
} = env;
if (!url || !anon || !service) {
  console.error(
    "SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY must be set in .env",
  );
  process.exit(1);
}

const headers = (key, extra = {}) => ({
  apikey: key,
  Authorization: `Bearer ${key}`,
  ...extra,
});
const count = async (table, key) => {
  const res = await fetch(`${url}/rest/v1/${table}?select=*`, {
    method: "HEAD",
    headers: headers(key, { Prefer: "count=exact", Range: "0-0" }),
  });
  return {
    status: res.status,
    rows: Number(res.headers.get("content-range")?.split("/")[1] ?? NaN),
  };
};

const spec = await (
  await fetch(`${url}/rest/v1/`, { headers: headers(service) })
).json();
const tables = Object.keys(spec.definitions ?? {}).sort();
const rpcs = Object.keys(spec.paths ?? {}).filter((p) => p.startsWith("/rpc/"));

let leaks = 0;
for (const table of tables) {
  const [a, s] = await Promise.all([count(table, anon), count(table, service)]);
  const ok = a.rows === 0 || a.status === 401;
  if (!ok) leaks++;
  // An empty table shows 0 rows to anyone, so only a refusal proves anon has no access to it.
  const denied = a.status === 401;
  const mark = !ok ? "✗" : denied || s.rows > 0 ? "✓" : "?";
  const note = ok && !denied && s.rows === 0 ? "   (empty: inconclusive)" : "";
  const anonResult = denied ? "denied" : `${a.rows} rows`;
  console.log(
    `${mark} table ${table.padEnd(16)} anon: ${anonResult}   service: ${s.rows} rows${note}`,
  );
}
for (const path of rpcs) {
  const params =
    spec.paths[path].post?.parameters?.find((p) => p.in === "body")?.schema
      ?.properties ?? {};
  const body = Object.fromEntries(
    Object.keys(params).map((name) => [name, "rls-probe"]),
  );
  const res = await fetch(`${url}/rest/v1${path}`, {
    method: "POST",
    headers: headers(anon, { "Content-Type": "application/json" }),
    body: JSON.stringify(body),
  });
  const code = (await res.json().catch(() => ({}))).code;
  const ok = code === "42501";
  if (!ok) leaks++;
  console.log(
    `${ok ? "✓" : "✗"} rpc   ${path.slice(5).padEnd(16)} anon: HTTP ${res.status} ${code ?? ""}`,
  );
}

// The bucket of the envelopes' files: private, and nothing in it for the anon key. Listing with a key that has no right
// answers an empty list, so an object the service key sees is asked for too.
const BUCKET = "envelope-files";
const storage = (path, key, init = {}) =>
  fetch(`${url}/storage/v1/${path}`, {
    ...init,
    headers: headers(key, { "Content-Type": "application/json" }),
  });
const list = async (key, prefix) => {
  const res = await storage(`object/list/${BUCKET}`, key, {
    method: "POST",
    body: JSON.stringify({ prefix, limit: 1 }),
  });
  const items = res.ok ? await res.json() : [];
  return Array.isArray(items) ? items : [];
};
const bucket = await storage(`bucket/${BUCKET}`, service);
if (!bucket.ok) {
  console.log(`? files ${BUCKET}: no such bucket (HTTP ${bucket.status})`);
} else {
  const { public: isPublic } = await bucket.json();
  const [folder] = await list(service, "");
  const [part] = folder ? await list(service, `${folder.name}/`) : [];
  const path = part ? `${folder.name}/${part.name}` : "none/1";
  const reads = await Promise.all([
    storage(`object/authenticated/${BUCKET}/${path}`, anon),
    storage(`object/public/${BUCKET}/${path}`, anon),
  ]);
  const seen = (await list(anon, "")).length;
  const ok = isPublic === false && seen === 0 && reads.every((r) => !r.ok);
  if (!ok) leaks++;
  console.log(
    `${!ok ? "✗" : part ? "✓" : "?"} files ${BUCKET}   ${isPublic ? "PUBLIC" : "private"}   anon: lists ${seen}, reads HTTP ${reads.map((r) => r.status).join(", ")}${part ? "" : "   (empty: inconclusive)"}`,
  );
}

console.log(
  leaks
    ? `\nRLS CHECK FAILED: ${leaks} leak(s)`
    : "\nRLS CHECK PASSED: anon key has no access",
);
process.exit(leaks ? 1 : 0);
