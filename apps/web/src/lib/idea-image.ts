/**
 * A picture for a drafted idea (a marked-up chart, a screenshot of a call), shrunk so its labels stay
 * sharp: at most 1,568 px on the long side, the size the model reads best, as WebP (JPEG where the
 * browser can't make WebP).
 */
export interface IdeaImage {
  mediaType: "image/webp" | "image/jpeg" | "image/png";
  /** Base64, no data: prefix. */
  data: string;
  /** The same picture as a data URL, to show. */
  preview: string;
}

const LONG_EDGE = 1568;

export async function toIdeaImage(file: Blob): Promise<IdeaImage> {
  if (!file.type.startsWith("image/")) throw new Error("That file isn’t a picture.");
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((ok, fail) => {
      const i = new Image();
      i.onload = () => ok(i);
      i.onerror = () => fail(new Error("That picture couldn’t be read."));
      i.src = url;
    });
    const scale = Math.min(1, LONG_EDGE / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(img.naturalWidth * scale));
    c.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const g = c.getContext("2d")!;
    g.fillStyle = "#fff"; // transparent screenshots read as white, not black
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, 0, 0, c.width, c.height);
    let preview = c.toDataURL("image/webp", 0.9);
    let mediaType: IdeaImage["mediaType"] = "image/webp";
    if (!preview.startsWith("data:image/webp")) {
      preview = c.toDataURL("image/jpeg", 0.9);
      mediaType = "image/jpeg";
    }
    return { mediaType, data: preview.slice(preview.indexOf(",") + 1), preview };
  } finally {
    URL.revokeObjectURL(url);
  }
}

const STASH = "jinx:idea-images";

/** Pictures picked on one page (home) for the drafting page to pick up: too big for a URL. */
export function stashIdeaImages(images: IdeaImage[]) {
  try {
    sessionStorage.setItem(STASH, JSON.stringify(images));
  } catch {
    /* private mode or full: the draft goes ahead with the words only */
  }
}

export function takeIdeaImages(): IdeaImage[] {
  try {
    const raw = sessionStorage.getItem(STASH);
    sessionStorage.removeItem(STASH);
    const v = raw ? (JSON.parse(raw) as IdeaImage[]) : [];
    return Array.isArray(v) ? v.slice(0, 2) : [];
  } catch {
    return [];
  }
}
