import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const read = name => readFileSync(new URL("../" + name, import.meta.url), "utf8");
const script = read("script.js");
const key = "warehouse-device-fingerprint";
const legacy = "device-1234abcd";
const tokenKey = "warehouse-live-employee-token";

function storage() {
  const values = new Map();
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
    clear: () => values.clear(),
  };
}

function browser(cryptoApi = crypto, overrides = {}) {
  const cookies = new Map();
  const localStorage = storage(), sessionStorage = storage();
  const document = {
    get cookie() { return [...cookies].map(pair => pair.join("=")).join("; "); },
    set cookie(value) {
      const [name, data] = value.split(";")[0].split("=");
      cookies.set(name, data);
    },
  };
  const context = {
    localStorage, sessionStorage, document, structuredClone, crypto: cryptoApi,
    window: { addEventListener() {} },
    navigator: { platform: "Android", userAgent: "same browser", language: "en" },
    screen: { width: 360, height: 800, colorDepth: 24 },
    ...overrides,
  };
  runInNewContext(script.slice(0, script.lastIndexOf("setInterval(() => {")), context);
  return { ...context, cookies };
}

function loginBrowser(records, overrides = {}) {
  const db = {
    close() {},
    transaction() {
      const tx = { objectStore: () => ({
        get: name => ({ result: records.get(name) }),
        put: (value, name) => records.set(name, value),
        delete: name => records.delete(name),
      }) };
      queueMicrotask(() => tx.oncomplete());
      return tx;
    },
  };
  const indexedDB = { open() {
    const request = { result: db };
    queueMicrotask(() => request.onsuccess());
    return request;
  } };
  return browser(crypto, { indexedDB, window: { indexedDB, addEventListener() {} }, ...overrides });
}

test("reopening with only IndexedDB keeps the registered browser even after session expiry", async () => {
  const records = new Map();
  const phone = loginBrowser(records);
  const id = phone.getDeviceFingerprint();
  phone.saveEmployeeToken("session", "2099-01-01");
  await new Promise(resolve => setImmediate(resolve));
  const nextDay = loginBrowser(records);
  assert.equal(await nextDay.restoreEmployeeTokenIndexedDb(), true);
  assert.equal(nextDay.getDeviceFingerprint(), id);
  assert.equal(nextDay.employeeToken(), "session");
  await nextDay.clearEmployeeTokenIndexedDb();
  const expired = loginBrowser(records);
  assert.equal(await expired.restoreEmployeeTokenIndexedDb(), false);
  assert.equal(expired.employeeToken(), "");
  assert.equal(expired.getDeviceFingerprint(), id);
  assert.notEqual(loginBrowser(new Map()).getDeviceFingerprint(), id);
});

test("a verified existing login gets a backup and conflicting browser IDs are never replaced", async () => {
  const records = new Map();
  const phone = loginBrowser(records, { fetch: async () => Response.json({ employee: {id: "existing"} }) });
  phone.localStorage.setItem(key, legacy);
  phone.localStorage.setItem(tokenKey, "valid");
  await phone.loadEmployeeLive();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(records.get("device"), legacy);
  const reopened = loginBrowser(records);
  reopened.localStorage.setItem(tokenKey, "valid");
  await reopened.restoreEmployeeTokenIndexedDb();
  assert.equal(reopened.getDeviceFingerprint(), legacy);
  const different = loginBrowser(records);
  const id = different.getDeviceFingerprint();
  assert.equal(await different.restoreEmployeeTokenIndexedDb(), false);
  assert.equal(different.employeeToken(), "");
  assert.equal(different.getDeviceFingerprint(), id);
});

test("a delayed refresh rejection cannot erase a newer login", async () => {
  let respond;
  const phone = browser(crypto, { fetch: () => new Promise(resolve => { respond = resolve; }) });
  phone.saveEmployeeToken("old", "");
  const refresh = phone.loadEmployeeLive();
  phone.saveEmployeeToken("new", "");
  respond(Response.json({error: "Employee login is required."}, {status: 401}));
  await refresh;
  assert.equal(phone.employeeToken(), "new");
});

