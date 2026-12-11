// Main-process file opens: the renderer names files only by opaque ids main handed out.
process.env.TEMP = "I:\\AES\\Temp";
process.env.TMP = "I:\\AES\\Temp";

import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const appEvent = { senderFrame: { url: "uniview://app/index.html" } };
const windowEvent = (id: number) => ({ sender: { id }, senderFrame: { url: "uniview://app/index.html" } });
const evilEvent = { senderFrame: { url: "https://evil.example/" } };
const fromApp = (e: any) => e?.senderFrame?.url === "uniview://app/index.html";
const unknownId = "0".repeat(32);
const UNC = "\\\\server\\share\\doc.txt";

async function setup(
  dir: string,
  agentStore?: any,
  dialogPaths: string[] = [],
  statFile?: (path: string) => Promise<any>
) {
  // @ts-expect-error plain ESM module without types
  const { GrantStore } = await import("../../electron/lib/core.mjs");
  // @ts-expect-error plain ESM module without types
  const { createSessionStore } = await import("../../electron/lib/session-store.mjs");
  // @ts-expect-error plain ESM module without types
  const { createFileOpenHandlers } = await import("../../electron/main.mjs");
  const grants = new GrantStore();
  const sessions = createSessionStore({ file: join(dir, "userData", "session.json") });
  const fileOpen = createFileOpenHandlers({
    grants,
    sessions,
    isAgentPath: async (p: string) => Boolean(agentStore?.hasPath(p)),
    dialog: {
      showOpenDialog: async () =>
        dialogPaths.length ? { canceled: false, filePaths: dialogPaths } : { canceled: true, filePaths: [] },
    },
    BrowserWindow: { fromWebContents: () => null },
    ...(statFile ? { statFile } : {}),
    fromApp,
  });
  return { grants, sessions, handlers: fileOpen.handlers, userOpened: fileOpen.userOpened };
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

describe("main process file opens", () => {
  let dir: string;
  let secret: string;
  let doc: string;

  beforeEach(async () => {
    await mkdir(process.env.TEMP!, { recursive: true });
    dir = await mkdtemp(join(process.env.TEMP!, "uniview-session-"));
    secret = join(dir, "secret.txt");
    doc = join(dir, "doc.txt");
    await writeFile(secret, "top secret");
    await writeFile(doc, "hello");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("has no channel that grants a renderer-named path", async () => {
    const { handlers } = await setup(dir);
    expect(handlers["uniview:open-path"]).toBeUndefined();
  });

  it("refuses a tampered request that names a path or an id main never handed out", async () => {
    const { handlers } = await setup(dir);
    const openRecent = handlers["uniview:open-recent"];
    await expect(openRecent(appEvent, secret)).rejects.toThrow(/not part of a saved session/i);
    await expect(openRecent(appEvent, unknownId)).rejects.toThrow(/not part of a saved session/i);
    await expect(openRecent(appEvent, { path: secret })).rejects.toThrow(/not part of a saved session/i);
    // Unknown senders are refused before anything else, like every other channel.
    expect(() => openRecent(evilEvent, unknownId)).toThrow(/unknown sender/i);
  });

  it("opens a recorded file by its recents id; an unknown id is refused", async () => {
    const first = await setup(dir, undefined, [doc]);
    const [opened] = await first.handlers["uniview:pick"](appEvent);
    expect(opened.restoreId).toMatch(/^[0-9a-f]{32}$/);

    const recent = await first.handlers["uniview:open-recent"](appEvent, opened.restoreId);
    expect(recent).toMatchObject({ name: "doc.txt", path: doc, size: 5, restoreId: opened.restoreId });
    await expect(first.handlers["uniview:open-recent"](appEvent, unknownId)).rejects.toThrow(
      /not part of a saved session/i
    );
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

    const restored = await handlers["uniview:open-recent"](appEvent, opened.restoreId);
    expect(restored).toMatchObject({ name: "doc.txt", path: doc, size: 5 });
  });

  it("refuses a drop with anything but a bounded list of paths", async () => {
    const { handlers } = await setup(dir);
    await expect(handlers["uniview:drop"](appEvent, doc)).rejects.toThrow(/invalid paths/i);
    await expect(handlers["uniview:drop"](appEvent, [42])).rejects.toThrow(/invalid path/i);
    await expect(handlers["uniview:drop"](appEvent, [])).rejects.toThrow(/invalid paths/i);
  });

  it.skipIf(process.platform !== "win32")(
    "refuses a UNC path from the drop/preload channel but keeps one the user chose in the dialog or argv",
    async () => {
      const fakeStat = async (p: string) =>
        p === UNC ? { isFile: () => true, size: 5 } : stat(p);
      const { handlers, userOpened } = await setup(dir, undefined, [UNC], fakeStat);

      // A compromised page can only hand File handles to the preload; a UNC path there is refused.
      await expect(handlers["uniview:drop"](appEvent, [UNC])).rejects.toThrow(/network paths/i);

      // The Open dialog and argv/open-with are main-originated user actions, so they still work.
      const [picked] = await handlers["uniview:pick"](appEvent);
      expect(picked).toMatchObject({ path: UNC, restoreId: expect.stringMatching(/^[0-9a-f]{32}$/) });
      const restored = await handlers["uniview:open-recent"](appEvent, picked.restoreId);
      expect(restored.path).toBe(UNC);

      const fromArgv = await userOpened(UNC);
      expect(fromArgv.restoreId).toBeTruthy();
    }
  );

  it("openFile resolves a real File path inside the preload and refuses a page-built File", async () => {
    const { handlers } = await setup(dir);
    const src = await readFile(resolve(__dirname, "../../electron/preload.cjs"), "utf8");
    const calls: any[][] = [];
    let exposed: any;
    const realFile = new File(["hello"], "doc.txt");
    const fakeFile = new File(["evil"], "secret.txt");
    const fakeElectron = {
      contextBridge: { exposeInMainWorld: (_n: string, api: any) => (exposed = api) },
      ipcRenderer: {
        on() {},
        send() {},
        invoke: async (channel: string, ...args: any[]) => {
          calls.push([channel, ...args]);
          return handlers[channel](appEvent, ...args);
        },
      },
      // Electron returns "" for a File built in JS; only a File the OS made has a disk path.
      webUtils: { getPathForFile: (file: any) => (file === realFile ? doc : "") },
    };
    new Function("require", src)(() => fakeElectron);

    await expect(exposed.openFile(fakeFile)).rejects.toThrow(/invalid paths/i);
    expect(calls.at(-1)).toEqual(["uniview:drop", []]);
    // A string is not a File: the isolated resolver refuses it rather than treating it as a path.
    await expect(exposed.openFile(secret)).rejects.toThrow(/invalid paths/i);
    expect(calls.at(-1)).toEqual(["uniview:drop", []]);

    const [opened] = await exposed.openFile(realFile);
    expect(opened).toMatchObject({ name: "doc.txt", path: doc, size: 5 });
    expect(opened.restoreId).toMatch(/^[0-9a-f]{32}$/);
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

  it("never records an agent-granted path even when a trusted sibling listing names it", async () => {
    // @ts-expect-error plain ESM module without types
    const { AgentGrantStore } = await import("../../electron/lib/agent-paths.mjs");
    const agent = new AgentGrantStore();
    agent.grant(agent.openScope(), { handle: undefined, canonical: secret, size: 10 });
    const { handlers, grants, sessions } = await setup(dir, agent, [doc]);

    // A file the user did pick can anchor a sibling listing that names the agent's file.
    const [anchor] = await handlers["uniview:pick"](appEvent);
    expect(anchor.path).toBe(doc);
    const ctrl = await mediaController(grants, secret);
    const [listed] = await ctrl.handlers["media:siblings"](appEvent, anchor.token);
    expect(listed.sibling).toBe(true);

    await expect(handlers["uniview:open-token"](appEvent, listed.token)).rejects.toThrow(/not a file/i);
    await sessions.flush();
    const record = await readFile(join(dir, "userData", "session.json"), "utf8");
    expect(record).toContain("doc.txt");
    expect(record).not.toContain("secret.txt");
  });

  it("binds a restore id to the window that first restores it", async () => {
    const first = await setup(dir, undefined, [doc]);
    const [opened] = await first.handlers["uniview:pick"](windowEvent(1));
    const restore = first.handlers["uniview:session-restore"];

    await expect(restore(windowEvent(2), opened.restoreId)).rejects.toThrow(/not part of a saved session/i);
    const restored = await restore(windowEvent(1), opened.restoreId);
    expect(restored).toMatchObject({ name: "doc.txt", path: doc, restoreId: opened.restoreId });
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

  it("records a media sibling only after the user opens it, never from the listing", async () => {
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
    // Listing gives the renderer a token but does not record anything by itself.
    expect(listed.sibling).toBe(true);
    await sessions.flush();
    expect(await readFile(join(dir, "userData", "session.json"), "utf8")).not.toContain("clip.mp4");

    // Opening the sibling as a tab is the user navigating to it; main confirms its provenance and records it.
    const opened = await handlers["uniview:open-token"](appEvent, listed.token);
    expect(opened.restoreId).toMatch(/^[0-9a-f]{32}$/);
    expect(await sessions.resolve(opened.restoreId)).toBe(sibling);

    // A grant the renderer never earned over a user channel is untrusted, so it cannot be recorded.
    const named = { token: grants.grant(namedPath, 5), path: namedPath, size: 5 };
    await expect(handlers["uniview:open-token"](appEvent, named.token)).rejects.toThrow(/not a file/i);

    // Its siblings cannot be confirmed either: the anchor grant itself is untrusted.
    const ctrl2 = await mediaController(grants, otherSibling);
    const [namedSibling] = await ctrl2.handlers["media:siblings"](appEvent, named.token);
    expect(namedSibling.sibling).toBeUndefined();
    await expect(handlers["uniview:open-token"](appEvent, namedSibling.token)).rejects.toThrow(/not a file/i);
  });

  it("does not record a sibling of an untrusted grant when the sibling was already granted by name", async () => {
    const sibling = join(dir, "clip.mp4");
    await writeFile(sibling, "video");
    const { handlers, grants } = await setup(dir);
    const named = { token: grants.grant(sibling, 5), path: sibling, size: 5 };

    const ctrl = await mediaController(grants, sibling);
    const [listed] = await ctrl.handlers["media:siblings"](appEvent, named.token);
    expect(listed.sibling).toBeUndefined();
    await expect(handlers["uniview:open-token"](appEvent, listed.token)).rejects.toThrow(/not a file/i);
    await expect(stat(join(dir, "userData", "session.json"))).rejects.toThrow();
  });
});
