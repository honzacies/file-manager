// Datum pořízení fotky a videa. Zdroje od nejspolehlivějšího:
//   1. EXIF JPEGu (vlastní čtečka), creation_time videa (ffprobe), u ostatních formátů (HEIC, PNG, RAW…) exiftool,
//   2. datum v názvu souboru (IMG_20210815_183012.jpg, IMG-20210815-WA0001.jpg, Screenshot_2021-08-15-…, FB_IMG_1629045012345.jpg).
// Na rozdíl od času změny souboru se nezmění kopírováním ani nahráním — z něj jde datum vždycky dohledat.
import { spawn, type ChildProcessByStdio } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { ExtensionOf } from "./Storage.ts";

// Fotky bez údaje o časovém pásmu (většina telefonů) se berou jako čas v tomhle pásmu.
const TIME_ZONE = process.env.PHOTO_TIME_ZONE ?? "Europe/Prague";
const FFPROBE = process.env.FFPROBE_PATH ?? "ffprobe";
const EXIFTOOL = process.env.EXIFTOOL_PATH ?? "exiftool";
// EXIF bývá v prvních desítkách kB; velké náhledy uvnitř APP1 se vejdou do 256 kB.
const HEAD_BYTES = 256 * 1024;
const MIN_DATE = Date.UTC(1990, 0, 1);

const JPEG = new Set(["jpg", "jpeg", "jfif"]);
const VIDEO = new Set(["mp4", "m4v", "mov", "3gp", "mkv", "webm"]);
// ostatní fotky a videa: metadata čte exiftool (když je nainstalovaný), jinak aspoň datum z názvu
const OTHER = new Set("png gif webp avif heic heif tif tiff bmp dng cr2 cr3 nef arw orf rw2 raf avi mts m2ts".split(" "));

export const HasTakenDate = (name: string) => {
  const ext = ExtensionOf(name);
  return JPEG.has(ext) || VIDEO.has(ext) || OTHER.has(ext);
};

// Datum pořízení; dayOnly = známe jen den (z názvu souboru), čas je poledne.
export interface Taken {
  at: number;
  dayOnly: boolean;
}

// O kolik je TIME_ZONE v daný okamžik napřed před UTC (letní/zimní čas).
function ZoneOffsetMs(utc: number) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
    .formatToParts(new Date(utc))
    .reduce<Record<string, number>>((all, part) => (part.type === "literal" ? all : { ...all, [part.type]: Number(part.value) }), {});
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - Math.floor(utc / 1000) * 1000;
}

