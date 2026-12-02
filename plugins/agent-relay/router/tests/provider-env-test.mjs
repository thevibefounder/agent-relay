import assert from "node:assert/strict";
import { providerEnvironment } from "../src/provider-env.mjs";
const env = providerEnvironment({ HOME: "/fixture", PATH: "/bin", LANG: "en_US.UTF-8", AWS_SECRET_ACCESS_KEY: "dummy", ANTHROPIC_API_KEY: "dummy", OPENAI_API_KEY: "dummy", AGENT_RELAY_FAKE_CAPTURE: "dummy" }, 2);
assert.deepEqual(env, { HOME: "/fixture", PATH: "/bin", LANG: "en_US.UTF-8", AGENT_RELAY_DEPTH: "2", AGENT_ROUTER_DEPTH: "2" });
assert.equal(Object.values(env).includes("dummy"), false);
console.log("PASS provider environment excludes unrelated sentinel values");
