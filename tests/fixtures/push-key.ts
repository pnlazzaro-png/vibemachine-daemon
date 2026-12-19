// These tests sign requests to an in-memory transport or a loopback server.
// Use a throwaway key in this test worker, even if the Mac has a real one.
import { generateKeyPairSync } from "node:crypto";
import { config } from "../../src/config.js";

if (!process.env.NODE_TEST_CONTEXT) throw new Error("Temporary push signing is only for node:test");
const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
process.env.APNS_KEY = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
Object.assign(config.apns, { keyId: "TESTKEY001", teamId: "TESTTEAM01", keyPath: "" });
