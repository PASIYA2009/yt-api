#!/bin/bash
# Fake yt-dlp used ONLY by the offline test (no internet needed).
args=("$@"); out=""; mode=info
for ((i=0;i<${#args[@]};i++)); do
  case "${args[$i]}" in
    -o) out="${args[$((i+1))]}";;
    ytsearch*) mode=search;;
    *ytsearch*) mode=search;;
  esac
done
for a in "$@"; do [[ "$a" == ytsearch* ]] && mode=search; [[ "$a" == *"watch?v=privateid01"* ]] && { echo "ERROR: [youtube] privateid01: Private video. Sign in" >&2; exit 1; }; done
if [[ -n "$out" ]]; then
  ext=mp4; for a in "$@"; do [[ "$a" == mp3 ]] && ext=mp3; done
  head -c 2048 /dev/urandom > "${out//%(ext)s/$ext}"; exit 0
fi
if [[ "$mode" == search ]]; then
  echo '{"entries":[{"id":"dQw4w9WgXcQ","title":"Song A","duration":212,"uploader":"Chan","view_count":10},{"id":"aaaaaaaaaaa","title":"Song B","duration":100}]}'; exit 0
fi
cat <<'JSON'
{"id":"dQw4w9WgXcQ","title":"Test වීඩියෝ / title","uploader":"Chan","duration":212,"view_count":5,"formats":[
{"format_id":"140","vcodec":"none","acodec":"mp4a","abr":128,"filesize":3000000},
{"format_id":"v1","vcodec":"avc1","acodec":"none","height":144,"fps":30,"filesize":1000000},
{"format_id":"v2","vcodec":"avc1","acodec":"none","height":360,"fps":30,"filesize":5000000},
{"format_id":"v3","vcodec":"avc1","acodec":"none","height":720,"fps":30,"filesize":20000000},
{"format_id":"v4","vcodec":"avc1","acodec":"none","height":1080,"fps":30,"filesize":40000000},
{"format_id":"v5","vcodec":"vp9","acodec":"none","height":2160,"fps":30,"filesize":90000000}]}
JSON
