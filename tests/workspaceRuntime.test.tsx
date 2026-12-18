// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({
  config: {
    version: 1,
    sources: [{ id: "notes", label: "Notes", path: "/private/notes.md", view: "markdown" }],
  },
  readConfigFailures: 0,
  writeError: undefined as string | undefined,
  metadataByRoot: {} as Partial<Record<string, Array<{ id: string; label: string; view: "markdown" | "markdown-tabs" | "table" | "table-tabs" }>>>,
  snapshotsByRoot: {} as Partial<Record<string, Record<string, { contents: string; updatedAt: number }>>>,
  delayedSource: undefined as Promise<{ contents: string; updatedAt: number }> | undefined,
  pendingMetadataByRoot: {} as Partial<Record<string, Promise<Array<{ id: string; label: string; view: "markdown" | "markdown-tabs" | "table" | "table-tabs" }>>>>,
  pendingWatchByRoot: {} as Partial<Record<string, Promise<void>>>,
  metadataErrorRoots: new Set<string>(),
  sourceChangeListeners: [] as Array<(event: { payload: { root: string; configFile: string; source: string } }) => void>,
}));

const invoke = vi.hoisted(() => vi.fn(async (command: string, args?: Record<string, unknown>) => {
  if (command === "read_configured_markdown_sources") {
    const root = String(args?.workspaceRoot ?? "");
    if (host.metadataErrorRoots.has(root)) throw new Error("Folder access denied");
    if (host.pendingMetadataByRoot[root]) return host.pendingMetadataByRoot[root];
    if (host.metadataByRoot[root]) return host.metadataByRoot[root];
    return host.config.sources.map(({ id, label, view }) => ({ id, label, view }));
  }
  if (command === "read_configured_markdown_source") {
    const root = String(args?.workspaceRoot ?? "");
    const source = String(args?.source ?? "");
    if (source === "other" && host.delayedSource) return host.delayedSource;
    return host.snapshotsByRoot[root]?.[source] ?? { contents: "# Notes", updatedAt: 1 };
  }
  if (command === "start_configured_markdown_watch") {
    const root = String(args?.workspaceRoot ?? "");
    return host.pendingWatchByRoot[root] ?? undefined;
  }
  if (command === "read_configured_markdown_config") {
    if (host.readConfigFailures > 0) {
      host.readConfigFailures -= 1;
      throw new Error("Documents access expired");
    }
    return structuredClone(host.config);
  }
  if (command === "write_configured_markdown_config") {
    if (host.writeError) throw new Error(host.writeError);
    host.config = structuredClone(args?.config as typeof host.config);
    return structuredClone(host.config);
  }
  throw new Error(`Unexpected command: ${command}`);
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_event: string, callback: (event: { payload: { root: string; configFile: string; source: string } }) => void) => {
    host.sourceChangeListeners.push(callback);
    return () => { host.sourceChangeListeners = host.sourceChangeListeners.filter((listener) => listener !== callback); };
  }),
}));

import { WorkshopToolView } from "../src/index.js";

async function renderConnected() {
  const requestWorkspaceRoot = vi.fn();
  render(<WorkshopToolView workspaceRoot="/private/slate" requestWorkspaceRoot={requestWorkspaceRoot} />);
  await screen.findByRole("button", { name: "Manage documents" });
  return requestWorkspaceRoot;
}

