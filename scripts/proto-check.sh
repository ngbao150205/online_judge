#!/usr/bin/env sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
hash_generated() {
  node --input-type=module - "$ROOT" <<'NODE'
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
const root = path.join(process.argv[2], 'sandbox/worker/gen');
async function files(dir) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...await files(file));
    else if (entry.name.endsWith('.go')) found.push(file);
  }
  return found;
}
const names = (await files(root)).sort();
const hash = createHash('sha256');
for (const name of names) { hash.update(path.relative(root, name)); hash.update(await readFile(name)); }
process.stdout.write(hash.digest('hex'));
NODE
}
before=$(hash_generated)
sh "$ROOT/scripts/proto.sh" generate
after=$(hash_generated)
if [ "$before" != "$after" ]; then
  echo "Generated protobuf code is stale; review and commit regenerated files." >&2
  exit 1
fi
echo "Generated protobuf code matches canonical proto."
