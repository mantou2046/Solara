// 本地曲库接口（R2 桶 solara-music，绑定名 MUSIC_BUCKET）
// 桶内 _manifest.json 维护曲目清单：
// { "tracks": [{ "id", "name", "artist", "album", "key", "lyricKey" }] }
// 路由：
//   GET /api/local/list          -> { tracks: [...] }（source 固定为 local）
//   GET /api/local/url?id=<id>   -> { url: "/api/local/file/<key>" }
//   GET /api/local/lyric?id=<id> -> { lyric: "<lrc 文本>" }
//   GET /api/local/file/<key>    -> 音频流（支持 Range 拖动进度）

const MANIFEST_KEY = "_manifest.json";
const JSON_TYPE = "application/json; charset=utf-8";

const CONTENT_TYPES: Record<string, string> = {
  flac: "audio/flac",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  opus: "audio/opus",
  wav: "audio/wav",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": JSON_TYPE },
  });
}

async function readManifest(env: any) {
  try {
    const obj = await env.MUSIC_BUCKET.get(MANIFEST_KEY);
    if (!obj) return { tracks: [] as any[] };
    const data = await obj.json();
    return { tracks: data && Array.isArray(data.tracks) ? data.tracks : [] };
  } catch {
    return { tracks: [] as any[] };
  }
}

export async function onRequest(context: any) {
  const { request, env, params } = context;
  if (!env.MUSIC_BUCKET) {
    return json({ error: "MUSIC_BUCKET binding missing" }, 501);
  }
  const route: string[] = Array.isArray(params.route)
    ? params.route.map((s: string) => decodeURIComponent(s))
    : [];
  const url = new URL(request.url);

  if (route[0] === "list") {
    const manifest = await readManifest(env);
    const tracks = manifest.tracks.map((t: any) => ({
      id: t.id,
      name: t.name,
      artist: t.artist || "",
      album: t.album || "",
      source: "local",
      lyric_id: t.id,
      // 封面必须是绝对 URL：前端只认 http(s) 开头的 pic 直链
      pic: t.coverKey
        ? `${url.origin}/api/local/file/` +
          String(t.coverKey).split("/").map(encodeURIComponent).join("/")
        : "",
      pic_id: "",
      url_id: t.id,
    }));
    return json({ tracks });
  }

  if (route[0] === "url" || route[0] === "lyric") {
    const id = url.searchParams.get("id") || "";
    const manifest = await readManifest(env);
    const track = manifest.tracks.find((t: any) => String(t.id) === id);
    if (!track) {
      return route[0] === "url" ? json({ url: "" }, 404) : json({ lyric: "" }, 404);
    }
    if (route[0] === "url") {
      const fileUrl =
        "/api/local/file/" +
        String(track.key).split("/").map(encodeURIComponent).join("/");
      return json({ url: fileUrl });
    }
    if (!track.lyricKey) return json({ lyric: "" });
    const obj = await env.MUSIC_BUCKET.get(track.lyricKey);
    if (!obj) return json({ lyric: "" });
    return json({ lyric: await obj.text() });
  }

  if (route[0] === "file" && route.length > 1) {
    const key = route.slice(1).join("/");
    if (key === MANIFEST_KEY) return json({ error: "forbidden" }, 403);

    if (request.method === "HEAD") {
      const head = await env.MUSIC_BUCKET.head(key);
      if (head === null) return json({ error: "not found" }, 404);
      const headers = new Headers();
      head.writeHttpMetadata(headers);
      headers.set("etag", head.httpEtag);
      headers.set("Accept-Ranges", "bytes");
      headers.set("Content-Length", String(head.size));
      return new Response(null, { status: 200, headers });
    }

    // 手工解析 Range 头并传显式区间（直接传 Headers 时 R2 运行时未按预期切分）
    let rangeOpt: any = undefined;
    const rangeHeader = request.headers.get("Range");
    if (rangeHeader) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (m) {
        if (m[1] === "" && m[2] !== "") {
          rangeOpt = { suffix: parseInt(m[2], 10) };
        } else if (m[1] !== "") {
          const offset = parseInt(m[1], 10);
          rangeOpt =
            m[2] !== ""
              ? { offset, length: parseInt(m[2], 10) - offset + 1 }
              : { offset };
        }
      }
    }
    const object = await env.MUSIC_BUCKET.get(
      key,
      rangeOpt ? { range: rangeOpt } : undefined
    );
    if (object === null) return json({ error: "not found" }, 404);
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set("etag", object.httpEtag);
    headers.set("Accept-Ranges", "bytes");
    if (!headers.get("Content-Type")) {
      const ext = key.split(".").pop()?.toLowerCase() || "";
      headers.set("Content-Type", CONTENT_TYPES[ext] || "application/octet-stream");
    }
    // 仅当本次确实按显式区间取回时才回 206；整对象取回一律 200。
    // 注：本运行时 R2 对整对象 get 也会填充 range（全长），不能以此判分段；
    // 且 CF 边缘会消费 Range 头自行分段，函数侧收到什么就按什么处理。
    let status = 200;
    let contentLength = object.size;
    if (rangeOpt) {
      let offset: number;
      let length: number;
      if (typeof rangeOpt.suffix === "number") {
        length = Math.min(rangeOpt.suffix, object.size);
        offset = object.size - length;
      } else {
        offset = typeof rangeOpt.offset === "number" ? rangeOpt.offset : 0;
        length =
          typeof rangeOpt.length === "number"
            ? Math.min(rangeOpt.length, object.size - offset)
            : object.size - offset;
      }
      headers.set("Content-Range", `bytes ${offset}-${offset + length - 1}/${object.size}`);
      contentLength = length;
      status = 206;
    }
    headers.set("Content-Length", String(contentLength));
    return new Response(object.body, { status, headers });
  }

  return json({ error: "unknown route" }, 404);
}
