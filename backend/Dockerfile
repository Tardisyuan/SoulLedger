# Build context is the REPOSITORY ROOT (root docker-compose.yml: `context: .`;
# infrastructure/docker-compose.prod.yml: `context: ..`), so every COPY is
# `backend/...`. The root `Dockerfile` copied the same paths from a `./backend`
# context, which is outside that context and could never build (IS-08); it is
# gone, this is the one backend image. What the context leaves out is in
# `/.dockerignore` — `backend/.env`, `test.db`, `coverage*.json` (IS-07).
FROM python:3.11-slim AS base
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    DJANGO_SETTINGS_MODULE=config.settings
WORKDIR /app

# ---- Dependencies: compilers stay in this stage only ----
FROM base AS deps
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential libpq-dev \
    && rm -rf /var/lib/apt/lists/*
# The lock, not requirements.txt: every `>=` there resolved to whatever was
# newest on the day of the build, so two builds of one commit differed (IS-17).
# --no-deps installs exactly the lock; `pip check` fails the build if the lock
# is missing something a locked package needs. The packages' own tests/ stay out (`tests` only: django/test is code).
COPY backend/requirements.lock .
RUN pip install --no-cache-dir --no-deps --prefix=/install -r requirements.lock \
    && PYTHONPATH=$(echo /install/lib/python3.*/site-packages) pip check \
    && find /install -type d -name tests -prune -exec rm -rf {} +

# ---- Runtime ----
FROM base AS production
COPY --from=deps /install /usr/local
RUN useradd --create-home --shell /bin/bash appuser
COPY --chown=appuser:appuser backend/ .
# Bytecode once, here: PYTHONDONTWRITEBYTECODE keeps the running container from saving it, so every process compiled
# all of apps/ at every start (2.1 s against 1.7 s for one `manage.py check`, and a deploy starts a dozen).
RUN python -m compileall -q apps config
# `collectstatic` runs at container start (compose `command`), not here: it
# imports settings, which refuse to load without SECRET_KEY, so the old
# `RUN collectstatic || true` collected nothing and hid that. The directory
# is a volume nginx serves as /static/ (IS-14).
RUN mkdir -p /app/staticfiles /app/media && chown appuser:appuser /app/staticfiles /app/media
USER appuser
EXPOSE 8000
# ASGI, not `gunicorn config.wsgi`: WSGI never serves the channels WebSocket
# routes (IS-06). daphne is the ASGI server requirements.lock already pins.
CMD ["daphne", "-v", "0", "-b", "0.0.0.0", "-p", "8000", "config.asgi:application"]
