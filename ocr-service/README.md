# Kiyometa OCR service

CPU OCR for Japanese quotations and purchase orders. Returns text plus page-local
bounding boxes; `webapp/src/lib/parseQuotation.ts` maps Japanese field labels to
the application fields.

## Install and run

```sh
cd ocr-service
python3 -m venv .venv
./.venv/bin/pip install -r requirements.txt
./.venv/bin/python prepare_models.py
export SUPABASE_JWKS_URL="https://YOUR_PROJECT_REF.supabase.co/auth/v1/.well-known/jwks.json"
./.venv/bin/uvicorn main:app --host 127.0.0.1 --port 8787
```

`prepare_models.py` fetches two pinned, SHA256-verified recognizers (~27 MB) from
RapidAI's ModelScope repo. Run it before first start. Recognition is local at
runtime and never downloads models or sends documents anywhere.

- PP-OCRv5 multilingual: dates, prices, postcodes, Latin order/drawing numbers.
- PP-OCRv4 Japanese: kana, company names, process names.
- Disagreement between the two readings caps confidence so the web app flags the
  field for review.

## API

| Route | Purpose |
| --- | --- |
| `GET /health` | `{"ok": true}` |
| `POST /ocr` | legacy synchronous multipart `file` -> `{ source, lines }` |
| `POST /ocr/jobs` | multipart `file` -> HTTP 202 `{ id }` |
| `GET /ocr/jobs/{id}` | `queued`, `running`, `done` with `{ source, lines }`, or terminal error |
| `DELETE /ocr/jobs/{id}` | request cooperative cancellation |
| `POST /log` | parser trace; off unless `OCR_LOG_ENDPOINT=1` |

Each line: `text`, `x0`, `y0`, `x1`, `y1`, `score`, zero-based `page`. Coordinates
refer to the upright page; whole-page rotation is detected before extraction.
Orientation uses one reduced-size detector pass. Text-box geometry selects the
page axis; up to eight representative crops are recognized in two directions.
Full multilingual/Japanese recognition then runs once on the upright page.
Both recognizers share one unfiltered detector pass and one crop/classification
pass; low-confidence multilingual text cannot discard Japanese-only readings.

The web app polls jobs instead of holding one HTTP connection open during OCR.
Identical submissions by the same authenticated user reuse the active/completed
job; they do not repeat inference. One worker executes jobs and at most two jobs
are outstanding. The scan modal keeps its own loading indicator; no loading
popup is placed above it. Cancel/close requests backend cancellation, checked
between inference phases and while waiting for the shared engine lock. An ONNX
call already executing finishes before cancellation releases the engine.

Jobs have a 300-second budget; the frontend has 330 seconds for submission and
terminal polling. Results are retained for up to ten minutes (32 records maximum)
and are scoped to the verified JWT subject. Source bytes are released after
execution. Jobs are in-process: run a **single Uvicorn worker**. Restart loses job
IDs/results; the user can retry. Multiple-worker deployments require a shared
job store before enabling them. Update/restart the OCR service before serving
the updated web app; `/ocr/jobs` and DELETE must pass through the same proxy as
`/ocr`. The legacy `/ocr` endpoint remains for older integrations.

Uploads are bounded so a single request cannot exhaust the server:

- Body above `MAX_UPLOAD_MB` -> `413`, rejected before any decoding.
- Page or image above `MAX_PAGE_PIXELS` -> `400`.
- Above `OCR_MAX_CONCURRENT` in-flight requests -> `429`. Requests are refused
  rather than queued, because a queued request still holds its rasterized pages
  in memory while it waits.
- Corrupt or non-image input -> `400`, never `500`.

## Environment

| Variable | Default | Notes |
| --- | --- | --- |
| `OCR_MODEL_DIR` | `ocr-service/models` | Model directory |
| `MAX_PDF_PAGES` | `3` | PDFs above this are rejected, not truncated |
| `MAX_UPLOAD_MB` | `25` | Hard cap on the request body |
| `MAX_PAGE_PIXELS` | `20000000` | ~20 MP per rasterized page |
| `OCR_MAX_CONCURRENT` | `2` | Concurrent `/ocr` requests |
| `OCR_LOG_ENDPOINT` | `0` | Set to `1` to expose `POST /log` |
| `OCR_ENV` | `production` | Authentication can only be disabled in `development` or `test`. |
| `OCR_REQUIRE_AUTH` | `1` | Set to `0` only for isolated local development with `OCR_ENV=development`. |
| `SUPABASE_JWKS_URL` | unset | HTTPS key endpoint. Required unless `SUPABASE_JWT_SECRET` is set. Missing authentication configuration stops startup. |
| `CORS_ORIGINS` | unset | Unset sends no CORS headers, so other origins are blocked. The web app is same-origin behind the proxy and needs none. |

## Deployment (BSD / Linux VPS)

The web app is static; this service is a separate long-running process. The web
app's `ocrClient.ts` falls back to `window.location.origin`, so when the proxy
below is in place no frontend configuration is needed and there is no CORS.

Run it as a supervised service, bound to localhost:

```sh
./.venv/bin/uvicorn main:app --host 127.0.0.1 --port 8787
```

`127.0.0.1` only. Do not bind `0.0.0.0`; the port must not be reachable directly.

nginx:

```nginx
client_max_body_size 26m;

location /ocr {
    proxy_pass http://127.0.0.1:8787;
    proxy_read_timeout 180s;
    proxy_send_timeout 180s;
    limit_req zone=ocr burst=5 nodelay;
}
```

`client_max_body_size` must be raised: the default is 1 MB and scanned PDFs
exceed it. `proxy_read_timeout` must cover a 3-page CPU run (~30-90 s). Keep the
nginx cap slightly above `MAX_UPLOAD_MB` so the service returns its own `413`
with a readable message instead of nginx returning a bare one.

Autodeploy needs one extra step after `git pull`:

```sh
cd ocr-service && ./.venv/bin/pip install -q -r requirements.txt
```

Requirements: ~2 GB free RAM for the two recognizers plus page buffers, and a
single worker process. Multiple workers each load their own copy of the models.

## Docker

```sh
docker build -t kiyometa-ocr ocr-service
docker run --rm -p 127.0.0.1:8787:8787 -e CORS_ORIGINS=https://app.example.com kiyometa-ocr
```

Models are downloaded and checksum-verified during the build.

## Verification

```sh
cd webapp && npm test && npx tsc --noEmit && npm run build
cd ocr-service && python -m unittest discover -s tests
```

`webapp/tests/fixtures` holds real OCR output from the two reference PDFs. The
Python tests cover rotation, merged readings, upload failures and page limits
without model downloads.
