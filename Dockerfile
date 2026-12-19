ARG IMAGE_PREFIX=
FROM ${IMAGE_PREFIX}node:24-bookworm-slim AS frontend
WORKDIR /web
COPY package*.json ./
RUN npm ci --no-audit --no-fund
COPY src ./src
COPY index.html tsconfig.json vite.config.ts ./
RUN npm run build

FROM ${IMAGE_PREFIX}python:3.14-slim-trixie
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 DATA_DIR=/data TZ=Asia/Shanghai
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-client && apt-get clean
COPY requirements.lock ./
RUN pip install --no-cache-dir -r requirements.lock && useradd -u 10001 --create-home qms && mkdir /data && chown qms:qms /data
COPY alembic.ini ./
COPY migrations ./migrations
COPY server ./server
COPY scripts ./scripts
COPY --from=frontend /web/dist ./dist
USER qms
EXPOSE 8820
CMD ["sh","-c","umask 077 && alembic upgrade head && exec python -m uvicorn server.main:app --host 0.0.0.0 --port 8820"]
