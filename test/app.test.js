import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { checkRequestOrigin } from "../server/app.js";

const PORT = 3000;
const ALLOWED = { allowed: true };

describe("checkRequestOrigin", () => {
    it("allows localhost and 127.0.0.1 on the right port for GET without Origin", () => {
        for (const host of [`localhost:${PORT}`, `127.0.0.1:${PORT}`, `LOCALHOST:${PORT}`]) {
            assert.deepEqual(checkRequestOrigin({ method: "GET", host, origin: undefined }, PORT), ALLOWED);
        }
    });

    it("allows HEAD and OPTIONS without Origin", () => {
        for (const method of ["HEAD", "OPTIONS"]) {
            assert.deepEqual(checkRequestOrigin({ method, host: `localhost:${PORT}`, origin: undefined }, PORT), ALLOWED);
        }
    });

    it("refuses a wrong, missing or portless Host (DNS rebinding)", () => {
        const hosts = ["evil.example", `evil.example:${PORT}`, "localhost", "localhost:3001", `127.0.0.2:${PORT}`,
            `localhost.evil.example:${PORT}`, `[::1]:${PORT}`, "", undefined];
        for (const host of hosts) {
            assert.deepEqual(
                checkRequestOrigin({ method: "GET", host, origin: undefined }, PORT),
                { allowed: false, reason: "Unexpected Host header." },
                `host ${host}`
            );
        }
    });

    it("refuses a wrong Host even with a matching Origin", () => {
        const verdict = checkRequestOrigin({ method: "POST", host: "evil.example", origin: `http://localhost:${PORT}` }, PORT);
        assert.equal(verdict.allowed, false);
    });

    it("uses the configured port", () => {
        assert.equal(checkRequestOrigin({ method: "GET", host: "localhost:8080", origin: undefined }, 8080).allowed, true);
        assert.equal(checkRequestOrigin({ method: "GET", host: `localhost:${PORT}`, origin: undefined }, 8080).allowed, false);
    });

    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        it(`${method} with the app's own Origin is allowed`, () => {
            for (const host of [`localhost:${PORT}`, `127.0.0.1:${PORT}`]) {
                assert.deepEqual(checkRequestOrigin({ method, host, origin: `http://${host}` }, PORT), ALLOWED);
            }
        });

        it(`${method} without Origin is refused`, () => {
            assert.deepEqual(
                checkRequestOrigin({ method, host: `localhost:${PORT}`, origin: undefined }, PORT),
                { allowed: false, reason: "Cross-origin request refused." }
            );
        });

        it(`${method} with a foreign or malformed Origin is refused`, () => {
            const origins = ["http://evil.example", `http://evil.example:${PORT}`, "null", "", `https://localhost:${PORT}`,
                `http://localhost:${PORT}/`, `http://localhost:${PORT}.evil.example`, "http://localhost:3001"];
            for (const origin of origins) {
                assert.equal(checkRequestOrigin({ method, host: `localhost:${PORT}`, origin }, PORT).allowed, false, `origin ${origin}`);
            }
        });
    }

    it("accepts the other loopback origin for a request addressed to localhost", () => {
        // Both aliases are our own; documented by the code as allowed.
        assert.equal(checkRequestOrigin({ method: "POST", host: `localhost:${PORT}`, origin: `http://127.0.0.1:${PORT}` }, PORT).allowed, true);
    });

    it("checks the Origin of lowercase state-changing method names too", () => {
        assert.equal(checkRequestOrigin({ method: "post", host: `localhost:${PORT}`, origin: undefined }, PORT).allowed, false);
    });
});
