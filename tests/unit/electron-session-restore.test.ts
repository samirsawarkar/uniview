// Main-process session restore: the renderer asks by opaque id; main re-grants only what it recorded itself.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const appEvent = { senderFrame: { url: "uniview://app/index.html" } };
const evilEvent = { senderFrame: { url: "https://evil.example/" } };
const fromApp = (e: any) => e?.senderFrame?.url === "uniview://app/index.html";

async function setup(dir: string, agentStore?: any) {
  // @ts-expect-error plain ESM module without types
  const { GrantStore } = await import("../../electron/lib/core.mjs");
  // @ts-expect-error plain ESM module without types
  const { createSessionStore } = await import("../../electron/lib/session-store.mjs");
  // @ts-expect-error plain ESM module without types
  const { createFileOpenHandlers } = await import("../../electron/main.mjs");
  const grants = new GrantStore();
  const sessions = createSessionStore({ file: join(dir, "userData", "session.json") });
  const { handlers } = createFileOpenHandlers({
    grants,
    sessions,
    isAgentPath: async (p: string) => Boolean(agentStore?.hasPath(p)),
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    BrowserWindow: { fromWebContents: () => null },
    home: () => dir,
    fromApp,
  });
  return { grants, sessions, handlers };
}

describe("main process session restore", () => {
  let dir: string;
  let secret: string;
  let doc: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(os.tmpdir(), "uniview-session-"));
    secret = join(dir, "secret.txt");
    doc = join(dir, "doc.txt");
    await writeFile(secret, "top secret");
    await writeFile(doc, "hello");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("refuses a tampered renderer request that names a path or an id main never handed out", async () => {
    const { handlers } = await setup(dir);
    const restore = handlers["uniview:session-restore"];
    await expect(restore(appEvent, secret)).rejects.toThrow(/not part of a saved session/i);
    await expect(restore(appEvent, "0".repeat(32))).rejects.toThrow(/not part of a saved session/i);
    await expect(restore(appEvent, { path: secret })).rejects.toThrow(/not part of a saved session/i);
    // Unknown senders are refused before anything else, like every other channel.
    expect(() => restore(evilEvent, "0".repeat(32))).toThrow(/unknown sender/i);
  });

  it("restores a file the user opened, across a relaunch, and only while it still exists", async () => {
    const first = await setup(dir);
    const opened = await first.handlers["uniview:open-path"](appEvent, doc);
    expect(opened.restoreId).toMatch(/^[0-9a-f]{32}$/);
    await first.sessions.flush();

    // A fresh main process (new grants, new store instance) reading the same userData record.
    const second = await setup(dir);
    const restored = await second.handlers["uniview:session-restore"](appEvent, opened.restoreId);
    expect(restored).toMatchObject({ name: "doc.txt", path: doc, size: 5, restoreId: opened.restoreId });
    expect(second.grants.get(restored.token)?.path).toBe(doc);

    await rm(doc);
    await expect(second.handlers["uniview:session-restore"](appEvent, opened.restoreId)).rejects.toThrow();
  });

  it("never records a file an agent was granted", async () => {
    // @ts-expect-error plain ESM module without types
    const { AgentGrantStore } = await import("../../electron/lib/agent-paths.mjs");
    const agent = new AgentGrantStore();
    agent.grant(agent.openScope(), { handle: undefined, canonical: secret, size: 10 });
    const { handlers, sessions } = await setup(dir, agent);

    const viaAgentPath = await handlers["uniview:open-path"](appEvent, secret);
    expect(viaAgentPath.restoreId).toBeUndefined();
    const mine = await handlers["uniview:open-path"](appEvent, doc);
    expect(mine.restoreId).toBeTruthy();
    await sessions.flush();

    const record = await readFile(join(dir, "userData", "session.json"), "utf8");
    expect(record).toContain("doc.txt");
    expect(record).not.toContain("secret.txt");
  });
});
