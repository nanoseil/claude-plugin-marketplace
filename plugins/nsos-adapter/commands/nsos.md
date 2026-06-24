---
description: Search or read files stored in NSOS R2 storage
argument-hint: <query or filename>
---

# /nsos:nsos

Search NSOS file storage by semantic query, or read a specific file by name.

## Usage

```
/nsos:nsos <query>
/nsos:nsos <filename>
```

## Examples

```
/nsos:nsos list all files
/nsos:nsos find documents about authentication
/nsos:nsos readme.md
/nsos:nsos what files are indexed?
```

## How It Works

1. If the argument looks like a filename (has an extension), reads it directly via `file_read`
2. Otherwise, performs a semantic search via `index_search` to find relevant files
3. Returns file content or a summary of matches
