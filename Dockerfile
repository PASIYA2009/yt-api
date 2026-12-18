FROM node:22-slim

# python + ffmpeg: yt-dlp needs python (pip build), ffmpeg merges HD video + audio and makes MP3
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-pip ffmpeg ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

# "[default]" also installs yt-dlp-ejs (solves YouTube's JS challenge together with the node runtime of this image)
RUN pip3 install --no-cache-dir --break-system-packages -U "yt-dlp[default]"

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY start.sh ./start.sh
RUN chmod +x start.sh

ENV NODE_ENV=production
EXPOSE 10000
CMD ["./start.sh"]
