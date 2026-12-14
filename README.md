# Boolean Lab

FastAPI backend (`app/`) + React/Vite frontend (`frontend/`), deployed as ONE service: the Docker image builds
the frontend and FastAPI serves it next to the API, so there is one URL and no CORS to configure.

## What it does
- **Lab**: type a function, get truth table, canonical forms, K-map and circuit.
- **Table -> Function**: build a truth table by hand and get the function.
- **Simplify**: step-by-step with the course rules. Choose SUM OF PRODUCTS, PRODUCT OF SUMS or FEWEST LETTERS.
  SOP/POS results are proven cheapest (Quine-McCluskey + exact cover, `app/minimize.py`); the one step that is not a
  course rule is marked NOT ON YOUR SHEET.
- **Build circuit**: draw a circuit from a drawer of gates, with as many outputs as you like, then analyze every output
  (`/api/circuit/analyze`). Wires of different signals never share a line and hop over each other where they cross
  (`frontend/src/utils/wire-routing.ts`).

## Tests
    pip install pytest && python -m pytest tests -q        # backend
    cd frontend && npm test                                  # frontend

## Run locally
    pip install -r requirements.txt && uvicorn app.main:app --reload      # API on :8000
    cd frontend && npm install && npm run dev                              # UI on :5173

## Deploy (Render, free)
1. Push this folder to a GitHub repo.
2. Render -> New + -> Blueprint -> pick the repo -> Apply (reads `render.yaml`).
3. When it is live, open `https://<service>.onrender.com/api/health`, then the root URL.
4. UptimeRobot: HTTP monitor on `/api/health` every 5 min (the app also pings itself every 10 min).

## Split deploy (optional)
Frontend elsewhere: build with `VITE_API_URL=https://<api-host>`, and set `BOOLEAN_LAB_CORS=https://<frontend-host>` on the API.

## Useful env vars
`BOOLEAN_LAB_CLIENT_IP_HEADER`, `BOOLEAN_LAB_RATE_ANALYZE|SIMPLIFY|SYNTHESIZE|OTHER`, `BOOLEAN_LAB_SIMPLIFY_PARALLEL`,
`BOOLEAN_LAB_MAX_VARIABLES`, `BOOLEAN_LAB_CORS`.
