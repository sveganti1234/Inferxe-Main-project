# Inferxe Unified Backend Image (Node 24 + Python 3 FastAPI)
FROM node:24-bookworm-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    NODE_ENV=production \
    PORT=10000

RUN apt-get update && \
    apt-get install -y --no-install-recommends \
      python3 \
      python3-venv \
      python3-pip \
      ca-certificates && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Create isolated Python virtual environment and install backend dependencies
COPY backend/requirements.txt ./backend/requirements.txt
RUN python3 -m venv /opt/venv && \
    /opt/venv/bin/pip install --no-cache-dir --upgrade pip && \
    /opt/venv/bin/pip install --no-cache-dir -r backend/requirements.txt

ENV PATH="/opt/venv/bin:$PATH" \
    INFERXE_PYTHON="/opt/venv/bin/python"

# Install backend Node.js dependencies exactly as locked (npm install could resolve newer versions on every build)
COPY backend/package.json backend/package-lock.json ./backend/
RUN npm --prefix /app/backend ci --omit=dev

# Copy backend services and knowledge base datasets
COPY backend ./backend
COPY database ./database

# Run as the unprivileged "node" user (uid 1000, present in the base image). At runtime the services write only
# under /app/database: the customer SQLite file and its backups (backend/database/customerDatabase.js) and the
# Chroma store (backend/rag/server.py, CHROMA_PERSIST_DIR). Code, the venv and node_modules stay root-owned and
# read-only for the app. Embeddings and generation come from Ollama, so there is no local model cache to open up.
RUN mkdir -p /app/database/backups /app/database/chroma_db && chown -R node:node /app/database
ENV HOME=/home/node
USER node

EXPOSE 10000

CMD ["node", "backend/scripts/render-gateway.mjs"]
