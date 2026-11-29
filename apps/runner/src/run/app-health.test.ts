import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseLsofListeningPorts, pinnedPortFromCommand } from "./app-health";

/**
 * A start command that pins its own port ignores the free port Sentra assigns. The parser is pure, so
 * every framework style is covered without spawning a process.
 */

describe("pinnedPortFromCommand", () => {
  it("reads PORT from a plain env assignment before react-scripts", () => {
    assert.equal(pinnedPortFromCommand({ command: "PORT=4100 react-scripts start" }), 4100);
  });

  it("reads PORT behind cross-env", () => {
    assert.equal(pinnedPortFromCommand({ command: "cross-env PORT=4100 react-scripts start" }), 4100);
  });

  it("reads the Vite --port flag in both forms", () => {
    assert.equal(pinnedPortFromCommand({ command: "vite --port 4100" }), 4100);
    assert.equal(pinnedPortFromCommand({ command: "vite --port=4100" }), 4100);
  });

  it("reads the Next.js short and long port flags", () => {
    assert.equal(pinnedPortFromCommand({ command: "next dev -p 4100" }), 4100);
    assert.equal(pinnedPortFromCommand({ command: "next dev --port 4100" }), 4100);
  });

  it("returns null for a command that takes the port Sentra assigns", () => {
    assert.equal(pinnedPortFromCommand({ command: "npm run dev -- --port {port} --strictPort" }), null);
    assert.equal(pinnedPortFromCommand({ command: "npm run dev" }), null);
    assert.equal(pinnedPortFromCommand({ command: "vite --strictPort" }), null);
  });

  it("ignores an out-of-range port", () => {
    assert.equal(pinnedPortFromCommand({ command: "PORT=0 react-scripts start" }), null);
    assert.equal(pinnedPortFromCommand({ command: "vite --port 70000" }), null);
  });
});

describe("parseLsofListeningPorts", () => {
  it("keeps one entry per listening port, with or without the LISTEN suffix", () => {
    const text = [
      "COMMAND   PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME",
      "node    7101 user   23u  IPv4 0x1234      0t0  TCP 127.0.0.1:4100 (LISTEN)",
      "node    7102 user   24u  IPv6 0x5678      0t0  TCP [::1]:4100 (LISTEN)",
      "node    7103 user   25u  IPv4 0x9abc      0t0  TCP *:5291",
    ].join("\n");
    assert.deepEqual(parseLsofListeningPorts({ text }), [4100, 5291]);
  });

  it("returns an empty list when nothing listens", () => {
    assert.deepEqual(parseLsofListeningPorts({ text: "" }), []);
    assert.deepEqual(parseLsofListeningPorts({ text: "COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME" }), []);
  });
});
