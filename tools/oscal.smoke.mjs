// tools/oscal.smoke.mjs — no fs, no network.
// Known-answer tests for the UUIDv5 the OSCAL export mints. `--check` compares
// the generator with itself, so it cannot catch a wrong UUID algorithm; this can.
import assert from "node:assert/strict";
import { uuidv5 } from "./oscal.mjs";

const DNS = "6ba7b810-9dad-11d1-80b4-00c04fd430c8"; // RFC 9562 Appendix A namespace

// RFC 9562 Appendix A.4 test vector: v5 of "www.example.com" in the DNS namespace.
assert.equal(uuidv5("www.example.com", DNS), "2ed6657d-e927-568b-95e1-2665a8aea6a2");

// The fixed namespace the tool uses is the v5 of the repo URL in the DNS namespace.
assert.equal(uuidv5("https://github.com/dekimuhq/regulation-as-code", DNS), "c120ee55-98df-5140-b539-cf95423da834");

// Version and variant bits, as OSCAL's uuid pattern requires (v4 or v5 only).
assert.match(uuidv5("x"), /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

console.log("[oscal.smoke] OK");
