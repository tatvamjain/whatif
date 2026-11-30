FROM node:24-alpine AS web-build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html tsconfig.json vite.config.ts ./
COPY src/ ./src/
COPY public/ ./public/
COPY services/ ./services/

FROM web-build AS gateway-build
RUN npx tsc --noEmit && npm run build:gateway && npm run build:service -- --mode runtime

FROM web-build AS lab-build
ARG LAB
RUN npm run build:service -- --mode "$LAB" && \
    mkdir -p "site/$LAB/module" && cp -a dist-lab/. "site/$LAB/module/"

FROM web-build AS app-build
ARG VITE_FIREBASE_API_KEY
ARG VITE_FIREBASE_AUTH_DOMAIN
ARG VITE_FIREBASE_PROJECT_ID
ARG VITE_FIREBASE_APP_ID
ENV VITE_FIREBASE_API_KEY=$VITE_FIREBASE_API_KEY \
    VITE_FIREBASE_AUTH_DOMAIN=$VITE_FIREBASE_AUTH_DOMAIN \
    VITE_FIREBASE_PROJECT_ID=$VITE_FIREBASE_PROJECT_ID \
    VITE_FIREBASE_APP_ID=$VITE_FIREBASE_APP_ID
RUN npx tsc --noEmit && npm run build

FROM nginx:alpine AS lab
COPY --from=lab-build /app/site/ /usr/share/nginx/html/

FROM nginx:alpine AS gateway
COPY services/gateway.conf /etc/nginx/conf.d/default.conf
COPY --from=gateway-build /app/dist/ /usr/share/nginx/html/
COPY --from=gateway-build /app/dist-runtime/ /usr/share/nginx/html/react-runtime/

FROM python:3.12-slim AS voice
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
COPY server/requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY server/live.py ./server/live.py
CMD ["uvicorn", "server.live:app", "--host", "0.0.0.0", "--port", "8000", "--ws-max-size", "65536"]

FROM python:3.12-slim AS app
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
COPY server/requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY server/live.py ./server/live.py
COPY --from=app-build /app/dist ./dist
CMD ["sh", "-c", "uvicorn server.live:app --host 0.0.0.0 --port ${PORT:-8080} --ws-max-size 65536"]
