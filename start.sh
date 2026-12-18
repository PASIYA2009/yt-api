#!/bin/sh
# Update yt-dlp on every start (YouTube changes often). Never blocks the server if the update fails.
timeout 60 pip3 install --no-cache-dir --break-system-packages -U --quiet "yt-dlp[default]" || echo "yt-dlp update skipped"
exec node src/server.js
