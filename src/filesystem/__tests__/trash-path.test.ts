// Protocol tests for this fork's recoverable workspace trash. Use temporary
// roots to exercise moves, restores, collisions and refused requests.
import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Client } from "@modelcontextprotocol/client";
import {
  call,
  connect,
  makeTempDir,
  quietStderr,
  textOf,
  type Connected,
} from "./helpers.js";

let dir: string;
let conn: Connected;
let client: Client;

beforeEach(async () => {
  quietStderr();
  dir = await makeTempDir("mcp-fs-trash-");
  conn = await connect([dir]);
  client = conn.client;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await conn.close();
  await fs.rm(dir, { recursive: true, force: true });
});

describe("trash_path", () => {
  it("replaces delete_path and exposes only path and recursive", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names).not.toContain("delete_path");
    expect(names).toContain("delete_file");
    expect(names).toContain("delete_directory");
    expect(names.indexOf("trash_path")).toBe(
      names.indexOf("create_directory") + 1,
    );
    const tool = tools.find((candidate) => candidate.name === "trash_path");
    expect(tool?.title).toBe("Move File or Directory to Trash");
    expect(tool?.annotations).toEqual({
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: true,
      openWorldHint: false,
    });
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual([
      "path",
      "recursive",
    ]);
    expect(tool?.inputSchema).toMatchObject({
      additionalProperties: false,
      properties: {
        recursive: { type: "boolean", default: false },
      },
    });
  });

  it("rejects the old permanent option without moving anything", async () => {
    const target = path.join(dir, "keep");
    const child = path.join(target, "keep.txt");
    await fs.mkdir(target);
    await fs.writeFile(child, "original");
    for (const permanent of [true, false]) {
      const result = await call(client, "trash_path", {
        path: target,
        recursive: true,
        permanent,
      });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("Input validation error");
      expect(await fs.readFile(child, "utf8")).toBe("original");
      expect(fsSync.existsSync(path.join(dir, ".mcp-trash"))).toBe(false);
    }
  });

  it("moves a regular file into .mcp-trash by default", async () => {
    const target = path.join(dir, "delete-me.txt");
    const trashed = path.join(dir, ".mcp-trash", "delete-me.txt");
    await fs.writeFile(target, "temporary test data");

    const result = await call(client, "trash_path", { path: target });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe(`Successfully moved ${target} to ${trashed}`);
    expect(result.structuredContent).toEqual({ content: textOf(result) });
    expect(fsSync.existsSync(target)).toBe(false);
    expect(await fs.readFile(trashed, "utf8")).toBe("temporary test data");
  });

  it("preserves the target's path relative to its workspace", async () => {
    const target = path.join(dir, "nested", "deeper", "delete-me.txt");
    const trashed = path.join(
      dir,
      ".mcp-trash",
      "nested",
      "deeper",
      "delete-me.txt",
    );
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, "nested data");

    const result = await call(client, "trash_path", { path: target });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe(`Successfully moved ${target} to ${trashed}`);
    expect(await fs.readFile(trashed, "utf8")).toBe("nested data");
  });

  it("moves an empty directory without recursive", async () => {
    const target = path.join(dir, "empty-directory");
    const trashed = path.join(dir, ".mcp-trash", "empty-directory");
    await fs.mkdir(target);

    const result = await call(client, "trash_path", { path: target });

    expect(result.isError).toBeFalsy();
    expect(fsSync.existsSync(target)).toBe(false);
    expect((await fs.stat(trashed)).isDirectory()).toBe(true);
  });

  it("refuses a non-empty directory unless recursive is true", async () => {
    const target = path.join(dir, "non-empty-directory");
    const child = path.join(target, "keep.txt");
    await fs.mkdir(target);
    await fs.writeFile(child, "must survive the refused call");

    const result = await call(client, "trash_path", { path: target });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Directory is not empty");
    expect(fsSync.existsSync(target)).toBe(true);
    expect(await fs.readFile(child, "utf8")).toBe(
      "must survive the refused call",
    );
    expect(fsSync.existsSync(path.join(dir, ".mcp-trash"))).toBe(false);
  });

  it("moves a non-empty directory and its contents when recursive is true", async () => {
    const target = path.join(dir, "recursive-directory");
    const child = path.join(target, "nested", "delete-me.txt");
    const trashedChild = path.join(
      dir,
      ".mcp-trash",
      "recursive-directory",
      "nested",
      "delete-me.txt",
    );
    await fs.mkdir(path.dirname(child), { recursive: true });
    await fs.writeFile(child, "test");

    const result = await call(client, "trash_path", {
      path: target,
      recursive: true,
    });

    expect(result.isError).toBeFalsy();
    expect(fsSync.existsSync(target)).toBe(false);
    expect(await fs.readFile(trashedChild, "utf8")).toBe("test");
  });

  it("preserves both entries on collision and restores with move_file", async () => {
    const target = path.join(dir, "duplicate.txt");
    const existing = path.join(dir, ".mcp-trash", "duplicate.txt");
    await fs.mkdir(path.dirname(existing), { recursive: true });
    await fs.writeFile(existing, "older trash entry");
    await fs.writeFile(target, "new trash entry");

    const result = await call(client, "trash_path", { path: target });

    expect(result.isError).toBeFalsy();
    const prefix = `Successfully moved ${target} to `;
    const destination = textOf(result).slice(prefix.length);
    expect(path.dirname(destination)).toBe(path.dirname(existing));
    expect(path.basename(destination)).toMatch(/^duplicate-.+\.txt$/);
    expect(await fs.readFile(existing, "utf8")).toBe("older trash entry");
    expect(await fs.readFile(destination, "utf8")).toBe("new trash entry");
    expect(fsSync.existsSync(target)).toBe(false);

    const restored = await call(client, "move_file", {
      source: destination,
      destination: target,
    });
    expect(restored.isError).toBeFalsy();
    expect(await fs.readFile(target, "utf8")).toBe("new trash entry");
    expect(await fs.readFile(existing, "utf8")).toBe("older trash entry");
    expect(fsSync.existsSync(destination)).toBe(false);
  });

  it("keeps a collision-suffixed entry in trash when the original name is a symlink", async () => {
    const target = path.join(dir, "duplicate.txt");
    const existing = path.join(dir, ".mcp-trash", "duplicate.txt");
    const linked = path.join(dir, "linked.txt");
    await fs.mkdir(path.dirname(existing), { recursive: true });
    await fs.writeFile(linked, "link target must survive");
    await fs.symlink(linked, existing);
    await fs.writeFile(target, "new trash entry");

    const result = await call(client, "trash_path", { path: target });

    expect(result.isError).toBeFalsy();
    const destination = textOf(result).slice(
      `Successfully moved ${target} to `.length,
    );
    expect(path.dirname(destination)).toBe(path.dirname(existing));
    expect(await fs.readFile(linked, "utf8")).toBe("link target must survive");
    expect(await fs.readFile(existing, "utf8")).toBe(
      "link target must survive",
    );
    expect(await fs.readFile(destination, "utf8")).toBe("new trash entry");
  });

  it("refuses a source symlink without moving its target", async () => {
    const target = path.join(dir, "original.txt");
    const link = path.join(dir, "link.txt");
    await fs.writeFile(target, "original");
    await fs.symlink(target, link);
    const result = await call(client, "trash_path", { path: link });
    expect(result.isError).toBe(true);
    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(target, "utf8")).toBe("original");
  });

  it("refuses a trash directory redirected within the workspace", async () => {
    const target = path.join(dir, "keep.txt");
    const other = path.join(dir, "other");
    await fs.mkdir(other);
    await fs.symlink(other, path.join(dir, ".mcp-trash"), "dir");
    await fs.writeFile(target, "original");
    const result = await call(client, "trash_path", { path: target });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("redirected trash directory");
    expect(await fs.readFile(target, "utf8")).toBe("original");
    expect(await fs.readdir(other)).toEqual([]);
  });

  it("refuses a trash directory symlink that leaves the workspace", async () => {
    const outside = await makeTempDir("mcp-fs-trash-outside-");
    try {
      const target = path.join(dir, "keep.txt");
      await fs.writeFile(target, "must stay in place");
      await fs.symlink(outside, path.join(dir, ".mcp-trash"), "dir");

      const result = await call(client, "trash_path", { path: target });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain(
        "Access denied - path outside allowed directories",
      );
      expect(await fs.readFile(target, "utf8")).toBe("must stay in place");
      expect(await fs.readdir(outside)).toEqual([]);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it("uses the trash in the containing allowed directory", async () => {
    const other = await makeTempDir("mcp-fs-trash-other-");
    const otherConn = await connect([dir, other]);
    try {
      const target = path.join(other, "other.txt");
      const trashed = path.join(other, ".mcp-trash", "other.txt");
      await fs.writeFile(target, "other workspace");

      const result = await call(otherConn.client, "trash_path", {
        path: target,
      });

      expect(result.isError).toBeFalsy();
      expect(await fs.readFile(trashed, "utf8")).toBe("other workspace");
      expect(fsSync.existsSync(path.join(dir, ".mcp-trash"))).toBe(false);
    } finally {
      await otherConn.close();
      await fs.rm(other, { recursive: true, force: true });
    }
  });

  it("uses the most specific workspace when allowed directories are nested", async () => {
    const nested = path.join(dir, "nested-workspace");
    await fs.mkdir(nested);
    const nestedConn = await connect([dir, nested]);
    try {
      const target = path.join(nested, "nested.txt");
      const trashed = path.join(nested, ".mcp-trash", "nested.txt");
      await fs.writeFile(target, "nested workspace");

      const result = await call(nestedConn.client, "trash_path", {
        path: target,
      });

      expect(result.isError).toBeFalsy();
      expect(await fs.readFile(trashed, "utf8")).toBe("nested workspace");
      expect(fsSync.existsSync(path.join(dir, ".mcp-trash"))).toBe(false);
    } finally {
      await nestedConn.close();
    }
  });

  it("refuses to move the trash directory or its contents into trash again", async () => {
    const trash = path.join(dir, ".mcp-trash");
    const nested = path.join(trash, "nested");
    const target = path.join(nested, "already-trashed.txt");
    await fs.mkdir(nested, { recursive: true });
    await fs.writeFile(target, "already in trash");

    for (const args of [
      { path: trash },
      { path: trash, recursive: false },
      { path: trash, recursive: true },
      { path: nested, recursive: false },
      { path: target, recursive: true },
    ]) {
      const result = await call(client, "trash_path", args);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("Already in workspace trash");
      expect(await fs.readFile(target, "utf8")).toBe("already in trash");
    }
  });

  it.skipIf(process.platform === "win32")(
    "refuses entries that are not regular files or directories",
    async () => {
      const target = path.join(dir, "fifo");
      const { execFileSync } = await import("child_process");
      execFileSync("mkfifo", [target]);

      const result = await call(client, "trash_path", { path: target });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("regular file or directory");
      expect(fsSync.existsSync(target)).toBe(true);
    },
  );

  it("refuses a missing entry without creating trash", async () => {
    const result = await call(client, "trash_path", {
      path: path.join(dir, "missing"),
    });
    expect(result.isError).toBe(true);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("refuses to move an allowed root directory", async () => {
    const child = path.join(dir, "keep.txt");
    await fs.writeFile(child, "root must survive");

    const result = await call(client, "trash_path", {
      path: dir,
      recursive: true,
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Refusing to move an allowed root");
    expect(await fs.readFile(child, "utf8")).toBe("root must survive");
  });

  it("keeps nested allowed roots in place when moving a parent", async () => {
    const parent = path.join(dir, "parent");
    const nested = path.join(parent, "nested-root");
    await fs.mkdir(nested, { recursive: true });
    const nestedConn = await connect([dir, nested]);
    try {
      const result = await call(nestedConn.client, "trash_path", {
        path: parent,
        recursive: true,
      });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("Refusing to move an allowed root");
      expect(fsSync.existsSync(nested)).toBe(true);
    } finally {
      await nestedConn.close();
    }
  });

  it("refuses to move entries outside the allowed directories", async () => {
    const outside = await makeTempDir("mcp-fs-outside-");
    try {
      const target = path.join(outside, "keep.txt");
      await fs.writeFile(target, "outside data must survive");

      const result = await call(client, "trash_path", { path: target });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/^Access denied/);
      expect(await fs.readFile(target, "utf8")).toBe(
        "outside data must survive",
      );
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });
});
