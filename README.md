# PASIYA YT SERVER (Render)

yt-dlp + ffmpeg server. Vercel site eke YouTube APIs okkoma methanin run wenawa.

## Render ekata deploy karanna
1. Me folder eka GitHub repo ekakata danna (root ekema Dockerfile thiyenna oni).
2. Render > New > **Web Service** > repo eka select karanna. Runtime = **Docker**, Plan = Free.
   (nathnam New > Blueprint ekak dala `render.yaml` use karanna.)
3. **Environment** wala add karanna:
   - `SHARED_SECRET` = lamai random password ekak (12+ chars). Eka copy karaganna.
   - (optional) `YOUTUBE_COOKIES_B64` = ow, YouTube "confirm you're not a bot" kiyala block karoth (below balanna)
4. Deploy wenna inna. Iwarai nam `https://NAMA.onrender.com/health` open karanna -> `{"ok":true...}` enna oni.
5. Me URL eka + SHARED_SECRET eka Vercel site ekata danna (Vercel zip eke YT-SERVER-SETUP.md balanna).

## Endpoints (hamathissema header `x-api-key: SHARED_SECRET`)
| Path | Body | Mokadda denne |
|---|---|---|
| POST /v1/youtube/download | `{url, type: video/audio, quality?}` | download link (Render eke `/dl?t=...`) |
| POST /v1/youtube/quality | `{url}` | 144p-1080p okkoma + audio (hamathissema sound ekka) |
| POST /v1/youtube/hd | `{url}` | best quality + list |
| POST /v1/youtube/details | `{url}` | title, channel, views |
| POST /v1/youtube/search | `{query, limit}` | search results |

`/dl` link eka 1 hour withrai wada. Server eka video + audio merge karala (ffmpeg) mp4 / mp3 eka hadala denawa.

## Environment variables
`SHARED_SECRET` (required) · `YOUTUBE_COOKIES_B64` · `MAX_CONCURRENT` (default 2) · `MAX_MB` (default 300) · `MAX_HEIGHT` (default 1080) · `YTDLP_ARGS` (e.g. your own `--proxy`) · `PUBLIC_URL` (Render automatically sets RENDER_EXTERNAL_URL)

## "Sign in to confirm you're not a bot" awoth
Datacenter IPs (Render wage) YouTube eken aulak karanawa. Cookies dammama wada wenna puluwan:
1. Browser eke **wena account ekakin** (main account eka nemei) YouTube login wenna.
2. "Get cookies.txt LOCALLY" wage extension ekakin youtube.com cookies.txt export karanna.
3. Base64 karanna: Linux/Mac `base64 -w0 cookies.txt`  (Windows: `certutil -encode cookies.txt out.b64` nathnam online base64 tool eka).
4. Render > Environment > `YOUTUBE_COOKIES_B64` ekata paste karala save.
Cookies kiyanne password wage - repo ekata commit karanna epa, Render env eke withrai danna.

## Free plan notes
- 15 min request nathnam server eka sleep wenawa; eka paara request ekata ~30-50s yanawa. UptimeRobot (free) eken `/health` eka 5 min wela ping karanna.
- Free plan eke RAM/CPU adui: `MAX_CONCURRENT=2` hodai. Loku video / 1080p podi welawak yanawa (link eka open karama server eka file eka hadana nisa).
- Disk ephemeral: hadapu files delete wenawa (download iwara una gaman).

## Test (internet nathuwa)
`node test/run.mjs`  (fake yt-dlp ekak use karanawa)
