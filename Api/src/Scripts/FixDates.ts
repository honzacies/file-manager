// Vrátí fotkám a videím čas změny podle data pořízení: z metadat (EXIF / creation_time / exiftool), jinak z názvu souboru.
// Pro soubory nahrané dřív, než si upload pamatoval původní čas — v seznamu i řazení pak mají správné datum.
// Použití: node src/Scripts/FixDates.ts [--dry] [--missing]   (v Dockeru: docker compose exec cloud node src/Scripts/FixDates.ts)
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { GetRootDir, TRASH_DIR, UPLOAD_PREFIX } from "../Storage.ts";
import { CloseExifTool, HasTakenDate, TakenInfo } from "../Taken.ts";

const dry = process.argv.includes("--dry");
// --missing vypíše i soubory, u kterých se datum nenašlo
const verbose = process.argv.includes("--missing");
const root = GetRootDir();
if (!existsSync(root)) {
  console.error(`\x1b[1;31m✗\x1b[0m Cloud folder ${root} doesn't exist (check DATA_DIR / DEFAULT_ROOT_DIR).`);
  process.exit(1);
}
let fixed = 0;
let same = 0;
let missing = 0;
let fromName = 0;

for (const entry of await fs.readdir(root, { withFileTypes: true, recursive: true })) {
  if (!entry.isFile() || entry.name.startsWith(UPLOAD_PREFIX) || !HasTakenDate(entry.name)) continue;
  const abs = path.join(entry.parentPath, entry.name);
  if (path.relative(root, abs).split(path.sep).includes(TRASH_DIR)) continue;
  const info = await TakenInfo(abs);
  if (info === null) {
    missing++;
    if (verbose) console.log(`\x1b[2m?  ${path.relative(root, abs)}\x1b[0m`);
    continue;
  }
  const taken = info.at;
  const stat = await fs.stat(abs);
  // na vteřinu přesně stačí (EXIF víc nemá); u data jen ze jména stačí stejný den
  if (Math.abs(stat.mtimeMs - taken) < 1000 || (info.dayOnly && Math.abs(stat.mtimeMs - taken) < 12 * 3600_000)) {
    same++;
    continue;
  }
  if (info.dayOnly) fromName++;
  console.log(`${info.dayOnly ? new Date(taken).toISOString().slice(0, 10).padEnd(24) : new Date(taken).toISOString()}  ${path.relative(root, abs)}`);
  if (!dry) await fs.utimes(abs, stat.atime, new Date(taken));
  fixed++;
}

CloseExifTool();
console.log(`\n${dry ? "Would fix" : "Fixed"}: ${fixed} (only day from file name: ${fromName}), already correct: ${same}, no date found: ${missing}`);
