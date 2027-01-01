#!/bin/bash
#
# Build the download that SETUP-FOR-CLAUDE.md installs: dist/longterm-memory-kit.tar.gz
#
# It holds only what a Mac needs to install and run the memory, under one folder, kit/:
#   kit/install.sh, kit/bin/longterm-memory-mcp (compiled, no Node or Python needed),
#   kit/sql/, kit/scripts/backup_longterm_memory.sh, kit/SETUP-FOR-CLAUDE.md, kit/LICENSE
#
# Run from the repository root on an Apple-silicon Mac with bun installed.

set -euo pipefail
cd "$(dirname "$0")/.."

OUT=dist/release
rm -rf "$OUT"
mkdir -p "$OUT/kit/bin" "$OUT/kit/sql" "$OUT/kit/scripts"

(cd pg-memory-mcp && bun install --frozen-lockfile >/dev/null && bun run build >/dev/null)
cp pg-memory-mcp/dist/longterm-memory-mcp "$OUT/kit/bin/"
cp install.sh SETUP-FOR-CLAUDE.md LICENSE "$OUT/kit/"
cp sql/schema.sql sql/06_create_mcp_role.sql "$OUT/kit/sql/"
cp scripts/backup_longterm_memory.sh "$OUT/kit/scripts/"
chmod 755 "$OUT/kit/install.sh" "$OUT/kit/bin/longterm-memory-mcp"

VERSION="$("$OUT/kit/bin/longterm-memory-mcp" --version)"
tar -C "$OUT" -czf dist/longterm-memory-kit.tar.gz kit
shasum -a 256 dist/longterm-memory-kit.tar.gz | tee dist/longterm-memory-kit.tar.gz.sha256
echo "built dist/longterm-memory-kit.tar.gz (server $VERSION, $(du -h dist/longterm-memory-kit.tar.gz | cut -f1))"