describe("connected Slate workspace controls", () => {
  beforeEach(() => {
    window.localStorage.clear();
    Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
    host.config = {
      version: 1,
      sources: [{ id: "notes", label: "Notes", path: "/private/notes.md", view: "markdown" }],
    };
    host.readConfigFailures = 0;
    host.writeError = undefined;
    host.metadataByRoot = {};
    host.snapshotsByRoot = {};
    host.delayedSource = undefined;
    host.pendingMetadataByRoot = {};
    host.pendingWatchByRoot = {};
    host.metadataErrorRoots.clear();
    host.sourceChangeListeners = [];
    invoke.mockClear();
  });
  afterEach(() => {
    cleanup();
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  });

  function launch(other: string, notes = "# Overview\n# 📦 — dELIVERIES\nParcel") {
    host.metadataByRoot["/sample"] = [
      { id: "notes", label: "Notes", view: "markdown-tabs" },
      { id: "other", label: "Other", view: "table-tabs" },
      { id: "plain", label: "Plain", view: "markdown" },
    ];
    host.snapshotsByRoot["/sample"] = {
      notes: { contents: notes, updatedAt: 1 },
      other: { contents: other, updatedAt: 1 },
      plain: { contents: "# Deliveries", updatedAt: 1 },
    };
    render(<WorkshopToolView initialSection="Deliveries" workspaceRoot="/sample" requestWorkspaceRoot={vi.fn()} />);
  }

  it("opens a unique decorated tab once with no extra reads", async () => {
    launch("# Other");
    expect((await screen.findByRole("tab", { name: /deliveries/i })).getAttribute("aria-selected")).toBe("true");
    expect(invoke.mock.calls.filter(([command]) => command === "read_configured_markdown_source")).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: /‹ Slate/ }));
    fireEvent.click(screen.getByRole("button", { name: "Open Notes" }));
    expect(screen.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")).toBe("true");
  });

  it.each([
    ["# Deliveries", "# Deliveries", "More than one"],
    ["# Other", "# Deliveries\n# 📦 Deliveries", "More than one"],
    ["# Other", "# Past deliveries\n## Deliveries\n# Deliveries soon", "couldn't find"],
  ])("leaves the picker available for %s and %s", async (other, notes, message) => {
    launch(other, notes);
    expect((await screen.findByRole("alert")).textContent).toContain(message);
    expect(screen.getByRole("button", { name: "Open Notes" })).toBeTruthy();
  });

  it.each(["navigate", "fail", "duplicate"])("waits for slow reads and respects %s", async (action) => {
    let finish!: () => void;
    host.delayedSource = new Promise((resolve, reject) => {
      finish = () => action === "fail" ? reject(new Error("unavailable")) :
        resolve({ contents: action === "duplicate" ? "# Deliveries" : "# Other", updatedAt: 1 });
    });
    launch("");
    const open = await screen.findByRole("button", { name: "Open Notes" });
    if (action === "navigate") {
      fireEvent.click(open);
      fireEvent.click(screen.getByRole("button", { name: /‹ Slate/ }));
    }
    finish();
    await waitFor(() => expect(host.sourceChangeListeners).toHaveLength(1));
    expect(screen.getByRole("button", { name: "Open Notes" })).toBeTruthy();
    if (action === "navigate") expect(screen.queryByRole("alert")).toBeNull();
    else expect(screen.getByText(action === "fail" ? /couldn't check/ : /More than one/)).toBeTruthy();
  });

  it("acknowledges a folder request while waiting for the host to apply it", () => {
    render(<WorkshopToolView requestWorkspaceRoot={() => ({ ok: true })} />);
    fireEvent.change(screen.getByLabelText("Folder containing slate.config.json"), { target: { value: "/private/slate" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect folder" }));

    expect(screen.getByRole("status").textContent).toContain("Folder selected");
    expect(screen.getByRole("button", { name: "Connecting…" }).hasAttribute("disabled")).toBe(true);
  });

  it("submits the folder path through the setup form", () => {
    const requestWorkspaceRoot = vi.fn(() => ({ ok: true } as const));
    render(<WorkshopToolView requestWorkspaceRoot={requestWorkspaceRoot} />);
    const input = screen.getByLabelText("Folder containing slate.config.json");
    fireEvent.change(input, { target: { value: "/private/slate" } });

    expect(input.closest("form")).not.toBeNull();
    fireEvent.submit(input.closest("form")!);

    expect(requestWorkspaceRoot).toHaveBeenCalledWith("/private/slate");
    expect(screen.getByRole("status").textContent).toContain("Folder selected");
  });

  it("asks Workshop to browse for a folder and connects the selected root", async () => {
    const requestWorkspaceRoot = vi.fn();
    function HostHarness() {
      const [root, setRoot] = useState<string>();
      requestWorkspaceRoot.mockImplementation((requested?: string) => {
        setRoot(requested);
        return { ok: true } as const;
      });
      return <WorkshopToolView workspaceRoot={root} requestWorkspaceRoot={requestWorkspaceRoot} browseWorkspaceRoot={() => ({ ok: true, root: "/private/browsed-slate" })} />;
    }
    render(<HostHarness />);

    fireEvent.click(screen.getByRole("button", { name: "Browse for Slate folder" }));

    expect(requestWorkspaceRoot).not.toHaveBeenCalled();
    expect((await screen.findByRole("status")).textContent).toContain("Folder selected");
    expect((screen.getByLabelText("Folder containing slate.config.json") as HTMLInputElement).value).toBe("/private/browsed-slate");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Connect folder" })));
    fireEvent.click(screen.getByRole("button", { name: "Connect folder" }));

    expect(requestWorkspaceRoot).toHaveBeenCalledWith("/private/browsed-slate");
    expect((await screen.findByRole("status")).textContent).toContain("Slate folder connected");
    expect(await screen.findByRole("button", { name: "Manage documents" })).toBeTruthy();
  });

  it("returns to the editable setup when folder browsing is canceled", async () => {
    let finishBrowse: (() => void) | undefined;
    const browseWorkspaceRoot = vi.fn(() => new Promise<void>((resolve) => { finishBrowse = resolve; }));
    render(<WorkshopToolView requestWorkspaceRoot={() => ({ ok: true })} browseWorkspaceRoot={browseWorkspaceRoot} />);

    fireEvent.click(screen.getByRole("button", { name: "Browse for Slate folder" }));
    expect(screen.getByRole("status").textContent).toContain("Opening folder browser");
    expect(screen.getByRole("button", { name: "Browsing…" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "Connect folder" }).hasAttribute("disabled")).toBe(true);

    finishBrowse?.();
    await waitFor(() => expect(screen.getByRole("button", { name: "Browse for Slate folder" }).hasAttribute("disabled")).toBe(false));
    expect(screen.queryByRole("alert")).toBeNull();
    expect((screen.getByLabelText("Folder containing slate.config.json") as HTMLInputElement).hasAttribute("disabled")).toBe(false);
  });

  it("keeps the typed path when Workshop cannot browse for a folder", async () => {
    const browseWorkspaceRoot = vi.fn(() => ({ ok: false, message: "Workshop couldn't open the folder browser." } as const));
    render(<WorkshopToolView requestWorkspaceRoot={() => ({ ok: true })} browseWorkspaceRoot={browseWorkspaceRoot} />);
    fireEvent.change(screen.getByLabelText("Folder containing slate.config.json"), { target: { value: "/private/draft" } });

    fireEvent.click(screen.getByRole("button", { name: "Browse for Slate folder" }));

    expect((await screen.findByRole("alert")).textContent).toContain("couldn't open the folder browser");
    expect((screen.getByLabelText("Folder containing slate.config.json") as HTMLInputElement).value).toBe("/private/draft");
    expect(screen.getByRole("button", { name: "Browse for Slate folder" }).hasAttribute("disabled")).toBe(false);
  });

  it("keeps the setup editable when Workshop rejects the folder", () => {
    render(<WorkshopToolView requestWorkspaceRoot={() => ({ ok: false, message: "That folder is unavailable." })} />);
    fireEvent.change(screen.getByLabelText("Folder containing slate.config.json"), { target: { value: "/private/missing" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect folder" }));

    expect(screen.getByRole("alert").textContent).toContain("That folder is unavailable.");
    expect(screen.getByRole("button", { name: "Connect folder" }).hasAttribute("disabled")).toBe(false);
    expect((screen.getByLabelText("Folder containing slate.config.json") as HTMLInputElement).value).toBe("/private/missing");
  });

  it("confirms the connection after Workshop applies the selected folder", async () => {
    function HostHarness() {
      const [root, setRoot] = useState<string>();
      return <WorkshopToolView workspaceRoot={root} requestWorkspaceRoot={(next) => { setRoot(next); return { ok: true }; }} />;
    }
    render(<HostHarness />);
    fireEvent.change(screen.getByLabelText("Folder containing slate.config.json"), { target: { value: "/private/slate" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect folder" }));

    const confirmation = await screen.findByTestId("workspace-confirmation");
    expect(confirmation.getAttribute("data-state")).toBe("success");
    expect(screen.getByRole("status").textContent).toContain("Slate folder connected");
    expect(confirmation.textContent).toContain("✓");
    expect(await screen.findByRole("button", { name: "Manage documents" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Dismiss folder confirmation" }).closest('[role="status"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss folder confirmation" }));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("keeps the pending folder state neutral until loading and watching succeed", async () => {
    let finishMetadata: ((sources: Array<{ id: string; label: string; view: "markdown" }>) => void) | undefined;
    let finishWatch: (() => void) | undefined;
    host.pendingMetadataByRoot["/private/slate"] = new Promise((resolve) => { finishMetadata = resolve; });
    host.pendingWatchByRoot["/private/slate"] = new Promise((resolve) => { finishWatch = resolve; });
    function HostHarness() {
      const [root, setRoot] = useState<string>();
      return <WorkshopToolView workspaceRoot={root} requestWorkspaceRoot={(next) => { setRoot(next); return { ok: true }; }} />;
    }
    render(<HostHarness />);
    fireEvent.change(screen.getByLabelText("Folder containing slate.config.json"), { target: { value: "/private/slate" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect folder" }));

    const pending = await screen.findByTestId("workspace-confirmation");
    expect(pending.getAttribute("data-state")).toBe("loading");
    expect(pending.textContent).not.toContain("✓");
    expect(screen.queryByRole("button", { name: "Dismiss folder confirmation" })).toBeNull();

    finishMetadata?.([{ id: "notes", label: "Notes", view: "markdown" }]);
    await screen.findByText("Notes");
    expect(screen.getByTestId("workspace-confirmation").getAttribute("data-state")).toBe("loading");
    finishWatch?.();
    await waitFor(() => expect(screen.getByTestId("workspace-confirmation").getAttribute("data-state")).toBe("success"));
    expect(screen.getByTestId("workspace-confirmation").textContent).toContain("✓");
  });

  it("returns from Change Slate folder without retaining an abandoned candidate", async () => {
    const requestWorkspaceRoot = await renderConnected();

    fireEvent.click(screen.getByRole("button", { name: "Change Slate folder" }));
    const input = screen.getByLabelText("Folder containing slate.config.json") as HTMLInputElement;
    expect(input.value).toBe("/private/slate");

    fireEvent.change(input, { target: { value: "/private/other" } });
    fireEvent.click(screen.getByRole("button", { name: "Back to Slate" }));
    fireEvent.click(screen.getByRole("button", { name: "Change Slate folder" }));

    expect((screen.getByLabelText("Folder containing slate.config.json") as HTMLInputElement).value).toBe("/private/slate");
    expect(requestWorkspaceRoot).not.toHaveBeenCalled();
  });

  it("lets Workshop refresh access to the already connected folder", async () => {
    const requestWorkspaceRoot = await renderConnected();

    fireEvent.click(screen.getByRole("button", { name: "Change Slate folder" }));
    fireEvent.click(screen.getByRole("button", { name: "Connect folder" }));

    expect(requestWorkspaceRoot).toHaveBeenCalledWith("/private/slate");
    expect((await screen.findByRole("status")).textContent).toContain("Slate folder connected");
    expect(await screen.findByRole("button", { name: "Manage documents" })).toBeTruthy();
    expect(invoke.mock.calls.filter(([command]) => command === "start_configured_markdown_watch")).toHaveLength(2);
  });

  it("reports a failed same-folder access refresh without restoring stale documents", async () => {
    const requestWorkspaceRoot = await renderConnected();
    host.metadataErrorRoots.add("/private/slate");

    fireEvent.click(screen.getByRole("button", { name: "Change Slate folder" }));
    fireEvent.click(screen.getByRole("button", { name: "Connect folder" }));

    expect(requestWorkspaceRoot).toHaveBeenCalledWith("/private/slate");
    expect((await screen.findByRole("alert")).textContent).toContain("couldn't open this folder");
    expect(screen.queryByText("Notes")).toBeNull();
    expect(screen.queryByTestId("workspace-confirmation")).toBeNull();
  });

  it("hides every source and snapshot from the previous private folder while a replacement loads", async () => {
    host.metadataByRoot["/private/one"] = [{ id: "secret", label: "Private one", view: "markdown" }];
    host.snapshotsByRoot["/private/one"] = { secret: { contents: "# Private material\nOld-folder secret", updatedAt: 1 } };
    let finishReplacement: ((sources: Array<{ id: string; label: string; view: "markdown" }>) => void) | undefined;
    host.pendingMetadataByRoot["/private/two"] = new Promise((resolve) => { finishReplacement = resolve; });
    host.snapshotsByRoot["/private/two"] = { secret: { contents: "# Replacement\nNew-folder material", updatedAt: 2 } };
    const requestWorkspaceRoot = vi.fn();
    const view = render(<WorkshopToolView workspaceRoot="/private/one" requestWorkspaceRoot={requestWorkspaceRoot} />);

    fireEvent.click((await screen.findByText("Private one")).closest("button")!);
    expect(await screen.findByText("Old-folder secret")).toBeTruthy();

    view.rerender(<WorkshopToolView workspaceRoot="/private/two" requestWorkspaceRoot={requestWorkspaceRoot} />);
    expect(screen.queryByText("Old-folder secret")).toBeNull();
    expect(screen.queryByText("Private one")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("Loading configured documents");

    finishReplacement?.([{ id: "secret", label: "Replacement", view: "markdown" }]);
    fireEvent.click((await screen.findByText("Replacement")).closest("button")!);
    expect(await screen.findByText("New-folder material")).toBeTruthy();
    expect(screen.queryByText("Old-folder secret")).toBeNull();
  });

  it("removes the previous folder's private configuration editor when the workspace changes", async () => {
    host.config = {
      version: 1,
      sources: [{ id: "private-notes", label: "Private notes", path: "/private/one/private-notes.md", view: "markdown" }],
    };
    host.metadataByRoot["/private/one"] = [{ id: "private-notes", label: "Private notes", view: "markdown" }];
    host.pendingMetadataByRoot["/private/two"] = new Promise(() => undefined);
    const requestWorkspaceRoot = vi.fn();
    const view = render(<WorkshopToolView workspaceRoot="/private/one" requestWorkspaceRoot={requestWorkspaceRoot} />);
    fireEvent.click(await screen.findByRole("button", { name: "Manage documents" }));
    expect(await screen.findByDisplayValue("/private/one/private-notes.md")).toBeTruthy();

    view.rerender(<WorkshopToolView workspaceRoot="/private/two" requestWorkspaceRoot={requestWorkspaceRoot} />);

    expect(screen.queryByDisplayValue("/private/one/private-notes.md")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Manage documents" })).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("Loading configured documents");
  });

  it("loads and saves through the generic configured-Markdown host boundary", async () => {
    await renderConnected();
    fireEvent.click(screen.getByRole("button", { name: "Manage documents" }));
    await screen.findByDisplayValue("Notes");

    fireEvent.change(screen.getByLabelText("Label"), { target: { value: "Reference notes" } });
    fireEvent.click(screen.getByRole("button", { name: "Save documents" }));

    await screen.findByRole("heading", { name: "Slate" });
    expect(invoke).toHaveBeenCalledWith("read_configured_markdown_config", {
      workspaceRoot: "/private/slate",
      configFile: "slate.config.json",
    });
    expect(invoke).toHaveBeenCalledWith("write_configured_markdown_config", {
      workspaceRoot: "/private/slate",
      configFile: "slate.config.json",
      config: {
        version: 1,
        sources: [{ id: "notes", label: "Reference notes", path: "/private/notes.md", view: "markdown" }],
      },
    });
  });

  it("persists a browsed Markdown file only after Save documents", async () => {
    const browseMarkdownFile = vi.fn(async () => ({ ok: true, path: "/private/replacement.md" } as const));
    render(<WorkshopToolView workspaceRoot="/private/slate" requestWorkspaceRoot={() => undefined} browseMarkdownFile={browseMarkdownFile} />);
    fireEvent.click(await screen.findByRole("button", { name: "Manage documents" }));
    await screen.findByDisplayValue("Notes");

    fireEvent.click(screen.getByRole("button", { name: "Change Markdown file for Notes" }));
    expect(await screen.findByText("replacement.md")).toBeTruthy();
    expect(invoke.mock.calls.some(([command]) => command === "write_configured_markdown_config")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Save documents" }));
    await screen.findByRole("heading", { name: "Slate" });
    expect(host.config.sources[0]?.path).toBe("/private/replacement.md");
  });

  it("recovers from a configuration load failure through an explicit retry", async () => {
    await renderConnected();
    host.readConfigFailures = 1;
    fireEvent.click(screen.getByRole("button", { name: "Manage documents" }));

    expect((await screen.findByRole("alert")).textContent).toContain("Slate couldn’t load this configuration.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByDisplayValue("Notes")).toBeTruthy();
    expect(invoke.mock.calls.filter(([command]) => command === "read_configured_markdown_config")).toHaveLength(2);
  });

  it("keeps an unsaved draft visible after a native save failure and can retry", async () => {
    await renderConnected();
    fireEvent.click(screen.getByRole("button", { name: "Manage documents" }));
    await screen.findByDisplayValue("Notes");
    fireEvent.change(screen.getByLabelText("Label"), { target: { value: "Draft label" } });
    host.writeError = "Permission denied";

    fireEvent.click(screen.getByRole("button", { name: "Save documents" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Slate couldn’t save these documents.");
    expect((screen.getByLabelText("Label") as HTMLInputElement).value).toBe("Draft label");

    host.writeError = undefined;
    fireEvent.click(screen.getByRole("button", { name: "Save documents" }));
    await screen.findByRole("heading", { name: "Slate" });
    expect(host.config.sources[0]?.label).toBe("Draft label");
  });

  it("accepts an intentionally empty configuration and returns to Slate's empty state", async () => {
    await renderConnected();
    fireEvent.click(screen.getByRole("button", { name: "Manage documents" }));
    await screen.findByDisplayValue("Notes");

    fireEvent.click(screen.getByRole("button", { name: "Remove Notes" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove from Slate" }));
    fireEvent.click(screen.getByRole("button", { name: "Save documents" }));

    expect(await screen.findByRole("heading", { name: "No documents configured" })).toBeTruthy();
    await waitFor(() => expect(host.config.sources).toEqual([]));
    expect(screen.queryByText(/couldn't open this folder/i)).toBeNull();
  });

  it("renders a headingless Markdown table through the production source boundary", async () => {
    host.snapshotsByRoot["/private/slate"] = {
      notes: { contents: "| Item | State |\n| --- | --- |\n| Draft | Ready |", updatedAt: 1 },
    };
    await renderConnected();

    fireEvent.click(screen.getByRole("button", { name: "Open Notes" }));

    expect(await screen.findByRole("table")).toBeTruthy();
    expect(screen.getByRole("cell", { name: "Draft" })).toBeTruthy();
  });

  it("keeps pre-heading content above tabs in a mounted tabbed document", async () => {
    host.config.sources[0].view = "markdown-tabs";
    host.snapshotsByRoot["/private/slate"] = {
      notes: { contents: "Reference index\n\n| Owner | State |\n| --- | --- |\n| Avery | Ready |\n\n# First\nFirst tab.\n\n# Second\nSecond tab.", updatedAt: 1 },
    };
    await renderConnected();

    fireEvent.click(screen.getByRole("button", { name: "Open Notes" }));

    expect(await screen.findByRole("table")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "First" })).toBeTruthy();
    expect(screen.getByText("Reference index")).toBeTruthy();
  });

  it("renders multiple inline tables in their original document order", async () => {
    host.snapshotsByRoot["/private/slate"] = {
      notes: { contents: "# Notes\n| First | State |\n| --- | --- |\n| A | Ready |\n\nBetween tables.\n\nSecond | Count\n--- | ---:\nB | 2", updatedAt: 1 },
    };
    await renderConnected();

    fireEvent.click(screen.getByRole("button", { name: "Open Notes" }));

    const tables = await screen.findAllByRole("table");
    expect(tables).toHaveLength(2);
    expect(screen.getByText("Between tables.")).toBeTruthy();
    expect(tables[0].compareDocumentPosition(tables[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("keeps a fenced Markdown table example non-interactive in the mounted view", async () => {
    host.snapshotsByRoot["/private/slate"] = {
      notes: { contents: "# Examples\n```md\n| Item | State |\n| --- | --- |\n| Draft | Ready |\n```", updatedAt: 1 },
    };
    await renderConnected();

    fireEvent.click(screen.getByRole("button", { name: "Open Notes" }));

    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByText("| Item | State |", { exact: true })).toBeTruthy();
  });

  it("survives a watched refresh that removes the actively sorted column", async () => {
    host.snapshotsByRoot["/private/slate"] = {
      notes: { contents: "# Notes\n| Item | State |\n| --- | --- |\n| Bravo | Open |\n| Alpha | Ready |", updatedAt: 1 },
    };
    await renderConnected();
    fireEvent.click(screen.getByRole("button", { name: "Open Notes" }));
    fireEvent.click(await screen.findByRole("button", { name: "Sort State ascending" }));

    host.snapshotsByRoot["/private/slate"].notes = {
      contents: "# Notes\n| Item |\n| --- |\n| Bravo |\n| Alpha |",
      updatedAt: 2,
    };
    for (const listener of host.sourceChangeListeners) {
      listener({ payload: { root: "/private/slate", configFile: "slate.config.json", source: "notes" } });
    }

    await waitFor(() => expect(screen.queryByRole("columnheader", { name: /State/ })).toBeNull());
    expect(screen.getByRole("table")).toBeTruthy();
    expect(screen.getByRole("cell", { name: "Alpha" })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: /Item/ }).getAttribute("aria-sort")).toBe("none");
    expect(screen.getAllByRole("row")[1].textContent).toContain("Bravo");
  });
});
