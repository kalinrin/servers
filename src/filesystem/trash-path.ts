// Move one entry to workspace-local trash. Permanent deletion belongs to the
// upstream delete tools; a failed move must never fall back to removing data.
import { randomUUID } from "crypto";
import path from "path";
import {
  createDirectory,
  listValidatedDirectory,
  lstatEntry,
  moveFile,
  validatePath,
} from "./lib.js";
import { isPathWithinAllowedDirectories } from "./path-validation.js";
import type { ReadOnlyDirectories } from "./read-only-directories.js";

/** Return the actual destination so move_file can undo even a renamed move. */
export async function trashPath(
  args: { path: string; recursive: boolean },
  allowedDirectories: readonly string[],
  readOnlyDirectories: ReadOnlyDirectories,
): Promise<string> {
  // Apply move restrictions and refuse a final symlink instead of moving its target.
  const source = await validatePath(
    args.path,
    allowedDirectories,
    "delete",
    readOnlyDirectories,
  );
  const containsRoot = allowedDirectories.some((root) =>
    isPathWithinAllowedDirectories(root, [source]),
  );
  if (containsRoot) {
    throw new Error(
      `Refusing to move an allowed root or its parent: ${source}`,
    );
  }

  const entry = await lstatEntry(source);
  if (!entry || (!entry.isDirectory() && !entry.isFile())) {
    throw new Error(
      `Expected an existing regular file or directory: ${source}`,
    );
  }

  // Prefer the innermost workspace, without reordering the server's live roots.
  const workspace = allowedDirectories
    .filter((root) => isPathWithinAllowedDirectories(source, [root]))
    .sort((a, b) => path.resolve(b).length - path.resolve(a).length)[0];
  /* v8 ignore next -- validatePath already established containment */
  if (!workspace) throw new Error(`No workspace contains ${source}`);
  const trashRoot = path.join(workspace, ".mcp-trash");
  if (isPathWithinAllowedDirectories(source, [trashRoot])) {
    throw new Error(`Already in workspace trash: ${source}`);
  }

  // Only suggest recursive mode for directories that can actually be trashed.
  if (entry.isDirectory() && !args.recursive) {
    if ((await listValidatedDirectory(source, false)).length > 0) {
      throw new Error(
        `Directory is not empty: ${source}. Set recursive to true to move it and all its contents to trash`,
      );
    }
  }

  // Validate the parent, not the leaf. A link at the leaf counts as a name
  // collision; a redirected parent must not take the move out of trash.
  const target = path.join(trashRoot, path.relative(workspace, source));
  const parent = path.dirname(target);
  const resolved = await validatePath(
    parent,
    allowedDirectories,
    "move",
    readOnlyDirectories,
  );
  if (path.relative(parent, resolved) !== "") {
    throw new Error(`Refusing a redirected trash directory: ${parent}`);
  }
  await createDirectory(resolved, readOnlyDirectories);
  let destination = path.join(resolved, path.basename(target));
  if ((await lstatEntry(destination)) !== undefined) {
    const { name, ext } = path.parse(destination);
    destination = path.join(
      resolved,
      `${name}-${Date.now()}-${randomUUID()}${ext}`,
    );
  }
  await moveFile(source, destination, readOnlyDirectories);
  return destination;
}
