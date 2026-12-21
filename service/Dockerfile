FROM python:3.12-alpine

WORKDIR /app
COPY server.py history.html ./

ENV JELLYFIN_URL=http://jellyfin:8096 \
    DB_PATH=/data/comments.db \
    PORT=8097 \
    PYTHONUNBUFFERED=1

VOLUME /data
EXPOSE 8097

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8097/health || exit 1

CMD ["python", "server.py"]
