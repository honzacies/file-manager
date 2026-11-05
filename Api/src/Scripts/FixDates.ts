// Vrátí fotkám a videím čas změny podle data pořízení z jejich metadat (EXIF / creation_time).
// Pro soubory nahrané dřív, než si upload pamatoval původní čas — v seznamu i řazení pak mají správné datum.
// Použití: node src/Scripts/FixDates.ts [--dry]   (v Dockeru: docker compose exec cloud node src/Scripts/FixDates.ts)
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { GetRootDir, TRASH_DIR, UPLOAD_PREFIX } from "../Storage.ts";
import { HasTakenDate, TakenAt } from "../Taken.ts";

const dry = process.argv.includes("--dry");
const root = GetRootDir();
if (!existsSync(root)) {
  console.error(`\x1b[1;31m✗\x1b[0m Cloud folder ${root} doesn't exist (check DATA_DIR / DEFAULT_ROOT_DIR).`);
  process.exit(1);
}
let fixed = 0;
let same = 0;
let missing = 0;

for (const entry of await fs.readdir(root, { withFileTypes: true, recursive: true })) {
  if (!entry.isFile() || entry.name.startsWith(UPLOAD_PREFIX) || !HasTakenDate(entry.name)) continue;
  const abs = path.join(entry.parentPath, entry.name);
  if (path.relative(root, abs).split(path.sep).includes(TRASH_DIR)) continue;
  const taken = await TakenAt(abs);
  if (taken === null) {
    missing++;
    continue;
  }
  const stat = await fs.stat(abs);
  // na vteřinu přesně stačí (EXIF víc nemá)
  if (Math.abs(stat.mtimeMs - taken) < 1000) {
    same++;
    continue;
  }
  console.log(`${new Date(taken).toISOString()}  ${path.relative(root, abs)}`);
  if (!dry) await fs.utimes(abs, stat.atime, new Date(taken));
  fixed++;
}

console.log(`\n${dry ? "Would fix" : "Fixed"}: ${fixed}, already correct: ${same}, no date in metadata: ${missing}`);