test("identical phones get distinct persistent IDs, including browsers without randomUUID", () => {
  for (const api of [crypto, { getRandomValues: crypto.getRandomValues.bind(crypto) }]) {
    const phone = browser(api);
    const id = phone.getDeviceFingerprint();
    assert.match(id, /^phone-[a-f0-9-]{32,36}$/);
    assert.notEqual(id, browser(api).getDeviceFingerprint());
    phone.localStorage.clear();
    assert.equal(phone.getDeviceFingerprint(), id);
    phone.localStorage.clear();
    phone.sessionStorage.clear();
    assert.equal(phone.getDeviceFingerprint(), id);
    assert.equal(phone.localStorage.getItem(key), id);
  }
});

test("existing random IDs and alternate link cookies remain valid", () => {
  const phone = browser();
  const id = "phone-n006-" + crypto.randomUUID();
  phone.cookies.set(key, id);
  assert.equal(phone.getDeviceFingerprint(), id);
  assert.equal(phone.cookies.get("warehouseDeviceFingerprint"), id);
  const uuid = crypto.randomUUID();
  phone.localStorage.setItem(key, uuid);
  assert.equal(phone.getDeviceFingerprint(), uuid);
});

test("registration sends one browser ID in the body and header even after a rejection or code change", async () => {
  const calls = [];
  const phone = browser(crypto, {
    FormData: Map,
    fetch: async (_, request) => {
      calls.push([JSON.parse(request.body).deviceFingerprint, request.headers["X-Device-Fingerprint"]]);
      return Response.json({ error: "Already linked" }, { status: 403 });
    },
    setTimeout() {},
  });
  let submit;
  Object.assign(phone.document, {
    querySelector: () => ({ addEventListener: (_, handler) => { submit = handler; } }),
    querySelectorAll: () => [], createElement: () => ({}), body: { append() {} },
  });
  phone.localStorage.setItem(key, legacy);
  phone.bindLogin();
  for (const code of ["N001", "N006"]) {
    await submit({ preventDefault() {}, currentTarget: [["code", code], ["name", "Test"], ["phone", "123"]] });
  }
  const id = phone.getDeviceFingerprint();
  assert.notEqual(id, legacy);
  assert.deepEqual(calls, [[id, id], [id, id]]);
});

test("a failed first registration can recover without moving the other employee's phone", async t => {
  const source = read("db/runtime.ts").replace('import { env } from "cloudflare:workers";', "const env = {};");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  const { restoreEmployeeDevice, schemaStatements } = await import(
    "data:text/javascript," + encodeURIComponent(outputText + "\nexport { schemaStatements };")
  );
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  for (const statement of schemaStatements) sql.exec(statement);
  const db = {
    prepare(query) {
      const stmt = sql.prepare(query);
      return { bind: (...args) => ({ first: () => stmt.get(...args), run: () => stmt.run(...args) }) };
    },
  };
  const owner = { id: "one", employee_code: "E013" }, newcomer = { id: "two", employee_code: "N001" };
  for (const person of [owner, newcomer]) {
    sql.prepare("INSERT INTO employees (id, employee_code, full_name) VALUES (?, ?, ?)")
      .run(person.id, person.employee_code, person.id);
  }
  const original = await restoreEmployeeDevice(db, owner, legacy);
  assert.match((await restoreEmployeeDevice(db, newcomer, legacy)).error, /E013/);

  const enrolled = browser(), blocked = browser();
  for (const phone of [enrolled, blocked]) phone.localStorage.setItem(key, legacy);
  enrolled.localStorage.setItem(tokenKey, "existing-session");
  assert.equal(enrolled.getDeviceFingerprint(), legacy);
  enrolled.localStorage.removeItem(tokenKey);
  enrolled.sessionStorage.clear();
  assert.equal(enrolled.getDeviceFingerprint(), legacy);
  const fresh = blocked.getDeviceFingerprint();
  assert.notEqual(fresh, legacy);
  const registered = await restoreEmployeeDevice(db, newcomer, fresh);
  assert.ok(registered.id);
  assert.deepEqual(await restoreEmployeeDevice(db, newcomer, blocked.getDeviceFingerprint()), registered);
  assert.match((await restoreEmployeeDevice(db, owner, fresh)).error, /N001/);
  assert.match((await restoreEmployeeDevice(db, newcomer, enrolled.getDeviceFingerprint())).error, /E013/);
  assert.equal(sql.prepare("SELECT id FROM devices WHERE employee_id = 'one' AND status = 'registered'").get().id, original.id);
  assert.equal(sql.prepare("SELECT COUNT(*) AS count FROM devices WHERE status = 'registered'").get().count, 2);
});