// Místní čas (v TIME_ZONE, nebo s daným posunem "+02:00" / "Z") → ms. Null u nesmyslného data.
function WallToMs(year: number, month: number, day: number, hour: number, minute: number, second: number, offset?: string): number | null {
  if (year < 1970 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  // 31. 2. apod.
  if (new Date(wall).getUTCDate() !== day) return null;
  const zone = offset?.trim();
  if (zone === "Z") return wall;
  const o = zone && /^([+-])(\d{2}):?(\d{2})$/.exec(zone);
  if (o) return wall - (o[1] === "-" ? -1 : 1) * (Number(o[2]) * 60 + Number(o[3])) * 60_000;
  return wall - ZoneOffsetMs(wall);
}

// "2024:07:13 14:22:05" + volitelně "+02:00" (zvlášť nebo rovnou za časem) → ms. Bez pásma = čas v TIME_ZONE.
export function ExifToMs(text: string, offset?: string): number | null {
  const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?/.exec(text.trim());
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  return WallToMs(year, month, day, hour, minute, second, m[7] ?? offset);
}

// Datum v názvu souboru, jak ho dávají telefony a aplikace. Budoucí data a data před rokem 1990 se zahodí.
export function NameDate(name: string, now = Date.now()): Taken | null {
  const base = name.replace(/\.[^.]+$/, "");
  const Valid = (ms: number | null) => (ms !== null && ms > MIN_DATE && ms < now + 86_400_000 ? ms : null);
  // 20210815_183012, PXL_20210815_183012345, 2021-08-15 18.30.12, 2021-08-15-18-30-12, 2021-08-15 at 18.30.12
  const full = /(?<!\d)((?:19|20)\d{2})[-_.]?(\d{2})[-_.]?(\d{2})(?:[ _T.-]{1,3}|[ _]at[ _])(\d{2})[-_.:h]?(\d{2})[-_.:m]?(\d{2})(?:\d{3})?(?!\d)/i.exec(base);
  if (full) {
    const [year, month, day, hour, minute, second] = full.slice(1, 7).map(Number);
    const ms = Valid(WallToMs(year, month, day, hour, minute, second));
    if (ms !== null) return { at: ms, dayOnly: false };
  }
  // IMG-20210815-WA0001, 2021-08-15 (stejný oddělovač mezi rokem, měsícem i dnem)
  const date = /(?<!\d)((?:19|20)\d{2})([-_.]?)(\d{2})\2(\d{2})(?!\d)/.exec(base);
  if (date) {
    const ms = Valid(WallToMs(Number(date[1]), Number(date[3]), Number(date[4]), 12, 0, 0));
    if (ms !== null) return { at: ms, dayOnly: true };
  }
  // FB_IMG_1629045012345, received_1629045012345 (unixový čas v ms)
  const stamp = /(?<!\d)(1[2-9]\d{11})(?!\d)/.exec(base);
  if (stamp) {
    const ms = Valid(Number(stamp[1]));
    if (ms !== null) return { at: ms, dayOnly: false };
  }
  return null;
}

// Minimální čtečka EXIFu: IFD0 → Exif IFD → DateTimeOriginal (0x9003), OffsetTimeOriginal (0x9011).
// Záložně DateTime (0x0132) z IFD0. Vrací null u čehokoli neočekávaného.
export function ExifDate(buffer: Buffer): number | null {
  if (buffer.length < 4 || buffer.readUInt16BE(0) !== 0xffd8) return null;
  let offset = 2;
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) return null;
    const marker = buffer[offset + 1];
    const length = buffer.readUInt16BE(offset + 2);
    // SOS = začátek obrazových dat, EXIF už nebude
    if (marker === 0xda) return null;
    if (marker === 0xe1 && buffer.toString("latin1", offset + 4, offset + 10) === "Exif\0\0") {
      return ReadTiff(buffer.subarray(offset + 10, Math.min(buffer.length, offset + 2 + length)));
    }
    offset += 2 + length;
  }
  return null;
}

