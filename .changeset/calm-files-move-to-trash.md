---
"@modelcontextprotocol/server-filesystem": minor
---

Replace the fork's `delete_path` with `trash_path` for recoverable moves to `.mcp-trash`. Keep relative paths and avoid overwrites. Omit the former `permanent` option; only `delete_file` and `delete_directory` handle permanent deletion, for individual files and empty directories respectively.
