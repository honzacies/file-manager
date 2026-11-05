// Obal skladby z internetu, když ho soubor nemá vložený (typicky MP3 stažené z YouTube).
// Hledá se podle tagů (název, interpret), bez nich podle názvu souboru: nejdřív Deezer, pak iTunes.
// Obě API jsou zdarma a bez klíče. Vypnutí: COVER_LOOKUP=0 (pak se na internet nic neposílá).
const TIMEOUT_MS = 10_000;
const MAX_IMAGE = 5 * 1024 * 1024;

export const CoverLookupEnabled = () => process.env.COVER_LOOKUP !== "0";

// Šum z YouTube názvů: "(Lyrics)", "[Official Video]", "| HD"…
const JUNK = /\b(lyrics?|lyric video|official|video|audio|music video|visuali[sz]er|hd|hq|4k|mv|clip|videoclip|full song|out now|free download|with lyrics)\b/i;

// "fairytale-lyrics-norway--eurovision-winner-2009.mp3" → "fairytale norway eurovision winner 2009"
export function CleanTitle(text: string, dropAllBrackets = false) {
  let out = text
    .replace(/\.[a-z0-9]{2,4}$/i, "")
    .replace(/[_]+/g, " ")
    // název souboru bez mezer: pomlčky jsou mezery
    .replace(/^[^\s]*-[^\s]*$/, (whole) => whole.replace(/-+/g, " "))
    .replace(/[([{]([^)\]}]*)[)\]}]/g, (whole, inside: string) => (dropAllBrackets || JUNK.test(inside) ? " " : whole))
    .replace(/\s[|•].*$/, " ");
  out = out
    .split(/\s+/)
    .filter((word) => !JUNK.test(word))
    .join(" ");
  return out.replace(/\s+-\s*$/, "").replace(/\s+/g, " ").trim();
}

// Víc interpretů z YouTube ("SICK LEGEND, GYM HARDSTYLE, …") → jen první, kanály typu "XY - Topic" bez přípony.
const FirstArtist = (artist?: string) => artist?.split(/,|;| feat\.? | ft\.? | & | x /i)[0].replace(/\s*-\s*topic$/i, "").trim() || undefined;

async function GetJson(url: string): Promise<any> {
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { "User-Agent": "Cloud file manager" } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function Deezer(query: string): Promise<string | null> {
  const data = await GetJson(`https://api.deezer.com/search?limit=1&q=${encodeURIComponent(query)}`);
  if (data?.error) throw new Error("deezer");
  const album = data?.data?.[0]?.album;
  return album?.cover_xl ?? album?.cover_big ?? null;
}

async function Itunes(query: string): Promise<string | null> {
  const data = await GetJson(`https://itunes.apple.com/search?media=music&entity=song&limit=1&term=${encodeURIComponent(query)}`);
  const art: string | undefined = data?.results?.[0]?.artworkUrl100;
  return art ? art.replace(/\/\d+x\d+bb\./, "/600x600bb.") : null;
}

// Dotazy od nejpřesnějšího: interpret + název, název bez závorek, samotný název, první 3 slova (dlouhé názvy z YouTube).
export function Queries(tags: { title?: string; artist?: string }, fileName: string) {
  const title = CleanTitle(tags.title ?? fileName);
  const bare = CleanTitle(tags.title ?? fileName, true);
  const artist = FirstArtist(tags.artist);
  // interpret už v názvu ("Rihanna - Don't Stop The Music") se neopakuje
  const withArtist = (text: string) => (artist && !text.toLowerCase().includes(artist.toLowerCase()) ? `${artist} ${text}` : text);
  const short = bare.split(" ").slice(0, 3).join(" ");
  return [...new Set([withArtist(title), withArtist(bare), bare, short].filter((query) => query.length >= 2))];
}

// URL obrázku, null = nic nenalezeno, "error" = síť/API selhalo (zkusit příště znovu).
export async function FindCoverUrl(tags: { title?: string; artist?: string }, fileName: string): Promise<string | null | "error"> {
  let failed = false;
  for (const query of Queries(tags, fileName)) {
    for (const source of [Deezer, Itunes]) {
      try {
        const url = await source(query);
        if (url) return url;
      } catch {
        failed = true;
      }
    }
  }
  return failed ? "error" : null;
}

// Stáhne obrázek (jen https, jen obrázek, max 5 MB).
export async function DownloadImage(url: string): Promise<Buffer | null> {
  if (!url.startsWith("https://")) return null;
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(() => null);
  if (!response?.ok || !response.headers.get("content-type")?.startsWith("image/")) return null;
  if (Number(response.headers.get("content-length") ?? 0) > MAX_IMAGE) return null;
  const buffer = Buffer.from(await response.arrayBuffer());
  return buffer.length > 0 && buffer.length <= MAX_IMAGE ? buffer : null;
}
