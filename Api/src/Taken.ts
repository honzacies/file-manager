// Datum pořízení fotky (EXIF DateTimeOriginal z JPEGu) a videa (creation_time z kontejneru přes ffprobe).
// Na rozdíl od času změny souboru se nezmění kopírováním ani nahráním — z něj jde datum vždycky dohledat.
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { ExtensionOf } from "./Storage.ts";

// Fotky bez údaje o časovém pásmu (většina telefonů) se berou jako čas v tomhle pásmu.
const TIME_ZONE = process.env.PHOTO_TIME_ZONE ?? "Europe/Prague";
const FFPROBE = process.env.FFPROBE_PATH ?? "ffprobe";
// EXIF bývá v prvních desítkách kB; velké náhledy uvnitř APP1 se vejdou do 256 kB.
const HEAD_BYTES = 256 * 1024;

const JPEG = new Set(["jpg", "jpeg", "jfif"]);
const VIDEO = new Set(["mp4", "m4v", "mov", "3gp"]);

export const HasTakenDate = (name: string) => JPEG.has(ExtensionOf(name)) || VIDEO.has(ExtensionOf(name));

// "2024:07:13 14:22:05" + volitelně "+02:00" → ms. Bez pásma = čas v TIME_ZONE.
export function ExifToMs(text: string, offset?: string): number | null {
  const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(text.trim());
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1).map(Number);
  if (year < 1970 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  const o = offset && /^([+-])(\d{2}):(\d{2})$/.exec(offset.trim());
  if (o) return wall - (o[1] === "-" ? -1 : 1) * (Number(o[2]) * 60 + Number(o[3])) * 60_000;
  return wall - ZoneOffsetMs(wall);
}

// O kolik je TIME_ZONE v daný okamžik napřed před UTC (letní/zimní čas).
function ZoneOffsetMs(utc: number) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
    .formatToParts(new Date(utc))
    .reduce<Record<string, number>>((all, part) => (part.type === "literal" ? all : { ...all, [part.type]: Number(part.value) }), {});
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - Math.floor(utc / 1000) * 1000;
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
      resolve(Number.isFinite(ms) && ms > Date.UTC(1990, 0, 1) ? ms : null);
    });
  });
}

// Datum pořízení v ms, nebo null (jiný typ souboru, údaj chybí).
export async function TakenAt(abs: string): Promise<number | null> {
  const ext = ExtensionOf(path.basename(abs));
  if (VIDEO.has(ext)) return VideoDate(abs);
  if (!JPEG.has(ext)) return null;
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
