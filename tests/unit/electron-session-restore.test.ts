// Main-process session restore: the renderer asks by opaque id; main records only paths it saw the user open.
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const appEvent = { senderFrame: { url: "uniview://app/index.html" } };
const evilEvent = { senderFrame: { url: "https://evil.example/" } };
const fromApp = (e: any) => e?.senderFrame?.url === "uniview://app/index.html";
const unknownId = "0".repeat(32);

async function setup(dir: string, agentStore?: any, dialogPaths: string[] = []) {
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
    dialog: {
      showOpenDialog: async () =>
        dialogPaths.length ? { canceled: false, filePaths: dialogPaths } : { canceled: true, filePaths: [] },
    },
    BrowserWindow: { fromWebContents: () => null },
    home: () => dir,
    fromApp,
  });
  return { grants, sessions, handlers };
}

async function mediaController(grants: any, siblingPath: string) {
  // @ts-expect-error plain ESM module without types
  const { createMediaControllers } = await import("../../electron/main.mjs");
  return createMediaControllers({
    grants,
    appAgents: undefined,
    getFfmpeg: () => null,
    mediaFiles: {
      siblings: async () => [{ path: siblingPath, name: "clip.mp4", size: 5 }],
      sidecarSubtitles: async () => [],
    },
    dialog: {},
    BrowserWindow: { fromWebContents: () => null },
    fromApp,
  });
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

  it("never records a path the renderer supplies over IPC, so it cannot be restored", async () => {
    const { handlers, sessions } = await setup(dir);
    const opened = await handlers["uniview:open-path"](appEvent, secret);
    expect(opened.restoreId).toBeUndefined();
    await sessions.flush();
    await expect(readFile(join(dir, "userData", "session.json"), "utf8")).rejects.toThrow();

    await expect(handlers["uniview:session-restore"](appEvent, unknownId)).rejects.toThrow(
      /not part of a saved session/i
    );
    await expect(handlers["uniview:session-restore"](appEvent, secret)).rejects.toThrow(
      /not part of a saved session/i
    );
  });

  it("refuses a tampered renderer request that names a path or an id main never handed out", async () => {
    const { handlers } = await setup(dir);
    const restore = handlers["uniview:session-restore"];
    await expect(restore(appEvent, secret)).rejects.toThrow(/not part of a saved session/i);
    await expect(restore(appEvent, unknownId)).rejects.toThrow(/not part of a saved session/i);
    await expect(restore(appEvent, { path: secret })).rejects.toThrow(/not part of a saved session/i);
    // Unknown senders are refused before anything else, like every other channel.
    expect(() => restore(evilEvent, unknownId)).toThrow(/unknown sender/i);
  });

  it("restores a file the user picked in the dialog, across a relaunch, and only while it still exists", async () => {
    const first = await setup(dir, undefined, [doc]);
    const [opened] = await first.handlers["uniview:pick"](appEvent);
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

  it("records an OS drop handed over by the preload drop channel", async () => {
    const { handlers } = await setup(dir);
    const [opened] = await handlers["uniview:drop"](appEvent, [doc]);
    expect(opened.restoreId).toMatch(/^[0-9a-f]{32}$/);

    const restored = await handlers["uniview:session-restore"](appEvent, opened.restoreId);
    expect(restored).toMatchObject({ name: "doc.txt", path: doc, size: 5 });
  });

  it("refuses a drop with anything but a bounded list of paths", async () => {
    const { handlers } = await setup(dir);
    await expect(handlers["uniview:drop"](appEvent, doc)).rejects.toThrow(/invalid paths/i);
    await expect(handlers["uniview:drop"](appEvent, [42])).rejects.toThrow(/invalid path/i);
  });

  it("never records a file an agent was granted", async () => {
    // @ts-expect-error plain ESM module without types
    const { AgentGrantStore } = await import("../../electron/lib/agent-paths.mjs");
    const agent = new AgentGrantStore();
    agent.grant(agent.openScope(), { handle: undefined, canonical: secret, size: 10 });
    const { handlers, sessions } = await setup(dir, agent, [secret, doc]);

    const files = await handlers["uniview:pick"](appEvent);
    expect(files.find((f: any) => f.path === secret)?.restoreId).toBeUndefined();
    expect(files.find((f: any) => f.path === doc)?.restoreId).toBeTruthy();
    await sessions.flush();

    const record = await readFile(join(dir, "userData", "session.json"), "utf8");
    expect(record).toContain("doc.txt");
    expect(record).not.toContain("secret.txt");
  });

  it("reports session ids whose files no longer exist without granting anything", async () => {
    const { handlers, grants } = await setup(dir, undefined, [doc]);
    const [opened] = await handlers["uniview:pick"](appEvent);

    const missing = await handlers["uniview:session-missing"](appEvent, [opened.restoreId, unknownId]);
    expect(missing).toEqual([unknownId]);

    await rm(doc);
    expect(await handlers["uniview:session-missing"](appEvent, [opened.restoreId])).toEqual([opened.restoreId]);
    expect(await handlers["uniview:session-missing"](appEvent, { id: opened.restoreId })).toEqual([]);
    expect(grants.get(opened.token)?.path).toBe(doc);
  });

  it("records a media sibling opened as a tab from a trusted file, never from a renderer-named path", async () => {
    const sibling = join(dir, "clip.mp4");
    const otherSibling = join(dir, "other.mp4");
    const namedPath = join(dir, "named.txt");
    await writeFile(sibling, "video");
    await writeFile(otherSibling, "video");
    await writeFile(namedPath, "named");
    const { handlers, grants, sessions } = await setup(dir, undefined, [doc]);
    const [anchor] = await handlers["uniview:pick"](appEvent);

    const ctrl = await mediaController(grants, sibling);
    const [listed] = await ctrl.handlers["media:siblings"](appEvent, anchor.token);
    expect(listed.recordable).toBe(true);
    const id = await handlers["uniview:record-tab"](appEvent, listed.token);
    expect(await sessions.resolve(id)).toBe(sibling);

    // A file the renderer merely named over open-path stays untrusted, so it cannot be recorded.
    const named = await handlers["uniview:open-path"](appEvent, namedPath);
    await expect(handlers["uniview:record-tab"](appEvent, named.token)).rejects.toThrow(/not a file/i);

    // Its siblings are not recordable either: the anchor grant itself is untrusted.
    const ctrl2 = await mediaController(grants, otherSibling);
    const [namedSibling] = await ctrl2.handlers["media:siblings"](appEvent, named.token);
    expect(namedSibling.recordable).toBeUndefined();
    await expect(handlers["uniview:record-tab"](appEvent, namedSibling.token)).rejects.toThrow(/not a file/i);
  });

  it("does not record a sibling of an untrusted path when the sibling was already granted by name", async () => {
    const sibling = join(dir, "clip.mp4");
    await writeFile(sibling, "video");
    const { handlers, grants } = await setup(dir);
    const named = await handlers["uniview:open-path"](appEvent, sibling);
    expect(named.restoreId).toBeUndefined();

    const ctrl = await mediaController(grants, sibling);
    const [listed] = await ctrl.handlers["media:siblings"](appEvent, named.token);
    expect(listed.recordable).toBeUndefined();
    await expect(handlers["uniview:record-tab"](appEvent, listed.token)).rejects.toThrow(/not a file/i);
    await expect(stat(join(dir, "userData", "session.json"))).rejects.toThrow();
  });
});
