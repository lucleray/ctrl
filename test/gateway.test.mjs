// AI Gateway (src/main/gateway): saved keys, what each harness gets, and the relay's request rewriting.
import assert from "node:assert/strict"
import { readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { before, describe, test } from "node:test"
import { load, tmpDir } from "./helpers.mjs"

const tmp = tmpDir("ctrl-gateway-test-")
let GatewayService, relayPath, relayHeaders, createHandlers, aesCrypto, gatewayChoices, prices

before(async () => {
  ;[{ GatewayService }, { relayPath, relayHeaders }, { createHandlers }, { aesCrypto }, { gatewayChoices }, prices] = await load(
    tmp,
    "src/main/gateway/service.ts",
    "src/main/gateway/relay.ts",
    "src/main/cli-handlers.ts",
    "src/main/gateway/crypto.ts",
    "src/main/gateway/models.ts",
    "src/main/gateway/prices.ts",
  )
})

const KEY_A = "vck_test_aaaa1111"
const KEY_B = "vck_test_bbbb2222"

/** Reversible, and visibly not the key, so a test can tell the file holds no key in plain text. */
const crypto = {
  encrypt: (s) => Buffer.from(s).reverse().toString("base64"),
  decrypt: (s) => Buffer.from(s, "base64").reverse().toString(),
}

/** AI Gateway's /v1/credits: known keys get a balance, others a 401. */
const gatewayFetch = (balances) => async (_url, init) => {
  const key = init.headers.authorization.replace("Bearer ", "")
  if (!(key in balances)) return new Response(JSON.stringify({ error: { message: "Authentication failed" } }), { status: 401 })
  return new Response(JSON.stringify({ balance: balances[key], total_used: "1.50", token_pass: null }))
}

/** opencode's credential API over an in-memory list. */
function fakeOpencode(initial = []) {
  const list = initial.map((c) => ({ ...c }))
  let seq = 0
  const activate = (id) => {
    const cred = list.find((c) => c.id === id)
    for (const c of list) if (c.integrationID === cred.integrationID) c.active = c.id === id
  }
  return {
    list,
    api: {
      list: async () => list.map(({ key, ...c }) => ({ ...c })),
      create: async ({ integrationID, label, value, activate: on }) => {
        const id = `cred_ctrl${++seq}`
        list.push({ id, integrationID, label, active: false, key: value.key })
        if (on) activate(id)
        return { id }
      },
      activate: async ({ credentialID }) => activate(credentialID),
      remove: async ({ credentialID }) => void list.splice(list.findIndex((c) => c.id === credentialID), 1),
    },
  }
}

let n = 0
function service({ balances = { [KEY_A]: "12.345", [KEY_B]: "3" }, opencode = null, relay = "http://127.0.0.1:4000/secret" } = {}) {
  const file = join(tmp, `gateway-${++n}.json`)
  const svc = new GatewayService(file, {
    crypto,
    fetch: gatewayFetch(balances),
    opencode: () => (opencode ? Promise.resolve(opencode.api) : null),
    relay: () => relay,
    onChange: () => {},
    now: () => 1_700_000_000_000,
  })
  return { svc, file }
}

describe("keys", () => {
  test("a key AI Gateway refuses isn't saved", async () => {
    const { svc } = service()
    assert.equal(await svc.add("Work", "vck_unknown"), "AI Gateway doesn't accept this key")
    assert.equal(svc.view().keys.length, 0)
  })

  test("the first key is checked, saved encrypted, made active, and turns AI Gateway on", async () => {
    const { svc, file } = service()
    assert.equal(await svc.add(" Work ", ` ${KEY_A}\n`), null)
    const view = svc.view()
    assert.equal(view.enabled, true)
    assert.deepEqual(view.keys, [
      { id: view.active, label: "Work", last4: "1111", addedAt: 1_700_000_000_000, credits: { balance: "12.345", used: "1.50" } },
    ])
    const raw = readFileSync(file, "utf8")
    assert.ok(!raw.includes(KEY_A), "the key isn't in the file in plain text")
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.equal(svc.key(), KEY_A)
  })

  test("keys survive a restart, and the same key isn't saved twice", async () => {
    const { svc, file } = service()
    await svc.add("Work", KEY_A)
    const again = new GatewayService(file, { crypto, fetch: gatewayFetch({ [KEY_A]: "1" }), opencode: () => null, relay: () => null, onChange() {} })
    assert.equal(again.key(), KEY_A)
    assert.equal(await again.add("Copy", KEY_A), "This key is already saved")
  })

  test("a second key waits until it's picked; removing the active one falls back to the next", async () => {
    const { svc } = service()
    await svc.add("Work", KEY_A)
    await svc.add("Personal", KEY_B)
    const [work, personal] = svc.view().keys
    assert.equal(svc.view().active, work.id)
    svc.activate(personal.id)
    assert.equal(svc.key(), KEY_B)
    svc.remove(personal.id)
    assert.equal(svc.view().active, work.id)
    svc.remove(work.id)
    assert.equal(svc.view().active, null)
    assert.equal(svc.key(), null)
  })
})

describe("encryption", () => {
  const memoryStore = () => {
    const store = { key: null, writes: 0, read: () => store.key, write: (k) => ((store.key = k), store.writes++) }
    return store
  }

  test("makes its key once, then reuses it", () => {
    const store = memoryStore()
    const a = aesCrypto(store)
    const secret = a.encrypt(KEY_A)
    assert.ok(secret.startsWith("v2:") && !secret.includes(KEY_A))
    assert.equal(aesCrypto(store).decrypt(secret), KEY_A, "a new instance reads the same key back")
    assert.equal(store.writes, 1)
  })

  test("still reads secrets saved without a prefix (older previews)", () => {
    const store = memoryStore()
    const secret = aesCrypto(store).encrypt(KEY_A).slice(3)
    assert.equal(aesCrypto(store).decrypt(secret), KEY_A)
  })

  test("keys saved with safeStorage are read once with it, then saved again with the new key", async () => {
    const old = service()
    await old.svc.add("Work", KEY_A)
    const legacy = crypto.encrypt(KEY_A)
    const data = JSON.parse(readFileSync(old.file, "utf8"))
    data.keys[0].secret = legacy
    writeFileSync(old.file, JSON.stringify(data))

    let legacyReads = 0
    const deps = (c) => ({ crypto: c, fetch: gatewayFetch({}), opencode: () => null, relay: () => null, onChange() {} })
    const store = memoryStore()
    const migrating = aesCrypto(store, (s) => (legacyReads++, crypto.decrypt(s)))
    assert.equal(new GatewayService(old.file, deps(migrating)).key(), KEY_A)
    const saved = JSON.parse(readFileSync(old.file, "utf8")).keys[0].secret
    assert.ok(saved.startsWith("v2:"))
    assert.equal(new GatewayService(old.file, deps(migrating)).key(), KEY_A)
    assert.equal(legacyReads, 1)
  })
})

describe("fx", () => {
  test("runs in host-managed mode against the relay while AI Gateway is on, and as it is otherwise", async () => {
    const { svc } = service()
    assert.deepEqual(svc.fxEnv(), {})
    await svc.add("Work", KEY_A)
    assert.deepEqual(svc.fxEnv(), {
      FX_PROVIDER: "gateway",
      FX_AUTH_MODE: "host-managed",
      FX_GATEWAY_BASE_URL: "http://127.0.0.1:4000/secret",
      FX_GATEWAY_CHAT_URL: "http://127.0.0.1:4000/secret/v4/ai/language-model",
    })
    assert.equal(svc.view().harnesses.fx.state, "on")
    svc.setEnabled(false)
    assert.deepEqual(svc.fxEnv(), {})
    assert.equal(svc.key(), null, "the relay stops sending a key")
  })

  test("without the relay, fx keeps its own login and the status says why", async () => {
    const { svc } = service({ relay: null })
    await svc.add("Work", KEY_A)
    assert.deepEqual(svc.fxEnv(), {})
    assert.equal(svc.view().harnesses.fx.state, "error")
  })
})

describe("opencode", () => {
  const theirs = { id: "cred_theirs", integrationID: "vercel", label: "default", active: true, key: "vck_theirs" }

  test("gets the active key as its own credential, replaced on switch, and its previous one back when off", async () => {
    const opencode = fakeOpencode([theirs, { id: "cred_openai", integrationID: "openai", label: "default", active: true }])
    const { svc } = service({ opencode })
    await svc.add("Work", KEY_A)
    await svc.syncOpencode()
    const vercel = () => opencode.list.filter((c) => c.integrationID === "vercel").map(({ label, active, key }) => ({ label, active, key }))
    assert.deepEqual(vercel(), [
      { label: "default", active: false, key: "vck_theirs" },
      { label: "ctrl: Work", active: true, key: KEY_A },
    ])
    assert.equal(svc.view().harnesses.opencode.state, "on")

    await svc.add("Personal", KEY_B)
    svc.activate(svc.view().keys[1].id)
    await svc.syncOpencode()
    assert.deepEqual(vercel(), [
      { label: "default", active: false, key: "vck_theirs" },
      { label: "ctrl: Personal", active: true, key: KEY_B },
    ])

    svc.setEnabled(false)
    await svc.syncOpencode()
    assert.deepEqual(vercel(), [{ label: "default", active: true, key: "vck_theirs" }])
    assert.equal(opencode.list.find((c) => c.id === "cred_openai").active, true, "other providers aren't touched")
    assert.equal(svc.view().harnesses.opencode.state, "off")
  })

  test("a rename relabels its credential; syncing again changes nothing", async () => {
    const opencode = fakeOpencode()
    const { svc } = service({ opencode })
    await svc.add("Work", KEY_A)
    await svc.syncOpencode()
    svc.rename(svc.view().active, "Acme")
    await svc.syncOpencode()
    await svc.syncOpencode()
    assert.deepEqual(opencode.list.map(({ label, active }) => ({ label, active })), [{ label: "ctrl: Acme", active: true }])
  })

  test("waits while opencode isn't running", async () => {
    const { svc } = service()
    await svc.add("Work", KEY_A)
    await svc.syncOpencode()
    assert.deepEqual(svc.view().harnesses.opencode, { state: "pending", detail: "opencode isn't running" })
  })
})

describe("a key per session (opencode)", () => {
  /** AI Gateway's /v1/models per key, on top of /v1/credits. */
  const MODELS = {
    [KEY_A]: [
      { id: "anthropic/claude-opus-5.5", name: "Claude Opus 5.5", type: "language" },
      { id: "vmc/heavy", type: "virtual" },
      { id: "openai/text-embedding-3", type: "embedding" },
    ],
    [KEY_B]: [{ id: "anthropic/claude-opus-5.5", type: "language" }],
  }
  let modelsDown = false
  const modelsFetch = async (url, init) => {
    const key = init.headers.authorization.replace("Bearer ", "")
    if (String(url).endsWith("/v1/models")) {
      if (modelsDown) return new Response("{}", { status: 503 })
      return new Response(JSON.stringify({ object: "list", data: MODELS[key] ?? [] }))
    }
    return gatewayFetch({ [KEY_A]: "1", [KEY_B]: "2" })(url, init)
  }

  function keyed({ file = join(tmp, `gateway-${++n}.json`), clock = { now: 1_700_000_000_000 } } = {}) {
    const opencode = fakeOpencode()
    let config = {}
    const svc = new GatewayService(file, {
      crypto,
      fetch: modelsFetch,
      now: () => clock.now,
      opencode: () => Promise.resolve(opencode.api),
      relay: () => null,
      opencodeProviders: async (providers) => {
        const changed = JSON.stringify(providers) !== JSON.stringify(config)
        config = providers
        return changed
      },
      onChange() {},
    })
    return { svc, opencode, config: () => config, file, clock }
  }

  test("each key gets its own provider with the chat models it lists, and its own credential", async () => {
    const { svc, opencode, config } = keyed()
    await svc.add("Work", KEY_A)
    await svc.add("Personal", KEY_B)
    await svc.syncOpencode()
    const [work, personal] = svc.view().keys
    assert.deepEqual(config(), {
      [`ctrl-${work.id}`]: { name: "Work", canonical: "vercel", models: { "anthropic/claude-opus-5.5": { name: "Claude Opus 5.5" }, "vmc/heavy": {} } },
      [`ctrl-${personal.id}`]: { name: "Personal", canonical: "vercel", models: { "anthropic/claude-opus-5.5": {} } },
    })
    const creds = opencode.list.filter((c) => c.integrationID.startsWith("ctrl-")).map(({ integrationID, key, active }) => ({ integrationID, key, active }))
    assert.deepEqual(creds, [
      { integrationID: `ctrl-${work.id}`, key: KEY_A, active: true },
      { integrationID: `ctrl-${personal.id}`, key: KEY_B, active: true },
    ])
    assert.deepEqual(
      svc.keyProviders().map((k) => k.label),
      ["Work", "Personal"],
    )
  })

  test("removing a key removes its provider and credential; turning AI Gateway off removes them all", async () => {
    const { svc, opencode, config } = keyed()
    await svc.add("Work", KEY_A)
    await svc.add("Personal", KEY_B)
    await svc.syncOpencode()
    const [work, personal] = svc.view().keys
    svc.remove(personal.id)
    await svc.settled()
    assert.deepEqual(Object.keys(config()), [`ctrl-${work.id}`])
    assert.ok(!opencode.list.some((c) => c.integrationID === `ctrl-${personal.id}`))
    svc.setEnabled(false)
    await svc.settled()
    assert.deepEqual(config(), {})
    assert.ok(!opencode.list.some((c) => c.integrationID.startsWith("ctrl-")))
    assert.deepEqual(svc.keyProviders(), [])
  })

  test("model lists are kept across launches and fetched again once a day old", async () => {
    const { svc, file, clock } = keyed()
    await svc.add("Work", KEY_A)
    await svc.syncOpencode()
    const work = svc.view().keys[0].id
    assert.deepEqual(svc.catalog(work).map((m) => m.id), ["anthropic/claude-opus-5.5", "vmc/heavy"])
    assert.equal(svc.view().models.refreshedAt, clock.now)

    MODELS[KEY_A].push({ id: "openai/gpt-new", name: "GPT New", type: "language", released: 1_800_000_000, reasoning_options: [{ type: "effort", values: ["low", "high"] }] })
    try {
      const again = keyed({ file, clock })
      assert.equal(again.svc.catalog(work).length, 2, "read from the file, not fetched")
      clock.now += 60 * 60_000
      await again.svc.refreshModelsIfStale()
      assert.equal(again.svc.catalog(work).length, 2, "an hour old: kept")
      clock.now += 24 * 60 * 60_000
      await again.svc.refreshModelsIfStale()
      assert.deepEqual(again.svc.catalog(work).at(-1), { id: "openai/gpt-new", name: "GPT New", released: 1_800_000_000_000, efforts: ["low", "high"] })
      assert.ok("openai/gpt-new" in again.config()[`ctrl-${work}`].models, "opencode gets the new list")
    } finally {
      MODELS[KEY_A].pop()
    }
  })

  test("a refresh that fails keeps the old list and says why", async () => {
    const { svc } = keyed()
    await svc.add("Work", KEY_A)
    await svc.refreshModels()
    modelsDown = true
    try {
      await svc.refreshModels()
    } finally {
      modelsDown = false
    }
    const { models, keys } = svc.view()
    assert.equal(models.counts[keys[0].id], 2)
    assert.equal(models.error, "Couldn't refresh the models of Work: AI Gateway answered 503")
    assert.equal(models.refreshing, false)
    await svc.refreshModels()
    assert.equal(svc.view().models.error, null)
  })

  test("ctrl models refresh fetches every key's list and replies with the counts", async () => {
    const { svc } = keyed()
    const run = (command) => createHandlers({ gateway: svc })[command]({}, { v: 1, command, args: {}, caller: {} }, {})
    await assert.rejects(run("models refresh"), (err) => err.code === "CONFLICT")
    await svc.add("Work", KEY_A)
    await svc.add("Personal", KEY_B)
    const reply = await run("models refresh")
    assert.deepEqual(
      reply.keys.map(({ label, models }) => ({ label, models })),
      [
        { label: "Work", models: 2 },
        { label: "Personal", models: 1 },
      ],
    )
    assert.equal(reply.error, null)
  })
})

describe("model menu with AI Gateway keys", () => {
  const oc = (providerID, id, variants, name = id) => ({ providerID, id, name, providerName: "x", released: 1, variants })

  test("lists what AI Gateway returned for each key, with opencode's variants when it knows the model", () => {
    const choices = gatewayChoices(
      [
        {
          providerID: "ctrl-key_a",
          label: "Work",
          models: [
            { id: "anthropic/claude-opus-5.5", name: "Claude Opus 5.5", released: 100, efforts: ["none", "low", "max"] },
            { id: "openai/gpt-new", name: "GPT New", released: 300, efforts: ["low", "xhigh"] },
            { id: "anthropic/claude-new", released: 200 },
          ],
        },
        { providerID: "ctrl-key_b", label: "Personal", models: [] },
      ],
      [oc("ctrl-key_a", "anthropic/claude-opus-5.5", ["low", "max"]), oc("ctrl-key_a", "anthropic/claude-new", [], "Claude New"), oc("vercel", "openai/old", [])],
      "ctrl-key_a",
    )
    assert.deepEqual(
      choices.models.map(({ id, name, variants, providerName }) => ({ id, name, variants, providerName })),
      [
        { id: "anthropic/claude-new", name: "Claude New", variants: [], providerName: "Work" },
        { id: "anthropic/claude-opus-5.5", name: "Claude Opus 5.5", variants: ["low", "max"], providerName: "Work" },
        { id: "openai/gpt-new", name: "GPT New", variants: ["low", "xhigh"], providerName: "Work" },
      ],
    )
    assert.deepEqual(choices.providers, [{ id: "ctrl-key_a", name: "Work" }], "no tab for a key without a list yet")
    assert.equal(choices.byKey, true)
    assert.equal(choices.defaultProvider, "ctrl-key_a")
  })

  test("no list yet: falls back to opencode's", () => {
    assert.equal(gatewayChoices([{ providerID: "ctrl-key_a", label: "Work", models: [] }], [], null), null)
  })
})

describe("opencode config", () => {
  let withKeyProviders
  before(async () => {
    ;[{ withKeyProviders }] = await load(tmp, "src/main/gateway/opencode-config.ts")
  })
  const provider = { name: "Work", canonical: "vercel", models: { "anthropic/claude-opus-5.5": {} } }

  test("replaces ctrl's providers and keeps everything else", () => {
    const config = { mcp: { kit: {} }, providers: { acme: { name: "Acme" }, "ctrl-key_old": provider } }
    assert.deepEqual(withKeyProviders(config, { "ctrl-key_new": provider }), {
      mcp: { kit: {} },
      providers: { acme: { name: "Acme" }, "ctrl-key_new": provider },
    })
    assert.deepEqual(withKeyProviders({ mcp: {}, providers: { "ctrl-key_old": provider } }, {}), { mcp: {} })
  })

  test("says when nothing changes", () => {
    assert.equal(withKeyProviders({ providers: { "ctrl-key_a": provider } }, { "ctrl-key_a": provider }), null)
    assert.equal(withKeyProviders({ mcp: {} }, {}), null)
  })
})

describe("relay", () => {
  test("only answers paths under its secret, and passes the rest on", () => {
    assert.equal(relayPath("/s3cret/coding-agent/v1/chat/completions", "s3cret"), "/coding-agent/v1/chat/completions")
    assert.equal(relayPath("/s3cret?x=1", "s3cret"), "/?x=1")
    assert.equal(relayPath("/s3cretX/v1/models", "s3cret"), null)
    assert.equal(relayPath("/v1/models", "s3cret"), null)
  })

  test("swaps whatever credential the harness sent for the key, and drops connection headers", () => {
    const headers = relayHeaders(
      { host: "127.0.0.1:4000", authorization: "Bearer nope", "x-api-key": "nope", connection: "keep-alive", "content-type": "application/json", "user-agent": "fx/0.0.17" },
      KEY_A,
    )
    assert.deepEqual(headers, { "content-type": "application/json", "user-agent": "fx/0.0.17", authorization: `Bearer ${KEY_A}` })
  })
})

describe("ctrl gateway", () => {
  const cli = (svc) => {
    const handlers = createHandlers({ gateway: svc })
    return (command, args = {}) => handlers[command](args, { v: 1, command, args, caller: {} }, {})
  }
  const rejects = (promise, code) => assert.rejects(promise, (err) => (assert.equal(err.code, code, err.message), true))

  test("add checks and saves without ever returning the key; use switches by name; on needs a key", async () => {
    const opencode = fakeOpencode()
    const { svc } = service({ opencode })
    const run = cli(svc)
    await rejects(run("gateway on"), "CONFLICT")
    const work = await run("gateway add", { name: "Work", key: KEY_A })
    assert.deepEqual({ ...work, id: undefined }, { id: undefined, label: "Work", last4: "1111", active: true, changed: true })
    await rejects(run("gateway add", { name: "Again", key: KEY_A }), "CONFLICT")
    await rejects(run("gateway add", { key: "vck_unknown" }), "USAGE")
    await run("gateway add", { name: "Personal", key: KEY_B })
    const used = await run("gateway use", { key: "personal" })
    assert.equal(used.changed, true)
    assert.equal(used.harnesses.opencode.state, "on", "replies once opencode has the key")
    assert.equal(opencode.list[0].label, "ctrl: Personal")
    await rejects(run("gateway use", { key: "nope" }), "NOT_FOUND")
    assert.ok(!JSON.stringify(run("gateway status")).includes(KEY_B))
    assert.deepEqual(await run("gateway off"), { enabled: false, changed: true, harnesses: { opencode: { state: "off" }, fx: { state: "off" } } })
    assert.equal(opencode.list.length, 0)
  })
})

describe("model prices", () => {
  /** Shaped like AI Gateway's /v1/models: prices are dollars per token, as strings, some with tiers by prompt size. */
  const catalog = [
    {
      id: "acme/tiered",
      type: "language",
      context_window: 1000000,
      pricing: {
        input: "0.000003",
        input_tiers: [{ cost: "0.000003", min: 0, max: 200001 }, { cost: "0.000006", min: 200001 }],
        output: "0.000015",
        output_tiers: [{ cost: "0.000015", min: 0, max: 200001 }, { cost: "0.0000225", min: 200001 }],
        input_cache_read: "0.0000003",
        input_cache_write: "0.00000375",
      },
    },
    { id: "acme/plain", type: "language", context_window: 400000, pricing: { input: "0.00000125", output: "0.00001", web_search: "14" } },
    { id: "acme/free-form", type: "language", context_window: 8000 },
    { id: "acme/image", type: "image" },
  ]

  test("a step costs its tokens at the model's price, by the prompt's tier", () => {
    const tiered = prices.modelInfo(catalog[0])
    assert.equal(tiered.context, 1000000)
    const small = { input: 1000, output: 100, cacheRead: 10000, cacheWrite: 2000 }
    assert.equal(prices.usageCost(tiered.price, small).toFixed(6), ((1000 * 3 + 100 * 15 + 10000 * 0.3 + 2000 * 3.75) / 1e6).toFixed(6))
    // Past 200k prompt tokens, input and output move up a tier; cache prices have no tiers here.
    const big = { input: 300000, output: 1000, cacheRead: 0, cacheWrite: 0 }
    assert.equal(prices.usageCost(tiered.price, big).toFixed(4), ((300000 * 6 + 1000 * 22.5) / 1e6).toFixed(4))
    // No cache prices: cached tokens cost the input price.
    const plain = prices.modelInfo(catalog[1]).price
    assert.equal(prices.usageCost(plain, { input: 0, output: 0, cacheRead: 1000000, cacheWrite: 0 }), 1.25)
    assert.deepEqual(prices.modelInfo(catalog[2]), { context: 8000 })
  })

  test("spend: priced steps at ctrl's price, the others at the harness's cost", () => {
    const model = prices.modelInfo(catalog[1])
    const usage = { input: 1000000, output: 0, cacheRead: 0, cacheWrite: 0 }
    assert.equal(prices.spend([{ model, usage, cost: 9 }, { model: undefined, usage, cost: 0.5 }, { model: { context: 1 }, usage }]), 1.75)
  })

  test("the catalog is fetched without a key, kept in a file, and fetched again once a day old", async () => {
    const file = join(tmp, "model-prices.json")
    const clock = { now: 1000 }
    const fetched = []
    const fetch = async (url, init) => (fetched.push([String(url), init]), new Response(JSON.stringify({ data: catalog })))
    const p = new prices.ModelPrices(file, { fetch, now: () => clock.now })
    assert.equal(p.get("vercel", "acme/plain"), undefined)
    await p.refreshIfStale()
    assert.deepEqual(fetched, [["https://ai-gateway.vercel.sh/v1/models", undefined]])
    // AI Gateway's providers: opencode's own, ctrl's per key, fx's. Others have their own ids and prices.
    for (const provider of ["vercel", "ctrl-key_a", "gateway"]) assert.equal(p.get(provider, "acme/plain")?.context, 400000)
    assert.equal(p.get("anthropic", "acme/plain"), undefined)
    assert.equal(p.get("vercel", "acme/image"), undefined)
    const again = new prices.ModelPrices(file, { fetch, now: () => clock.now })
    assert.equal(again.get("vercel", "acme/tiered")?.context, 1000000)
    await again.refreshIfStale()
    assert.equal(fetched.length, 1)
    clock.now += 24 * 60 * 60_000
    await again.refreshIfStale()
    assert.equal(fetched.length, 2)
  })
})