function ReadTiff(tiff: Buffer): number | null {
  if (tiff.length < 8) return null;
  const little = tiff.toString("latin1", 0, 2) === "II";
  const u16 = (at: number) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const u32 = (at: number) => (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
  const Ascii = (entry: number) => {
    const count = u32(entry + 4);
    const at = count > 4 ? u32(entry + 8) : entry + 8;
    if (at + count > tiff.length) return undefined;
    return tiff.toString("latin1", at, at + count).replace(/\0.*$/s, "");
  };
  const Tags = (ifd: number) => {
    const found = new Map<number, number>();
    if (ifd + 2 > tiff.length) return found;
    const count = u16(ifd);
    for (let i = 0; i < count; i++) {
      const entry = ifd + 2 + i * 12;
      if (entry + 12 > tiff.length) break;
      found.set(u16(entry), entry);
    }
    return found;
  };
  try {
    const ifd0 = Tags(u32(4));
    const exifPointer = ifd0.get(0x8769);
    const exif = exifPointer === undefined ? new Map<number, number>() : Tags(u32(exifPointer + 8));
    const original = exif.get(0x9003);
    if (original !== undefined) {
      const zone = exif.get(0x9011);
      const ms = ExifToMs(Ascii(original) ?? "", zone === undefined ? undefined : Ascii(zone));
      if (ms !== null) return ms;
    }
    const changed = ifd0.get(0x0132);
    return changed === undefined ? null : ExifToMs(Ascii(changed) ?? "");
  } catch {
    return null;
  }
}

function VideoDate(abs: string) {
  return new Promise<number | null>((resolve) => {
    const child = spawn(FFPROBE, ["-v", "error", "-show_entries", "format_tags=creation_time", "-of", "default=nw=1:nk=1", abs], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (out += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    child.on("error", () => (clearTimeout(timer), resolve(null)));
    child.on("close", () => {
      clearTimeout(timer);
      const ms = Date.parse(out.trim());
      // 1970/1904 = kamera čas nevyplnila
      resolve(Number.isFinite(ms) && ms > MIN_DATE ? ms : null);
    });
  });
}

// ---- exiftool: jeden proces běží na pozadí (-stay_open), dotazy jdou po řadě -------------------
type Tool = ChildProcessByStdio<Writable, Readable, null>;
let tool: Tool | null = null;
let toolMissing = false;
let toolOut = "";
let toolWaiting: ((text: string | null) => void) | null = null;
let toolChain: Promise<unknown> = Promise.resolve();

function ToolDone(text: string | null) {
  const waiting = toolWaiting;
  toolWaiting = null;
  toolOut = "";
  waiting?.(text);
}

function StartTool() {
  const child = spawn(EXIFTOOL, ["-stay_open", "True", "-@", "-"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    toolOut += chunk;
    const end = toolOut.indexOf("{ready}");
    if (end >= 0) ToolDone(toolOut.slice(0, end));
  });
  child.stdin.on("error", () => {});
  child.on("error", () => {
    toolMissing = true;
    ToolDone(null);
  });
  child.on("close", () => {
    tool = null;
    ToolDone(null);
  });
  // běžící exiftool nesmí držet proces naživu (skript FixDates musí skončit)
  child.unref();
  for (const stream of [child.stdin, child.stdout] as unknown as { unref?: () => void }[]) stream.unref?.();
  return child;
}

function ExifTool(abs: string): Promise<Record<string, unknown> | null> {
  const job = toolChain.then(
    () =>
      new Promise<Record<string, unknown> | null>((resolve) => {
        if (toolMissing || abs.includes("\n")) return resolve(null);
        const child = (tool ??= StartTool());
        const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
        toolWaiting = (text) => {
          clearTimeout(timer);
          try {
            resolve(text ? (JSON.parse(text)[0] ?? null) : null);
          } catch {
            resolve(null);
          }
        };
        child.stdin.write(["-j", "-fast2", "-DateTimeOriginal", "-OffsetTimeOriginal", "-CreateDate", "-DateCreated", abs, "-execute", ""].join("\n"));
      }),
  );
  toolChain = job;
  return job;
}

async function ExifToolDate(abs: string): Promise<number | null> {
  const tags = await ExifTool(abs);
  if (!tags) return null;
  const offset = typeof tags.OffsetTimeOriginal === "string" ? tags.OffsetTimeOriginal : undefined;
  for (const key of ["DateTimeOriginal", "CreateDate", "DateCreated"]) {
    const value = tags[key];
    const ms = typeof value === "string" ? ExifToMs(value, key === "DateTimeOriginal" ? offset : undefined) : null;
    if (ms !== null && ms > MIN_DATE) return ms;
  }
  return null;
}

export function CloseExifTool() {
  tool?.stdin.end("-stay_open\nFalse\n");
}

async function JpegDate(abs: string) {
  const handle = await fs.open(abs, "r").catch(() => null);
  if (!handle) return null;
  try {
    const buffer = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
    return ExifDate(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

// Datum pořízení z metadat, záložně z názvu souboru. Null = jiný typ souboru nebo údaj nikde není.
export async function TakenInfo(abs: string): Promise<Taken | null> {
  const name = path.basename(abs);
  const ext = ExtensionOf(name);
  let at: number | null = null;
  if (VIDEO.has(ext)) at = await VideoDate(abs);
  else if (JPEG.has(ext)) at = (await JpegDate(abs)) ?? (await ExifToolDate(abs));
  else if (OTHER.has(ext)) at = await ExifToolDate(abs);
  else return null;
  return at !== null ? { at, dayOnly: false } : NameDate(name);
}

export const TakenAt = async (abs: string) => (await TakenInfo(abs))?.at ?? null;
